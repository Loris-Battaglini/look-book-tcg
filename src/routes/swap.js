const express = require("express");
const db = require("../db");
const { clean } = require("../utils/clean");
const {
  getSwaps,
  getSwapById,
  deleteSwap,
  lockSwapParticipants,
  applySwapCashAdjustment,
  expirePendingSwaps,
} = require("../controllers/swapController");

const router = express.Router();

router.use(async (req, res, next) => {
  if (!["GET", "PATCH", "DELETE"].includes(req.method)) return next();

  try {
    await expirePendingSwaps();
    return next();
  } catch (err) {
    console.error("Errore nella scadenza automatica degli scambi:", err);
    return res
      .status(500)
      .json({ error: "Errore durante l'aggiornamento degli scambi scaduti" });
  }
});

router.get("/", getSwaps);
router.get("/:id", getSwapById);
router.delete("/:id", deleteSwap);

// POST /api/swaps - Crea una nuova proposta di scambio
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
  const hasOfferedProducts = offeredIds.length > 0;
  const hasRequestedProducts = requestedIds.length > 0;

  if (
    !proposerId ||
    (!hasOfferedProducts && !hasRequestedProducts) ||
    !Number.isFinite(cashAdjustment)
  ) {
    return res.status(400).json({
      error:
        "Servono proposer_id, almeno una carta tra offered_product_ids e requested_product_ids e un cash_adjustment valido",
    });
  }

  if (!hasOfferedProducts && cashAdjustment <= 0) {
    return res.status(400).json({
      error:
        "Per acquistare una carta senza offrirne altre è necessario indicare un conguaglio positivo",
    });
  }

  if (!hasRequestedProducts && cashAdjustment >= 0) {
    return res.status(400).json({
      error:
        "Per cedere una carta senza richiederne altre è necessario indicare un conguaglio negativo",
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

    // 2. Controlla che tutti i prodotti esistano
    const placeholders = allProductIds.map(() => "?").join(", ");
    const [products] = await connection.query(
      `SELECT id, owner_id, status
       FROM products
       WHERE id IN (${placeholders})
       ORDER BY id
       FOR UPDATE`,
      allProductIds,
    );

    if (products.length !== allProductIds.length) {
      await connection.rollback();
      return res
        .status(404)
        .json({ error: "Uno o più prodotti selezionati non esistono" });
    }

    // 3. Controlla stato e proprietà di ogni prodotto coinvolto
    for (const product of products) {
      if (!["available", "in_negotiation"].includes(product.status)) {
        await connection.rollback();
        return res.status(409).json({
          error: `Il prodotto #${product.id} non è disponibile (stato attuale: ${product.status})`,
        });
      }

      if (offeredIds.includes(product.id) && product.owner_id !== proposerId) {
        await connection.rollback();
        return res.status(403).json({
          error: `Non puoi offrire il prodotto #${product.id} perché non è tuo`,
        });
      }

      if (
        requestedIds.includes(product.id) &&
        product.owner_id === proposerId
      ) {
        await connection.rollback();
        return res.status(400).json({
          error: `Non puoi richiedere il tuo stesso prodotto #${product.id}`,
        });
      }
    }

    const requestedProducts = products.filter((product) =>
      requestedIds.includes(product.id),
    );
    const receiverId = hasRequestedProducts
      ? requestedProducts[0].owner_id
      : Number(req.body.receiver_id);

    if (!Number.isInteger(receiverId) || receiverId <= 0) {
      await connection.rollback();
      return res.status(400).json({
        error:
          "receiver_id è obbligatorio quando non vengono richieste carte",
      });
    }

    if (receiverId === proposerId) {
      await connection.rollback();
      return res
        .status(400)
        .json({ error: "Il ricevente non può coincidere con il proponente" });
    }

    if (requestedProducts.some((product) => product.owner_id !== receiverId)) {
      await connection.rollback();
      return res.status(400).json({
        error: "Tutti i prodotti richiesti devono appartenere allo stesso utente",
      });
    }

    if (!hasRequestedProducts) {
      const [receivers] = await connection.query(
        "SELECT id FROM users WHERE id = ?",
        [receiverId],
      );
      if (receivers.length === 0) {
        await connection.rollback();
        return res.status(404).json({ error: "Utente ricevente non trovato" });
      }
    }

    // 4. Inserisce la testata in swap_orders
    const [orderResult] = await connection.query(
      `INSERT INTO swap_orders
        (proposer_id, receiver_id, cash_adjustment, status, message)
       VALUES (?, ?, ?, 'pending', ?)`,
      [proposerId, receiverId, cashAdjustment, message],
    );
    const swapOrderId = orderResult.insertId;

    // 5. Collega i prodotti offerti e richiesti allo scambio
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

    // 6. Aggiorna i prodotti coinvolti a 'in_negotiation'
    await connection.query(
      `UPDATE products SET status = 'in_negotiation' WHERE id IN (${placeholders})`,
      allProductIds,
    );

    await connection.commit();

    res.status(201).json({
      id: swapOrderId,
      proposer_id: proposerId,
      receiver_id: receiverId,
      offered_product_ids: offeredIds,
      requested_product_ids: requestedIds,
      cash_adjustment: cashAdjustment,
      message,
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
      `SELECT id, proposer_id, receiver_id, cash_adjustment, status
       FROM swap_orders
       WHERE id = ?
       ${action === "accept" ? "FOR UPDATE" : ""}`,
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

    const lockedUsers =
      action === "accept"
        ? await lockSwapParticipants(
            connection,
            order.proposer_id,
            order.receiver_id,
          )
        : null;

    // 2. Recupera e, in accettazione, blocca le carte collegate alla proposta
    const [items] = await connection.query(
      `SELECT sop.product_id, sop.side, p.owner_id
       FROM swap_order_products sop
       JOIN products p ON p.id = sop.product_id
       WHERE sop.swap_order_id = ?
       ${action === "accept" ? "ORDER BY p.id FOR UPDATE" : ""}`,
      [swapId],
    );

    const offeredIds = items
      .filter((i) => i.side === "offered")
      .map((i) => i.product_id);
    const requestedItems = items.filter((i) => i.side === "requested");
    const requestedIds = requestedItems.map((i) => i.product_id);

    // Il responder deve possedere le carte richieste o coincidere col receiver.
    const ownsRequested =
      requestedItems.length > 0
        ? requestedItems.every((item) => item.owner_id === responderId)
        : responderId === order.receiver_id;

    if (!ownsRequested || responderId === order.proposer_id) {
      await connection.rollback();
      return res.status(403).json({
        error: "Non sei autorizzato a gestire questa proposta di scambio",
      });
    }

    if (action === "accept") {
      const walletSettled = await applySwapCashAdjustment(
        connection,
        order,
        lockedUsers,
      );
      if (!walletSettled) {
        await connection.rollback();
        return res.status(409).json({
          error: "Saldo wallet insufficiente per completare il conguaglio",
        });
      }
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
