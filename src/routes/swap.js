const express = require("express");
const db = require("../db");
const { clean } = require("../utils/clean");
const { getSwaps, deleteSwap } = require("../controllers/swapController");

const router = express.Router();

router.get("/", getSwaps);
router.delete("/:id", deleteSwap);

// inizio GET /api/swaps - Lista proposte di scambio con carte offerte e richieste
router.get("/", async (req, res) => {
  try {
    const [orders] = await db.query(`
      SELECT
        so.id,
        so.proposer_id,
        u.username AS proposer_username,
        so.cash_adjustment,
        so.status,
        so.created_at
      FROM swap_orders so
      JOIN users u ON u.id = so.proposer_id
      ORDER BY so.created_at DESC
    `);

    if (orders.length === 0) {
      return res.json([]);
    }

    const orderIds = orders.map((o) => o.id);
    const placeholders = orderIds.map(() => "?").join(", ");

    const [items] = await db.query(
      `
      SELECT
        sop.swap_order_id,
        sop.side,
        p.id AS product_id,
        p.title,
        p.grading_company,
        p.grade,
        p.cert_number,
        p.estimated_value,
        p.owner_id
      FROM swap_order_products sop
      JOIN products p ON p.id = sop.product_id
      WHERE sop.swap_order_id IN (${placeholders})
      `,
      orderIds,
    );

    const grouped = orders.map((order) => ({
      ...order,
      offered_products: items.filter(
        (item) => item.swap_order_id === order.id && item.side === "offered",
      ),
      requested_products: items.filter(
        (item) => item.swap_order_id === order.id && item.side === "requested",
      ),
    }));

    res.json(grouped);
  } catch (err) {
    console.error("Errore GET /api/swaps:", err);
    res.status(500).json({ error: "Errore nel recupero degli scambi" });
  }
});

// fine get

// inizio POST /api/swaps - Crea una nuova proposta di scambio
router.post("/", async (req, res) => {
  const proposerId = Number(req.body.proposer_id);
  const offeredIds = Array.isArray(req.body.offered_product_ids)
    ? req.body.offered_product_ids.map(Number).filter(Boolean)
    : [];
  const requestedIds = Array.isArray(req.body.requested_product_ids)
    ? req.body.requested_product_ids.map(Number).filter(Boolean)
    : [];
  const cashAdjustment =
    req.body.cash_adjustment !== undefined && req.body.cash_adjustment !== ""
      ? Number(req.body.cash_adjustment)
      : 0;
  const message = clean(req.body.message) || null;

  if (
    !proposerId ||
    requestedIds.length === 0 ||
    Number.isNaN(cashAdjustment)
  ) {
    return res.status(400).json({
      error:
        "Servono proposer_id, almeno una carta in requested_product_ids e un cash_adjustment valido",
    });
  }

  const allProductIds = [...new Set([...offeredIds, ...requestedIds])];
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // 1. Controlla che il proponente esista
    const [users] = await connection.query(
      "SELECT id FROM users WHERE id = ?",
      [proposerId],
    );
    if (users.length === 0) {
      await connection.rollback();
      return res.status(404).json({ error: "Utente proponente non trovato" });
    }

    // 2. Controlla che tutte le carte esistano
    const placeholders = allProductIds.map(() => "?").join(", ");
    const [products] = await connection.query(
      `SELECT id, owner_id, status FROM products WHERE id IN (${placeholders})`,
      allProductIds,
    );

    if (products.length !== allProductIds.length) {
      await connection.rollback();
      return res
        .status(404)
        .json({ error: "Una o più carte selezionate non esistono" });
    }

    // 3. Controlla stato e proprietà di ogni carta coinvolta
    for (const product of products) {
      if (product.status !== "available") {
        await connection.rollback();
        return res.status(409).json({
          error: `La carta #${product.id} non è disponibile (stato attuale: ${product.status})`,
        });
      }

      if (offeredIds.includes(product.id) && product.owner_id !== proposerId) {
        await connection.rollback();
        return res.status(403).json({
          error: `Non puoi offrire la carta #${product.id} perché non è tua`,
        });
      }

      if (
        requestedIds.includes(product.id) &&
        product.owner_id === proposerId
      ) {
        await connection.rollback();
        return res.status(400).json({
          error: `Non puoi richiedere la tua stessa carta #${product.id}`,
        });
      }
    }

    // 4. Inserisce la testata in swap_orders
    const [orderResult] = await connection.query(
      `INSERT INTO swap_orders (proposer_id, cash_adjustment, status)
       VALUES (?, ?, 'pending')`,
      [proposerId, cashAdjustment],
    );
    const swapOrderId = orderResult.insertId;

    // 5. Inserisce le carte in swap_order_products ('offered' e 'requested')
    for (const productId of offeredIds) {
      await connection.query(
        `INSERT INTO swap_order_products (swap_order_id, product_id, side)
         VALUES (?, ?, 'offered')`,
        [swapOrderId, productId],
      );
    }

    for (const productId of requestedIds) {
      await connection.query(
        `INSERT INTO swap_order_products (swap_order_id, product_id, side)
         VALUES (?, ?, 'requested')`,
        [swapOrderId, productId],
      );
    }

    // 6. Aggiorna le carte coinvolte a 'in_negotiation'
    await connection.query(
      `UPDATE products SET status = 'in_negotiation' WHERE id IN (${placeholders})`,
      allProductIds,
    );

    await connection.commit();

    res.status(201).json({
      id: swapOrderId,
      proposer_id: proposerId,
      offered_product_ids: offeredIds,
      requested_product_ids: requestedIds,
      cash_adjustment: cashAdjustment,
      status: "pending",
    });
  } catch (err) {
    await connection.rollback();
    console.error("Errore POST /api/swaps:", err);
    res
      .status(500)
      .json({ error: "Errore nella creazione della proposta di scambio" });
  } finally {
    connection.release();
  }
});

