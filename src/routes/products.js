const express = require("express");
const db = require("../db");

const router = express.Router();
const { clean } = require("../utils/clean");
const productStatuses = new Set([
  "available",
  "in_negotiation",
  "in_collection",
  "completed",
]);

// GET /api/products - Carte visibili in vetrina
router.get("/", async (req, res) => {
  try {
    const query = req.query || {};
    const conditions = [];
    const params = [];
    const status = clean(query.status);

    if (status) {
      if (!productStatuses.has(status)) {
        return res.status(400).json({ error: "Parametro status non valido" });
      }
      conditions.push("p.status = ?");
      params.push(status);
    } else {
      conditions.push("p.status IN ('available', 'in_negotiation')");
    }

    const gradingCompany = clean(query.grading_company);
    if (gradingCompany) {
      conditions.push("UPPER(p.grading_company) = UPPER(?)");
      params.push(gradingCompany);
    }

    for (const [field, operator] of [
      ["grade", "="],
      ["min_grade", ">="],
    ]) {
      const value = query[field];
      if (value === undefined || String(value).trim() === "") continue;

      const numericGrade = Number(value);
      if (!Number.isFinite(numericGrade)) {
        return res
          .status(400)
          .json({ error: `Parametro ${field} non valido` });
      }

      conditions.push(`CAST(p.grade AS DECIMAL(4,1)) ${operator} ?`);
      params.push(numericGrade);
    }

    const [rows] = await db.query(`
      SELECT p.*, u.username AS owner_username
      FROM products p
      JOIN users u ON u.id = p.owner_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY p.created_at DESC
    `, params);

    res.json(rows);
  } catch (err) {
    console.error("Errore GET /api/products:", err);
    res.status(500).json({ error: "Errore nel recupero delle carte" });
  }
});

// inizio POST /api/products - Crea una slab o registra segnalazione anti-fake
router.post("/", async (req, res) => {
  const ownerId = Number(req.body.owner_id);
  const title = clean(req.body.title);
  const setName = clean(req.body.set_name) || null;
  const language = clean(req.body.language).toUpperCase() || "EN";
  const gradingCompany = clean(req.body.grading_company).toUpperCase();
  const grade = Number(req.body.grade);
  const certNumber = clean(req.body.cert_number);
  const estimatedValue = Number(req.body.estimated_value);
  const notes = clean(req.body.notes) || null;

  if (
    !ownerId ||
    !title ||
    !gradingCompany ||
    !certNumber ||
    !grade ||
    Number.isNaN(estimatedValue)
  ) {
    return res.status(400).json({
      error: "Campi obbligatori mancanti o non validi",
    });
  }

  try {
    const [owners] = await db.query("SELECT id FROM users WHERE id = ?", [
      ownerId,
    ]);
    if (owners.length === 0) {
      return res.status(404).json({ error: "Proprietario non trovato" });
    }

    const [existing] = await db.query(
      "SELECT id, title, status FROM products WHERE grading_company = ? AND cert_number = ?",
      [gradingCompany, certNumber],
    );

    if (existing.length > 0) {
      const original = existing[0];

      await db.query(
        `INSERT INTO slab_reports
          (reporter_user_id, existing_product_id, grading_company, cert_number, attempted_title, notes)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [ownerId, original.id, gradingCompany, certNumber, title, notes],
      );

      return res.status(409).json({
        error: "Slab già registrata: possibile duplicato o contraffazione",
        verification_notice:
          "Invia foto fronte/retro della slab e del certificato a verifica@lookbook-tcg.it",
        existing_product: original,
      });
    }

    const [result] = await db.query(
      `INSERT INTO products
        (owner_id, title, set_name, language, grading_company, grade, cert_number, estimated_value, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available')`,
      [
        ownerId,
        title,
        setName,
        language,
        gradingCompany,
        grade,
        certNumber,
        estimatedValue,
        notes,
      ],
    );

    res.status(201).json({
      id: result.insertId,
      owner_id: ownerId,
      title,
      set_name: setName,
      language,
      grading_company: gradingCompany,
      grade,
      cert_number: certNumber,
      estimated_value: estimatedValue,
      notes,
      status: "available",
    });
  } catch (err) {
    console.error("Errore POST /api/products:", err);
    res.status(500).json({ error: "Errore nel salvataggio della carta" });
  }
});

// GET /api/products/sold - Storico slab vendute/scambiate (stile eBay Sold)
router.get("/sold", async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT
        p.id,
        p.title,
        p.set_name,
        p.language,
        p.grading_company,
        p.grade,
        p.cert_number,
        p.estimated_value,
        u.username AS current_owner
      FROM products p
      JOIN users u ON u.id = p.owner_id
      WHERE p.status = 'completed'
      ORDER BY p.id DESC
    `);

    res.json(rows);
  } catch (err) {
    console.error("Errore GET /api/products/sold:", err);
    res
      .status(500)
      .json({ error: "Errore nel recupero dello storico vendite" });
  }
});

// PATCH /api/products/:id/relist - Rimette in vetrina una carta dalla collezione privata
router.patch("/:id/relist", async (req, res) => {
  const productId = Number(req.params.id);
  const ownerId = Number(req.body.owner_id);

  if (!productId || !ownerId) {
    return res
      .status(400)
      .json({ error: "ID prodotto e owner_id sono obbligatori" });
  }

  try {
    const [rows] = await db.query(
      "SELECT id, owner_id, status FROM products WHERE id = ?",
      [productId],
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "Carta non trovata" });
    }

    const product = rows[0];

    if (product.owner_id !== ownerId) {
      return res
        .status(403)
        .json({ error: "Non sei il proprietario di questa carta" });
    }

    if (product.status !== "in_collection") {
      return res.status(400).json({
        error: `Puoi rilistare solo carte in collezione (stato attuale: ${product.status})`,
      });
    }

    await db.query("UPDATE products SET status = 'available' WHERE id = ?", [
      productId,
    ]);

    res.json({
      id: productId,
      status: "available",
      message: "Carta rimessa in vetrina con successo",
    });
  } catch (err) {
    console.error("Errore PATCH /api/products/:id/relist:", err);
    res
      .status(500)
      .json({ error: "Errore durante la rilistatura della carta" });
  }
});

module.exports = router;
