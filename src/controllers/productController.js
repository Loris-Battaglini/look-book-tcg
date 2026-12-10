const db = require("../db");
const { clean } = require("../utils/clean");
const {
  productStatuses,
  productColumnNames,
  isPositiveInteger,
  normalizeProduct,
  formatProduct,
  hasActivePendingSwap,
} = require("../services/productService");

async function updateProduct(req, res, replace) {
  const productId = Number(req.params.id);
  if (!isPositiveInteger(productId)) {
    return res.status(400).json({ error: "ID prodotto non valido" });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const [products] = await connection.query(
      "SELECT * FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );
    if (products.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Carta non trovata" });
    }

    const product = products[0];
    if (!isPositiveInteger(req.body && req.body.owner_id)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(400).json({ error: "owner_id è obbligatorio" });
    }
    if (Number(product.owner_id) !== Number(req.body.owner_id)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(403).json({ error: "Non sei il proprietario di questa carta" });
    }
    if (["donated", "completed", "in_negotiation"].includes(product.status)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: `Una carta con stato '${product.status}' non può essere modificata`,
      });
    }
    if (await hasActivePendingSwap(connection, productId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "La carta è inclusa in una proposta di scambio attiva",
      });
    }

    const normalized = normalizeProduct(req.body, { existing: product, replace });
    if (normalized.error) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(400).json({ error: normalized.error });
    }
    const fields = Object.keys(normalized.values).filter((field) => field !== "owner_id");
    const assignments = fields.map((field) => `${field} = ?`).join(", ");
    const values = fields.map((field) =>
      field === "photos"
        ? JSON.stringify(normalized.values[field])
        : normalized.values[field],
    );
    await connection.query(
      `UPDATE products SET ${assignments} WHERE id = ?`,
      [...values, productId],
    );
    const [updatedProducts] = await connection.query(
      `SELECT p.*, u.username AS owner_username
       FROM products p
       JOIN users u ON u.id = p.owner_id
       WHERE p.id = ?`,
      [productId],
    );
    if (updatedProducts.length === 0) {
      throw new Error("Carta non trovata dopo l'aggiornamento");
    }
    await connection.commit();
    transactionStarted = false;
    return res.json(formatProduct(updatedProducts[0]));
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback aggiornamento prodotto:", rollbackError);
      }
    }
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Certificato già registrato" });
    }
    console.error("Errore aggiornamento prodotto:", error);
    return res.status(500).json({ error: "Errore durante l'aggiornamento della carta" });
  } finally {
    if (connection) connection.release();
  }
}

async function listProducts(req, res) {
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

    if (query.owner_id !== undefined && String(query.owner_id).trim() !== "") {
      const ownerId = Number(query.owner_id);
      if (!isPositiveInteger(ownerId)) {
        return res.status(400).json({ error: "Parametro owner_id non valido" });
      }
      conditions.push("p.owner_id = ?");
      params.push(ownerId);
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
      if (
        !Number.isFinite(numericGrade) ||
        numericGrade < (field === "grade" ? 1 : 0) ||
        numericGrade > 10 ||
        Math.abs(numericGrade * 10 - Math.round(numericGrade * 10)) >= 1e-8
      ) {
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
      ORDER BY
        CASE p.status
          WHEN 'available' THEN 0
          WHEN 'in_negotiation' THEN 1
          ELSE 2
        END,
        p.created_at DESC
    `, params);

    return res.json(rows.map(formatProduct));
  } catch (err) {
    console.error("Errore GET /api/products:", err);
    res.status(500).json({ error: "Errore nel recupero delle carte" });
  }

}

async function createProduct(req, res) {
  const normalized = normalizeProduct(req.body, { replace: true });
  if (normalized.error) return res.status(400).json({ error: normalized.error });

  const values = normalized.values;
  try {
    const [owners] = await db.query("SELECT id FROM users WHERE id = ?", [
      values.owner_id,
    ]);
    if (owners.length === 0) {
      return res.status(404).json({ error: "Proprietario non trovato" });
    }

    const [existing] = await db.query(
      "SELECT id, title, status FROM products WHERE grading_company = ? AND cert_number = ?",
      [values.grading_company, values.cert_number],
    );

    if (existing.length > 0) {
      await db.query(
        `INSERT INTO slab_reports
          (reporter_user_id, existing_product_id, grading_company, cert_number, attempted_title, notes)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          values.owner_id,
          existing[0].id,
          values.grading_company,
          values.cert_number,
          values.title,
          values.notes,
        ],
      );
      return res.status(409).json({
        error: "Slab già registrata: possibile duplicato o contraffazione",
        verification_notice:
          "Invia foto fronte/retro della slab e del certificato a verifica@lookbook-tcg.it",
        existing_product: existing[0],
      });
    }

    const insertValues = productColumnNames.map((field) => {
      if (field === "photos") return JSON.stringify(values.photos);
      return values[field] ?? null;
    });
    const [result] = await db.query(
      `INSERT INTO products
        (${productColumnNames.join(", ")}, status)
       VALUES (${productColumnNames.map(() => "?").join(", ")}, 'available')`,
      insertValues,
    );
    return res.status(201).json({
      id: result.insertId,
      ...values,
      status: "available",
    });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Slab già registrata" });
    }
    console.error("Errore POST /api/products:", err);
    return res.status(500).json({ error: "Errore nel salvataggio della carta" });
  }

}

