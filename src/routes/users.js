const express = require("express");
const db = require("../db");
const { clean } = require("../utils/clean");
const { releaseConnection } = require("../utils/connection");

const router = express.Router();
const userColumns = "id, first_name, last_name, username, email, wallet_balance, created_at";
const editableUserFields = new Set(["first_name", "last_name", "username", "email"]);

function isPositiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0;
}

function normalizeName(value, field) {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && !value.trim())
  ) {
    return { value: null };
  }
  if (typeof value !== "string" || value.trim().length > 80) {
    return { error: `${field} deve essere una stringa di massimo 80 caratteri` };
  }
  return { value: value.trim() };
}

function normalizeUser(body, { replace = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Il body deve essere un oggetto JSON" };
  }

  const unknownFields = Object.keys(body).filter(
    (field) => !editableUserFields.has(field),
  );
  if (unknownFields.length > 0) {
    return { error: `Campi non modificabili: ${unknownFields.join(", ")}` };
  }

  const values = {};
  for (const field of ["first_name", "last_name"]) {
    if (replace || Object.hasOwn(body, field)) {
      const normalized = normalizeName(body[field], field);
      if (normalized.error) return normalized;
      values[field] = normalized.value;
    }
  }

  for (const field of ["username", "email"]) {
    if (!replace && !Object.hasOwn(body, field)) continue;
    const value = clean(body[field]);
    if (!value || value.length > (field === "username" ? 50 : 120)) {
      return { error: `${field} è obbligatorio e ha una lunghezza non valida` };
    }
    if (field === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return { error: "email non valida" };
    }
    values[field] = field === "email" ? value.toLowerCase() : value;
  }

  if (replace && (!values.username || !values.email)) {
    return { error: "username ed email sono obbligatori" };
  }
  if (!replace && Object.keys(values).length === 0) {
    return { error: "Indica almeno un campo modificabile" };
  }
  return { values };
}

async function lockUserForUpdate(connection, userId) {
  const [users] = await connection.query(
    "SELECT id FROM users WHERE id = ? FOR UPDATE",
    [userId],
  );
  return users[0] || null;
}

async function updateUser(req, res, replace) {
  const userId = Number(req.params.id);
  if (!isPositiveInteger(userId)) {
    return res.status(400).json({ error: "ID utente non valido" });
  }

  const normalized = normalizeUser(req.body, { replace });
  if (normalized.error) {
    return res.status(400).json({ error: normalized.error });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const existingUser = await lockUserForUpdate(connection, userId);
    if (!existingUser) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Utente non trovato" });
    }

    const assignments = Object.keys(normalized.values)
      .map((field) => `${field} = ?`)
      .join(", ");
    const values = Object.values(normalized.values);
    await connection.query(
      `UPDATE users SET ${assignments} WHERE id = ?`,
      [...values, userId],
    );
    const [updatedUsers] = await connection.query(
      `SELECT ${userColumns} FROM users WHERE id = ?`,
      [userId],
    );

    await connection.commit();
    transactionStarted = false;
    return res.json(updatedUsers[0]);
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback aggiornamento utente:", rollbackError);
      }
    }
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Username o email già in uso" });
    }
    console.error("Errore aggiornamento utente:", error);
    return res.status(500).json({ error: "Errore durante l'aggiornamento dell'utente" });
  } finally {
    releaseConnection(connection);
  }
}

router.get("/", async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT ${userColumns} FROM users ORDER BY id DESC`,
    );
    return res.json(rows);
  } catch (error) {
    console.error("Errore GET /api/users:", error);
    return res.status(500).json({ error: "Errore nel recupero degli utenti" });
  }
});

router.get("/:id", async (req, res) => {
  const userId = Number(req.params.id);
  if (!isPositiveInteger(userId)) {
    return res.status(400).json({ error: "ID utente non valido" });
  }
  try {
    const [rows] = await db.query(
      `SELECT ${userColumns} FROM users WHERE id = ?`,
      [userId],
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Utente non trovato" });
    }
    return res.json(rows[0]);
  } catch (error) {
    console.error("Errore GET /api/users/:id:", error);
    return res.status(500).json({ error: "Errore nel recupero dell'utente" });
  }
});

router.post("/", async (req, res) => {
  const normalized = normalizeUser(req.body, { replace: true });
  if (normalized.error) {
    return res.status(400).json({ error: normalized.error });
  }

  const { first_name, last_name, username, email } = normalized.values;
  try {
    const [result] = await db.query(
      `INSERT INTO users (first_name, last_name, username, email)
       VALUES (?, ?, ?, ?)`,
      [first_name ?? null, last_name ?? null, username, email],
    );
    return res.status(201).json({
      id: result.insertId,
      first_name: first_name ?? null,
      last_name: last_name ?? null,
      username,
      email,
    });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Username o email già in uso" });
    }
    console.error("Errore POST /api/users:", error);
    return res.status(500).json({ error: "Errore nella creazione dell'utente" });
  }
});

router.put("/:id", (req, res) => updateUser(req, res, true));
router.patch("/:id", (req, res) => updateUser(req, res, false));

router.delete("/:id", async (req, res) => {
  const userId = Number(req.params.id);
  if (!isPositiveInteger(userId)) {
    return res.status(400).json({ error: "ID utente non valido" });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const user = await lockUserForUpdate(connection, userId);
    if (!user) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Utente non trovato" });
    }

    const [relatedOrders] = await connection.query(
      `SELECT id
       FROM swap_orders
       WHERE proposer_id = ? OR receiver_id = ?
       LIMIT 1
       FOR UPDATE`,
      [userId, userId],
    );
    const [ownedProducts] = await connection.query(
      "SELECT id FROM products WHERE owner_id = ? LIMIT 1 FOR UPDATE",
      [userId],
    );
    const [slabIntakes] = await connection.query(
      "SELECT id FROM slab_intakes WHERE owner_id = ? LIMIT 1 FOR UPDATE",
      [userId],
    );
    const [donations] = await connection.query(
      "SELECT id FROM slab_donations WHERE donor_id = ? LIMIT 1 FOR UPDATE",
      [userId],
    );
    const [reports] = await connection.query(
      "SELECT id FROM slab_reports WHERE reporter_user_id = ? LIMIT 1 FOR UPDATE",
      [userId],
    );
    if (
      relatedOrders.length > 0 ||
      ownedProducts.length > 0 ||
      slabIntakes.length > 0 ||
      donations.length > 0 ||
      reports.length > 0
    ) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "L'utente ha prodotti, bozze, segnalazioni, donazioni o scambi associati e non può essere eliminato",
      });
    }

    await connection.query("DELETE FROM users WHERE id = ?", [userId]);
    await connection.commit();
    transactionStarted = false;
    return res.json({ id: userId, deleted: true });
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback eliminazione utente:", rollbackError);
      }
    }
    console.error("Errore DELETE /api/users/:id:", error);
    return res.status(500).json({ error: "Errore durante l'eliminazione dell'utente" });
  } finally {
    releaseConnection(connection);
  }
});

module.exports = router;
