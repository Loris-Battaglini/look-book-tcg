const express = require("express");
const db = require("../db");
const { expirePendingSwaps } = require("../controllers/swapController");

const router = express.Router();
const { clean } = require("../utils/clean");
const productStatuses = new Set([
  "available",
  "in_negotiation",
  "in_collection",
  "completed",
  "donated",
]);
const manualProductStatuses = new Set(["available", "in_collection"]);
const productFields = new Set([
  "owner_id",
  "title",
  "set_name",
  "language",
  "grading_company",
  "grade",
  "cert_number",
  "image_url",
  "photos",
  "estimated_value",
  "notes",
  "status",
]);
const productColumnNames = [
  "owner_id",
  "title",
  "set_name",
  "language",
  "grading_company",
  "grade",
  "cert_number",
  "image_url",
  "photos",
  "estimated_value",
  "notes",
];

function isPositiveInteger(value) {
  if (typeof value !== "number" && typeof value !== "string") return false;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return false;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0;
}

function normalizeText(
  value,
  field,
  maxLength,
  { optional = false, uppercase = false } = {},
) {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && !value.trim())
  ) {
    return optional ? { value: null } : { error: `${field} è obbligatorio` };
  }
  if (typeof value !== "string" || value.trim().length > maxLength) {
    return { error: `${field} deve essere una stringa di massimo ${maxLength} caratteri` };
  }
  const normalized = value.trim();
  return { value: uppercase ? normalized.toUpperCase() : normalized };
}

function normalizePhotoUrl(value) {
  if (value === undefined || value === null || value === "") return { value: null };
  if (typeof value !== "string" || value.length > 255) {
    return { error: "Ogni riferimento foto deve essere una stringa di massimo 255 caratteri" };
  }
  if (/^\/uploads\/slabs\/[A-Za-z0-9._-]+$/.test(value) && !value.includes("..")) {
    return { value };
  }
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol)) return { value };
  } catch {
    return { error: "Riferimento foto non valido" };
  }
  return { error: "Riferimento foto non valido" };
}

function parsePhotos(value) {
  if (value === undefined || value === null) return [];
  const photos = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(photos)) {
    throw new Error("Il campo products.photos non contiene un array JSON");
  }
  return photos;
}

function formatProduct(row) {
  if (!Object.hasOwn(row, "photos") && !Object.hasOwn(row, "image_url")) return row;
  const photos = parsePhotos(row.photos);
  const imageUrl = row.image_url || photos[0] || null;
  if (imageUrl && !photos.includes(imageUrl)) photos.unshift(imageUrl);
  return { ...row, image_url: imageUrl, photos: photos.slice(0, 10) };
}

function normalizePhotos(body, existing) {
  const photosWasProvided = Object.hasOwn(body, "photos");
  const imageWasProvided = Object.hasOwn(body, "image_url");
  if (photosWasProvided && (!Array.isArray(body.photos) || body.photos.length > 10)) {
    return { error: "photos deve essere un array con al massimo 10 riferimenti" };
  }
  let photos = [];
  if (photosWasProvided) {
    for (const photo of body.photos) {
      const normalized = normalizePhotoUrl(photo);
      if (normalized.error) return normalized;
      if (normalized.value && !photos.includes(normalized.value)) photos.push(normalized.value);
    }
  } else if (existing) {
    photos = parsePhotos(existing.photos);
  }

  const rawImageUrl = imageWasProvided
    ? body.image_url
    : photosWasProvided
      ? photos[0]
      : existing
        ? existing.image_url
        : photos[0];
  const normalizedImage = normalizePhotoUrl(rawImageUrl);
  if (normalizedImage.error) return normalizedImage;
  const imageUrl = normalizedImage.value || photos[0] || null;
  if (imageUrl && !photos.includes(imageUrl)) photos.unshift(imageUrl);
  if (photos.length > 10) return { error: "Sono consentiti al massimo 10 riferimenti foto" };
  return { value: { image_url: imageUrl, photos } };
}

