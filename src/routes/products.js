const express = require("express");
const db = require("../db");

const router = express.Router();
const clean = require("../utils/clean");

// GET /api/products - Carte visibili in vetrina
router.get("/", async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT p.*, u.username AS owner_username
      FROM products p
      JOIN users u ON u.id = p.owner_id
      WHERE p.status IN ('available', 'in_negotiation')
      ORDER BY p.created_at DESC
    `);

    res.json(rows);
  } catch (err) {
    console.error("Errore GET /api/products:", err);
    res.status(500).json({ error: "Errore nel recupero delle carte" });
  }
});

// POST /api/products - Crea una slab o registra segnalazione anti-fake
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

module.exports = router;
