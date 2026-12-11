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

async function lockProductForUpdate(connection, productId, { full = false } = {}) {
  const columns = full ? "*" : "id, owner_id, status";
  const [products] = await connection.query(
    `SELECT ${columns} FROM products WHERE id = ? FOR UPDATE`,
    [productId],
  );
  return products[0] || null;
}

function isProductOwner(product, ownerId) {
  return Number(product.owner_id) === Number(ownerId);
}

async function lockProductForMutation(
  connection,
  productId,
  ownerId,
  { full = false, validateOwner, validateBeforeActiveSwap } = {},
) {
  // Keep endpoint-specific checks in their original position in the sequence.
  const product = await lockProductForUpdate(connection, productId, { full });
  if (!product) {
    return { error: { status: 404, message: "Carta non trovata" } };
  }

  const ownerError = validateOwner?.();
  if (ownerError) return { error: ownerError };

  if (!isProductOwner(product, ownerId)) {
    return {
      error: {
        status: 403,
        message: "Non sei il proprietario di questa carta",
      },
    };
  }

  const statusError = validateBeforeActiveSwap?.(product);
  if (statusError) return { error: statusError };

  if (await hasActivePendingSwap(connection, productId)) {
    return {
      error: {
        status: 409,
        message: "La carta è inclusa in una proposta di scambio attiva",
      },
    };
  }

  return { product };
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
       AND (so.status = 'pending' OR so.status = 'awaiting_payment')
       AND so.created_at > DATE_SUB(NOW(), INTERVAL 3 DAY)
     ORDER BY so.id
     LIMIT 1`,
    [productId],
  );
  return orders.length > 0;
}

module.exports = {
  productStatuses,
  manualProductStatuses,
  productColumnNames,
  isPositiveInteger,
  normalizeProduct,
  formatProduct,
  lockProductForUpdate,
  isProductOwner,
  hasActivePendingSwap,
  lockProductForMutation,
};