function normalizeProduct(body, { existing = null, replace = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Il body deve essere un oggetto JSON" };
  }
  const unknownFields = Object.keys(body).filter((field) => !productFields.has(field));
  if (unknownFields.length > 0) {
    return { error: `Campi non modificabili o sconosciuti: ${unknownFields.join(", ")}` };
  }
  if (
    Object.hasOwn(body, "status") &&
    (!existing || body.status !== existing.status)
  ) {
    return { error: "Lo stato va modificato tramite l'endpoint dedicato" };
  }

  const values = {};
  const fieldConfig = {
    title: { maxLength: 150 },
    set_name: { maxLength: 100, optional: true },
    language: { maxLength: 30, defaultValue: "EN", uppercase: true },
    grading_company: { maxLength: 20, uppercase: true },
    cert_number: { maxLength: 50 },
    notes: { optional: true },
  };
  for (const [field, config] of Object.entries(fieldConfig)) {
    if (!replace && !Object.hasOwn(body, field)) continue;
    const rawValue = Object.hasOwn(body, field)
      ? body[field]
      : config.defaultValue ?? null;
    const normalized = normalizeText(rawValue, field, config.maxLength || 1000, {
      optional: Boolean(config.optional),
      uppercase: Boolean(config.uppercase),
    });
    if (normalized.error) return normalized;
    values[field] = normalized.value;
  }

  for (const field of ["grade", "estimated_value"]) {
    if (!replace && !Object.hasOwn(body, field)) continue;
    const rawValue = Object.hasOwn(body, field)
      ? body[field]
      : existing && existing[field];
    const number = Number(rawValue);
    const valid =
      Number.isFinite(number) &&
      number >= 0 &&
      (field !== "grade" ||
        (number > 0 &&
          number <= 10 &&
          Math.abs(number * 10 - Math.round(number * 10)) < 1e-8)) &&
      (field !== "estimated_value" ||
        (number <= 99999999.99 &&
          Math.abs(number * 100 - Math.round(number * 100)) < 1e-7));
    if (!valid) {
      return { error: `${field} non valido` };
    }
    values[field] = number;
  }

  if (replace || Object.hasOwn(body, "owner_id")) {
    if (!isPositiveInteger(body.owner_id)) return { error: "owner_id non valido" };
    const ownerId = Number(body.owner_id);
    values.owner_id = ownerId;
  } else if (existing) {
    values.owner_id = existing.owner_id;
  } else {
    return { error: "owner_id è obbligatorio" };
  }

  if (replace || Object.hasOwn(body, "photos") || Object.hasOwn(body, "image_url")) {
    const normalizedPhotos = normalizePhotos(body, existing);
    if (normalizedPhotos.error) return normalizedPhotos;
    values.image_url = normalizedPhotos.value.image_url;
    values.photos = normalizedPhotos.value.photos;
  }

  if (!replace && Object.keys(values).every((field) => field === "owner_id")) {
    return { error: "Indica almeno un campo modificabile" };
  }
  return { values };
}

async function hasActivePendingSwap(connection, productId) {
  const [orders] = await connection.query(
    `SELECT so.id
     FROM swap_order_products sop
     JOIN swap_orders so ON so.id = sop.swap_order_id
     WHERE sop.product_id = ?
       AND so.status = 'pending'
       AND so.created_at > DATE_SUB(NOW(), INTERVAL 3 DAY)
     ORDER BY so.id
     LIMIT 1`,
    [productId],
  );
  return orders.length > 0;
}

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

router.use(async (req, res, next) => {
  if (req.method !== "GET" || req.path !== "/") return next();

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
});

// POST /api/products - Crea una slab o registra segnalazione anti-fake
router.post("/", async (req, res) => {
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
});

// GET /api/products/:id - Dettaglio carta
router.get("/:id", async (req, res) => {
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
});

router.put("/:id", (req, res) => updateProduct(req, res, true));
router.patch("/:id", (req, res) => updateProduct(req, res, false));

router.delete("/:id", async (req, res) => {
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
});

