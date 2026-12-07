const express = require("express");
const db = require("../db");

const router = express.Router();

// inizio GET /api/swaps - Lista proposte di scambio con carte offerte e richieste
router.get("/", async (req, res) => {
  try {
    const [orders] = await db.query(`
      SELECT
        so.id,
        so.proposer_id,
        u.username AS proposer_username,
        so.cash_adjustment,
        so.message,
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
  const clean = require("../utils/clean");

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
      `INSERT INTO swap_orders (proposer_id, cash_adjustment, message, status)
       VALUES (?, ?, ?, 'pending')`,
      [proposerId, cashAdjustment, message],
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

module.exports = router;
