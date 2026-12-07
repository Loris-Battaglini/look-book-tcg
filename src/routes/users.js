const express = require("express");
const db = require("../db");

const router = express.Router();

// GET /api/users - Lista utenti
router.get("/", async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, username, email, created_at FROM users ORDER BY id DESC",
    );
    res.json(rows);
  } catch (err) {
    console.error("Errore GET /api/users:", err);
    res.status(500).json({ error: "Errore nel recupero degli utenti" });
  }
});

// POST /api/users - Crea un nuovo utente
router.post("/", async (req, res) => {
  const username =
    typeof req.body.username === "string" ? req.body.username.trim() : "";
  const email =
    typeof req.body.email === "string"
      ? req.body.email.trim().toLowerCase()
      : "";

  if (!username || !email) {
    return res.status(400).json({
      error: "I campi username ed email sono obbligatori",
    });
  }

  // Query parametrizzata: i ? vengono sostituiti in sicurezza da MySQL
  // con i valori dell'array (previene SQL injection e gestisce apici/caratteri speciali).
  try {
    const [result] = await db.query(
      "INSERT INTO users (username, email) VALUES (?, ?)",
      [username, email],
    );

    res.status(201).json({
      id: result.insertId,
      username,
      email,
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: "Username o email già in uso",
      });
    }
    console.error("Errore POST /api/users:", err);
    res.status(500).json({ error: `Errore nella creazione dell'utente` });
  }
});

module.exports = router;