// PATCH /api/products/:id/status - Sposta una carta tra collezione e vetrina
router.patch("/:id/status", async (req, res) => {
  const productId = Number(req.params.id);
  const body = req.body || {};
  const ownerId = Number(body.owner_id);
  const status = clean(body.status);

  if (
    !isPositiveInteger(productId) ||
    !isPositiveInteger(body.owner_id)
  ) {
    return res
      .status(400)
      .json({ error: "ID prodotto e owner_id validi sono obbligatori" });
  }

  if (!manualProductStatuses.has(status)) {
    return res.status(400).json({
      error: "Lo stato deve essere 'available' oppure 'in_collection'",
    });
  }

  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const [rows] = await connection.query(
      "SELECT id, owner_id, status FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );

    if (rows.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Carta non trovata" });
    }

    const product = rows[0];
    if (Number(product.owner_id) !== ownerId) {
      await connection.rollback();
      transactionStarted = false;
      return res
        .status(403)
        .json({ error: "Non sei il proprietario di questa carta" });
    }

    if (await hasActivePendingSwap(connection, productId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "La carta è inclusa in una proposta di scambio attiva",
      });
    }

    if (["in_negotiation", "completed", "donated"].includes(product.status)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: `La carta con stato '${product.status}' non può essere spostata manualmente`,
      });
    }

    await connection.query(
      "UPDATE products SET status = ? WHERE id = ?",
      [status, productId],
    );
    const [updatedRows] = await connection.query(
      `SELECT p.*, u.username AS owner_username
       FROM products p
       JOIN users u ON u.id = p.owner_id
       WHERE p.id = ?`,
      [productId],
    );
    if (updatedRows.length === 0) {
      throw new Error("Carta non trovata dopo l'aggiornamento dello stato");
    }

    await connection.commit();
    transactionStarted = false;
    return res.json(formatProduct(updatedRows[0]));
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error(
          "Errore rollback PATCH /api/products/:id/status:",
          rollbackError,
        );
      }
    }
    console.error("Errore PATCH /api/products/:id/status:", err);
    return res
      .status(500)
      .json({ error: "Errore durante l'aggiornamento dello stato della carta" });
  } finally {
    if (connection) connection.release();
  }
});

// PATCH /api/products/:id/relist - Rimette in vetrina una carta dalla collezione privata
router.patch("/:id/relist", async (req, res) => {
  const productId = Number(req.params.id);
  const ownerId = Number(req.body && req.body.owner_id);

  if (!isPositiveInteger(productId) || !isPositiveInteger(req.body && req.body.owner_id)) {
    return res
      .status(400)
      .json({ error: "ID prodotto e owner_id sono obbligatori" });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const [rows] = await connection.query(
      "SELECT id, owner_id, status FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );

    if (rows.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Carta non trovata" });
    }

    const product = rows[0];
    if (Number(product.owner_id) !== ownerId) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(403).json({ error: "Non sei il proprietario di questa carta" });
    }
    if (await hasActivePendingSwap(connection, productId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: "La carta è inclusa in una proposta di scambio attiva",
      });
    }

    if (product.status !== "in_collection") {
      await connection.rollback();
      transactionStarted = false;
      if (["donated", "completed", "in_negotiation"].includes(product.status)) {
        return res.status(409).json({
          error: `Una carta con stato '${product.status}' non può essere rilistata`,
        });
      }
      return res.status(400).json({
        error: `Puoi rilistare solo carte in collezione (stato attuale: ${product.status})`,
      });
    }

    await connection.query("UPDATE products SET status = 'available' WHERE id = ?", [
      productId,
    ]);
    await connection.commit();
    transactionStarted = false;
    return res.json({
      id: productId,
      status: "available",
      message: "Carta rimessa in vetrina con successo",
    });
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback PATCH /api/products/:id/relist:", rollbackError);
      }
    }
    console.error("Errore PATCH /api/products/:id/relist:", err);
    res
      .status(500)
      .json({ error: "Errore durante la rilistatura della carta" });
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