// PATCH /api/swaps/:id - Accetta o rifiuta una proposta di scambio (Blocco 1: base + reject)
router.patch("/:id", async (req, res) => {
  const swapId = Number(req.params.id);
  const responderId = Number(req.body.responder_id);
  const action =
    typeof req.body.action === "string"
      ? req.body.action.trim().toLowerCase()
      : "";

  if (!swapId || !responderId || !["accept", "reject"].includes(action)) {
    return res.status(400).json({
      error:
        'Servono id scambio, responder_id e action ("accept" oppure "reject")',
    });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // 1. Recupera la proposta di scambio
    const [orders] = await connection.query(
      "SELECT id, proposer_id, status FROM swap_orders WHERE id = ?",
      [swapId],
    );

    if (orders.length === 0) {
      await connection.rollback();
      return res.status(404).json({ error: "Proposta di scambio non trovata" });
    }

    const order = orders[0];

    if (order.status !== "pending") {
      await connection.rollback();
      return res.status(409).json({
        error: `La proposta è già stata gestita (stato attuale: ${order.status})`,
      });
    }

    // 2. Recupera le carte collegate alla proposta
    const [items] = await connection.query(
      `SELECT sop.product_id, sop.side, p.owner_id
       FROM swap_order_products sop
       JOIN products p ON p.id = sop.product_id
       WHERE sop.swap_order_id = ?`,
      [swapId],
    );

    const offeredIds = items
      .filter((i) => i.side === "offered")
      .map((i) => i.product_id);
    const requestedItems = items.filter((i) => i.side === "requested");
    const requestedIds = requestedItems.map((i) => i.product_id);

    // Verifica che chi risponde sia il proprietario delle carte richieste (e non il proponente)
    const ownsRequested =
      requestedItems.length > 0 &&
      requestedItems.every((item) => item.owner_id === responderId);

    if (!ownsRequested || responderId === order.proposer_id) {
      await connection.rollback();
      return res.status(403).json({
        error: "Non sei autorizzato a gestire questa proposta di scambio",
      });
    }

    // 3. Caso RIFIUTO ('reject')
    if (action === "reject") {
      await connection.query(
        "UPDATE swap_orders SET status = 'rejected' WHERE id = ?",
        [swapId],
      );

      const involvedIds = [...new Set([...offeredIds, ...requestedIds])];

      // Ripristina ad 'available' solo le carte che non hanno altre proposte 'pending'
      for (const productId of involvedIds) {
        const [pendingOthers] = await connection.query(
          `SELECT COUNT(*) AS total
           FROM swap_order_products sop
           JOIN swap_orders so ON so.id = sop.swap_order_id
           WHERE sop.product_id = ? AND so.status = 'pending'`,
          [productId],
        );

        if (pendingOthers[0].total === 0) {
          await connection.query(
            "UPDATE products SET status = 'available' WHERE id = ?",
            [productId],
          );
        }
      }

      await connection.commit();
      return res.json({
        id: swapId,
        status: "rejected",
        message: "Proposta rifiutata",
      });
    }

    // 4. Caso ACCETTAZIONE ('accept')
    await connection.query(
      "UPDATE swap_orders SET status = 'accepted' WHERE id = ?",
      [swapId],
    );

    const placeholdersOffered = offeredIds.map(() => "?").join(", ");
    if (offeredIds.length > 0) {
      await connection.query(
        `UPDATE products
         SET owner_id = ?, status = 'in_collection'
         WHERE id IN (${placeholdersOffered})`,
        [responderId, ...offeredIds],
      );
    }

    const placeholdersRequested = requestedIds.map(() => "?").join(", ");
    if (requestedIds.length > 0) {
      await connection.query(
        `UPDATE products
         SET owner_id = ?, status = 'in_collection'
         WHERE id IN (${placeholdersRequested})`,
        [order.proposer_id, ...requestedIds],
      );
    }

    const involvedIds = [...new Set([...offeredIds, ...requestedIds])];
    const placeholdersInvolved = involvedIds.map(() => "?").join(", ");

    // Rifiuta in automatico altre proposte 'pending' che usavano le stesse carte
    const [conflictingSwaps] = await connection.query(
      `SELECT DISTINCT sop.swap_order_id
       FROM swap_order_products sop
       JOIN swap_orders so ON so.id = sop.swap_order_id
       WHERE sop.product_id IN (${placeholdersInvolved})
         AND so.status = 'pending'`,
      involvedIds,
    );

    const conflictingIds = conflictingSwaps.map((s) => s.swap_order_id);

    if (conflictingIds.length > 0) {
      const placeholdersConflicts = conflictingIds.map(() => "?").join(", ");
      await connection.query(
        `UPDATE swap_orders
         SET status = 'rejected'
         WHERE id IN (${placeholdersConflicts})`,
        conflictingIds,
      );

      // Trova tutte le carte toccate dalle proposte appena chiuse (escluse quelle già 'in_collection')
      const [otherItems] = await connection.query(
        `SELECT DISTINCT product_id
         FROM swap_order_products
         WHERE swap_order_id IN (${placeholdersConflicts})`,
        conflictingIds,
      );

      for (const row of otherItems) {
        if (involvedIds.includes(row.product_id)) continue;

        const [stillPending] = await connection.query(
          `SELECT COUNT(*) AS total
           FROM swap_order_products sop
           JOIN swap_orders so ON so.id = sop.swap_order_id
           WHERE sop.product_id = ? AND so.status = 'pending'`,
          [row.product_id],
        );

        if (stillPending[0].total === 0) {
          await connection.query(
            "UPDATE products SET status = 'available' WHERE id = ?",
            [row.product_id],
          );
        }
      }
    }

    await connection.commit();
    return res.json({
      id: swapId,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });
  } catch (err) {
    await connection.rollback();
    console.error("Errore PATCH /api/swaps/:id:", err);
    return res
      .status(500)
      .json({ error: "Errore durante la gestione della proposta" });
  } finally {
    connection.release();
  }
});

module.exports = router;
