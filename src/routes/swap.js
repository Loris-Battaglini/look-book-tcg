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
});

module.exports = router;