async function listSoldProducts(req, res) {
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
        p.image_url,
        p.photos,
        p.estimated_value,
        u.username AS current_owner
      FROM products p
      JOIN users u ON u.id = p.owner_id
      WHERE p.status = 'completed'
      ORDER BY p.id DESC
    `);

    res.json(rows.map(formatProduct));
  } catch (err) {
    console.error("Errore GET /api/products/sold:", err);
    res
      .status(500)
      .json({ error: "Errore nel recupero dello storico vendite" });
  }

}

async function getProductById(req, res) {
  const productId = Number(req.params.id);
  if (!isPositiveInteger(productId)) {
    return res.status(400).json({ error: "ID prodotto non valido" });
  }
  try {
    const [rows] = await db.query(
      `SELECT p.*, u.username AS owner_username
       FROM products p
       JOIN users u ON u.id = p.owner_id
       WHERE p.id = ?`,
      [productId],
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Carta non trovata" });
    }
    return res.json(formatProduct(rows[0]));
  } catch (err) {
    console.error("Errore GET /api/products/:id:", err);
    return res.status(500).json({ error: "Errore nel recupero della carta" });
  }

}

async function deleteProduct(req, res) {
  const productId = Number(req.params.id);
  const ownerId = Number(req.body && req.body.owner_id);
  if (!isPositiveInteger(productId) || !isPositiveInteger(req.body && req.body.owner_id)) {
    return res.status(400).json({ error: "ID prodotto e owner_id validi sono obbligatori" });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const [products] = await connection.query(
      "SELECT id, owner_id, status FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );
    if (products.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Carta non trovata" });
    }
    const product = products[0];
    if (Number(product.owner_id) !== ownerId) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(403).json({ error: "Non sei il proprietario di questa carta" });
    }
    if (["donated", "completed", "in_negotiation"].includes(product.status)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: `Una carta con stato '${product.status}' non può essere eliminata`,
      });
    }
    if (await hasActivePendingSwap(connection, productId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "La carta è inclusa in una proposta di scambio attiva",
      });
    }
    const [donations] = await connection.query(
      "SELECT id FROM slab_donations WHERE product_id = ? LIMIT 1",
      [productId],
    );
    if (donations.length > 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({ error: "Una slab donata non può essere eliminata" });
    }
    const [reports] = await connection.query(
      "SELECT id FROM slab_reports WHERE existing_product_id = ? LIMIT 1",
      [productId],
    );
    if (reports.length > 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "Una carta con segnalazioni di verifica non può essere eliminata",
      });
    }

    const [linkedOrders] = await connection.query(
      `SELECT swap_order_id
       FROM swap_order_products
       WHERE product_id = ?
       LIMIT 1`,
      [productId],
    );
    if (linkedOrders.length > 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "Una carta presente nello storico di uno scambio non può essere eliminata",
      });
    }

    await connection.query("DELETE FROM products WHERE id = ?", [productId]);
    await connection.commit();
    transactionStarted = false;
    return res.json({ id: productId, deleted: true });
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback eliminazione prodotto:", rollbackError);
      }
    }
    console.error("Errore DELETE /api/products/:id:", error);
    return res.status(500).json({ error: "Errore durante l'eliminazione della carta" });
  } finally {
    if (connection) connection.release();
  }

}

module.exports = {
  listProducts,
  createProduct,
  listSoldProducts,
  getProductById,
  updateProduct,
  deleteProduct,
};
