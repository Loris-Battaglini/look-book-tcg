const { releaseConnection } = require("../utils/connection");

function isPositiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0;
}

function createDonationController({ db, expirePendingSwaps } = {}) {
  if (
    !db ||
    typeof db.query !== "function" ||
    typeof db.getConnection !== "function"
  ) {
    throw new TypeError("È necessario un adapter database con query() e getConnection()");
  }
  if (typeof expirePendingSwaps !== "function") {
    throw new TypeError("È necessario il servizio di scadenza degli scambi");
  }

  async function listCharities(req, res) {
    try {
      const [rows] = await db.query(
        `SELECT id, name, mission, city, contact_email, created_at
         FROM partner_charities
         WHERE is_active = 1
         ORDER BY name, id`,
      );
      return res.json(rows);
    } catch (error) {
      console.error("Errore GET /api/charities:", error);
      return res
        .status(500)
        .json({ error: "Errore nel recupero delle organizzazioni partner" });
    }
  }

  async function listDonations(req, res) {
    const filters = [];
    const params = [];

    for (const [field, column] of [
      ["donor_id", "sd.donor_id"],
      ["charity_id", "sd.charity_id"],
    ]) {
      const value = req.query?.[field];
      if (value === undefined || String(value).trim() === "") continue;
      const id = Number(value);
      if (!isPositiveInteger(id)) {
        return res.status(400).json({ error: `Parametro ${field} non valido` });
      }
      filters.push(`${column} = ?`);
      params.push(id);
    }

    try {
      const whereClause = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
      const [rows] = await db.query(
        `SELECT
           sd.id,
           sd.product_id,
           sd.donor_id,
           sd.charity_id,
           sd.dedication_note,
           sd.status,
           sd.created_at,
           p.title AS product_title,
           p.set_name AS product_set_name,
           p.grading_company,
           p.grade,
           p.cert_number,
           p.image_url,
           p.estimated_value,
           u.username AS donor_username,
           pc.name AS charity_name,
           pc.mission AS charity_mission,
           pc.city AS charity_city,
           pc.contact_email AS charity_contact_email
         FROM slab_donations sd
         JOIN products p ON p.id = sd.product_id
         JOIN users u ON u.id = sd.donor_id
         JOIN partner_charities pc ON pc.id = sd.charity_id
         ${whereClause}
         ORDER BY sd.created_at DESC, sd.id DESC`,
        params,
      );
      return res.json(rows);
    } catch (error) {
      console.error("Errore GET /api/donations:", error);
      return res
        .status(500)
        .json({ error: "Errore nel recupero delle donazioni" });
    }
  }

  async function createDonation(req, res) {
    const body = req.body || {};
    const donorId = Number(body.donor_id);
    const productId = Number(body.product_id);
    const charityId = Number(body.charity_id);
    const rawNote = body.dedication_note;
    const dedicationNote =
      rawNote === undefined || rawNote === null
        ? null
        : typeof rawNote === "string"
          ? rawNote.trim() || null
          : rawNote;

    if (
      !isPositiveInteger(donorId) ||
      !isPositiveInteger(productId) ||
      !isPositiveInteger(charityId) ||
      (dedicationNote !== null && typeof dedicationNote !== "string") ||
      (typeof dedicationNote === "string" && dedicationNote.length > 500)
    ) {
      return res.status(400).json({
        error:
          "Inserisci donor_id, product_id e charity_id validi e una dedica di massimo 500 caratteri",
      });
    }

    let connection;
    let transactionStarted = false;

    try {
      await expirePendingSwaps();
      connection = await db.getConnection();
      await connection.beginTransaction();
      transactionStarted = true;

      const [charities] = await connection.query(
        `SELECT id
         FROM partner_charities
         WHERE id = ? AND is_active = 1
         FOR UPDATE`,
        [charityId],
      );
      if (charities.length === 0) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(404).json({ error: "Organizzazione partner non trovata" });
      }

      const [products] = await connection.query(
        `SELECT id, owner_id, status
         FROM products
         WHERE id = ?
         FOR UPDATE`,
        [productId],
      );
      if (products.length === 0) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(404).json({ error: "Carta non trovata" });
      }

      const product = products[0];
      if (Number(product.owner_id) !== donorId) {
        await connection.rollback();
        transactionStarted = false;
        return res
          .status(403)
          .json({ error: "Non sei il proprietario di questa carta" });
      }
      if (product.status === "donated" || product.status === "completed") {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "Una carta gia donata o completata non puo essere donata di nuovo",
        });
      }

      const [pendingSwaps] = await connection.query(
        `SELECT so.id
         FROM swap_order_products sop
         JOIN swap_orders so ON so.id = sop.swap_order_id
         WHERE sop.product_id = ?
           AND (so.status = 'pending' OR so.status = 'awaiting_payment')
           AND so.created_at > DATE_SUB(NOW(), INTERVAL 3 DAY)
         LIMIT 1`,
        [productId],
      );
      if (pendingSwaps.length > 0) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "La carta e bloccata in una proposta di scambio in corso",
        });
      }
      if (!["available", "in_collection"].includes(product.status)) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: `La carta non puo essere donata nello stato attuale: ${product.status}`,
        });
      }

      const [updateResult] = await connection.query(
        `UPDATE products
         SET status = ?
         WHERE id = ? AND owner_id = ? AND status IN (?, ?)`,
        ["donated", productId, donorId, "available", "in_collection"],
      );
      if (updateResult.affectedRows !== 1) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "La carta e stata aggiornata da un'altra richiesta",
        });
      }

      const [insertResult] = await connection.query(
        `INSERT INTO slab_donations
          (product_id, donor_id, charity_id, dedication_note, status)
         VALUES (?, ?, ?, ?, 'donated')`,
        [productId, donorId, charityId, dedicationNote],
      );

      await connection.commit();
      transactionStarted = false;
      return res.status(201).json({
        id: insertResult.insertId,
        product_id: productId,
        donor_id: donorId,
        charity_id: charityId,
        dedication_note: dedicationNote,
        status: "donated",
      });
    } catch (error) {
      if (connection && transactionStarted) {
        try {
          await connection.rollback();
          transactionStarted = false;
        } catch (rollbackError) {
          console.error("Errore rollback POST /api/donations:", rollbackError);
        }
      }
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          error: "Questa carta risulta gia associata a una donazione",
        });
      }
      console.error("Errore POST /api/donations:", error);
      return res.status(500).json({ error: "Errore nella registrazione della donazione" });
    } finally {
      releaseConnection(connection);
    }
  }

  return { listCharities, listDonations, createDonation };
}

module.exports = { createDonationController };
