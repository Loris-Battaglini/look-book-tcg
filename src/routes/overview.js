const express = require("express");
const db = require("../db");

const router = express.Router();

// GET /api/overview - Stato rapido di utenti, carte, scambi e segnalazioni
router.get("/", async (req, res) => {
  try {
    const [users] = await db.query(
      "SELECT id, username, email, created_at FROM users ORDER BY id",
    );

    const [products] = await db.query(`
      SELECT
        p.id,
        p.title,
        p.grading_company,
        p.grade,
        p.cert_number,
        p.estimated_value,
        p.status,
        p.owner_id,
        u.username AS owner_username
      FROM products p
      JOIN users u ON u.id = p.owner_id
      ORDER BY p.id
    `);

    const [swaps] = await db.query(`
      SELECT
        so.id,
        so.proposer_id,
        u.username AS proposer_username,
        so.cash_adjustment,
        so.status,
        so.created_at
      FROM swap_orders so
      JOIN users u ON u.id = so.proposer_id
      ORDER BY so.id DESC
    `);

    const [swapItems] = await db.query(`
      SELECT swap_order_id, product_id, side
      FROM swap_order_products
      ORDER BY id
    `);

    const [reports] = await db.query(`
      SELECT
        id,
        reporter_user_id,
        existing_product_id,
        grading_company,
        cert_number,
        attempted_title,
        created_at
      FROM slab_reports
      ORDER BY id DESC
    `);

    const swapsWithItems = swaps.map((s) => ({
      ...s,
      offered: swapItems
        .filter((i) => i.swap_order_id === s.id && i.side === "offered")
        .map((i) => i.product_id),
      requested: swapItems
        .filter((i) => i.swap_order_id === s.id && i.side === "requested")
        .map((i) => i.product_id),
    }));

    res.json({
      counts: {
        users: users.length,
        products: products.length,
        swaps: swaps.length,
        reports: reports.length,
      },
      users,
      products,
      swaps: swapsWithItems,
      reports,
    });
  } catch (err) {
    console.error("Errore GET /api/overview:", err);
    res.status(500).json({ error: "Errore nel recupero della panoramica" });
  }
});

module.exports = router;
