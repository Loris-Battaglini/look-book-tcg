const fs = require("node:fs/promises");
const path = require("node:path");
const { releaseConnection } = require("../utils/connection");

const intakeStatuses = new Set([
  "to_photograph",
  "awaiting_confirmation",
  "ready",
  "published",
]);
const intakeColumns = `
  id,
  owner_id,
  title,
  set_name,
  grading_company,
  grade,
  cert_number,
  recognized_cert_number,
  photo_url,
  status,
  created_at,
  updated_at
`;

function isPositiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0;
}

function createSlabController({
  db,
  recognitionService,
  priceEstimationService,
  uploadDirectory = path.join(__dirname, "..", "..", "uploads", "slabs"),
  removeUpload = (filePath) => fs.unlink(filePath),
} = {}) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("È necessario un adapter database con query()");
  }
  if (
    !recognitionService ||
    typeof recognitionService.recognize !== "function" ||
    typeof recognitionService.confirmCertificate !== "function"
  ) {
    throw new TypeError("È necessario un servizio di riconoscimento slab");
  }
  if (
    !priceEstimationService ||
    typeof priceEstimationService.estimatePrice !== "function"
  ) {
    throw new TypeError("È necessario un servizio di stima prezzi");
  }

  async function getOwnedIntake(intakeId, ownerId) {
    const [rows] = await db.query(
      `SELECT ${intakeColumns}
       FROM slab_intakes
       WHERE id = ? AND owner_id = ?`,
      [intakeId, ownerId],
    );
    return rows[0] || null;
  }

  async function cleanUploadedFile(filePath) {
    if (!filePath) return;
    try {
      await removeUpload(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Errore nella rimozione della foto slab:", error);
      }
    }
  }

  function getManagedPhotoPath(photoUrl) {
    const prefix = "/uploads/slabs/";
    if (typeof photoUrl !== "string" || !photoUrl.startsWith(prefix)) {
      return null;
    }
    return path.join(uploadDirectory, path.basename(photoUrl));
  }

  async function list(req, res) {
    const ownerId = Number(req.query?.owner_id);
    if (!isPositiveInteger(ownerId)) {
      return res.status(400).json({ error: "owner_id valido è obbligatorio" });
    }

    const status = req.query?.status;
    if (status && !intakeStatuses.has(status)) {
      return res.status(400).json({ error: "Stato intake slab non valido" });
    }

    try {
      const conditions = ["owner_id = ?"];
      const params = [ownerId];
      if (status) {
        conditions.push("status = ?");
        params.push(status);
      }

      const [rows] = await db.query(
        `SELECT ${intakeColumns}
         FROM slab_intakes
         WHERE ${conditions.join(" AND ")}
         ORDER BY created_at DESC, id DESC`,
        params,
      );
      return res.json(rows);
    } catch (error) {
      console.error("Errore GET /api/slabs:", error);
      return res.status(500).json({ error: "Errore nel recupero delle slab" });
    }
  }

  async function create(req, res) {
    const body = req.body || {};
    const ownerId = Number(body.owner_id);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const setName =
      typeof body.set_name === "string" && body.set_name.trim()
        ? body.set_name.trim()
        : null;
    const gradingCompany =
      typeof body.grading_company === "string"
        ? body.grading_company.trim().toUpperCase()
        : "";
    const grade = Number(body.grade);

    if (
      !isPositiveInteger(ownerId) ||
      !title ||
      title.length > 150 ||
      (setName && setName.length > 100) ||
      !gradingCompany ||
      gradingCompany.length > 20 ||
      !Number.isFinite(grade) ||
      grade <= 0 ||
      grade > 10
    ) {
      return res.status(400).json({
        error: "Inserisci proprietario, titolo, grading e voto validi",
      });
    }

    try {
      const [owners] = await db.query("SELECT id FROM users WHERE id = ?", [
        ownerId,
      ]);
      if (owners.length === 0) {
        return res.status(404).json({ error: "Proprietario non trovato" });
      }

      const [result] = await db.query(
        `INSERT INTO slab_intakes
          (owner_id, title, set_name, grading_company, grade, status)
         VALUES (?, ?, ?, ?, ?, 'to_photograph')`,
        [ownerId, title, setName, gradingCompany, grade],
      );

      return res.status(201).json({
        id: result.insertId,
        owner_id: ownerId,
        title,
        set_name: setName,
        grading_company: gradingCompany,
        grade,
        cert_number: null,
        recognized_cert_number: null,
        photo_url: null,
        status: "to_photograph",
      });
    } catch (error) {
      console.error("Errore POST /api/slabs:", error);
      return res.status(500).json({ error: "Errore nella creazione della slab" });
    }
  }

  async function uploadPhoto(req, res) {
    const intakeId = Number(req.params.id);
    const ownerId = Number(req.body?.owner_id);
    if (!isPositiveInteger(intakeId) || !isPositiveInteger(ownerId)) {
      await cleanUploadedFile(req.file?.path);
      return res.status(400).json({
        error: "ID slab e owner_id validi sono obbligatori",
      });
    }
    if (!req.file) {
      return res.status(400).json({ error: "Carica una foto della slab" });
    }

    let photoSaved = false;
    try {
      const intake = await getOwnedIntake(intakeId, ownerId);
      if (!intake) {
        return res.status(404).json({ error: "Bozza slab non trovata" });
      }
      if (intake.status === "published") {
        return res.status(409).json({
          error: "Una slab pubblicata non può più essere modificata",
        });
      }

      let recognition;
      let recognitionWarning = null;
      try {
        recognition = await recognitionService.recognize({
          imagePath: req.file.path,
          text: req.body?.ocr_text,
        });
      } catch (error) {
        console.error("Errore nel riconoscimento OCR della slab:", error);
        recognitionWarning =
          "OCR non disponibile: inserisci o correggi manualmente il codice.";
        recognition = {
          certNumber: null,
          confidence: 0,
          candidates: [],
          source: "provider_error",
          requiresConfirmation: true,
        };
      }

      const fileName = path.basename(req.file.filename || req.file.path);
      const photoUrl = `/uploads/slabs/${fileName}`;
      const [result] = await db.query(
        `UPDATE slab_intakes
         SET photo_url = ?, recognized_cert_number = ?, cert_number = NULL,
             cert_confirmed_at = NULL, status = 'awaiting_confirmation'
         WHERE id = ? AND owner_id = ?`,
        [photoUrl, recognition.certNumber, intakeId, ownerId],
      );
      if (result.affectedRows !== 1) {
        return res.status(404).json({ error: "Bozza slab non trovata" });
      }

      photoSaved = true;
      const previousPhotoPath = getManagedPhotoPath(intake.photo_url);
      if (previousPhotoPath) await cleanUploadedFile(previousPhotoPath);

      return res.json({
        id: intakeId,
        photo_url: photoUrl,
        recognized_cert_number: recognition.certNumber,
        confidence: recognition.confidence,
        candidates: recognition.candidates,
        recognition_source: recognition.source,
        requires_confirmation: true,
        recognition_warning: recognitionWarning || recognition.message || null,
        status: "awaiting_confirmation",
      });
    } catch (error) {
      console.error("Errore POST /api/slabs/:id/photo:", error);
      return res.status(500).json({ error: "Errore nel caricamento della foto" });
    } finally {
      if (!photoSaved) await cleanUploadedFile(req.file.path);
    }
  }

  async function confirmCertificate(req, res) {
    const intakeId = Number(req.params.id);
    const ownerId = Number(req.body?.owner_id);
    if (!isPositiveInteger(intakeId) || !isPositiveInteger(ownerId)) {
      return res.status(400).json({
        error: "ID slab e owner_id validi sono obbligatori",
      });
    }

    try {
      const intake = await getOwnedIntake(intakeId, ownerId);
      if (!intake) {
        return res.status(404).json({ error: "Bozza slab non trovata" });
      }
      if (intake.status !== "awaiting_confirmation") {
        return res.status(409).json({
          error: "Carica prima una foto e poi conferma il codice certificato",
        });
      }

      let confirmation;
      try {
        confirmation = recognitionService.confirmCertificate({
          recognizedCertNumber: intake.recognized_cert_number,
          confirmedCertNumber: req.body.cert_number,
        });
      } catch (error) {
        if (error.code === "INVALID_CERT_NUMBER") {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }

      const [existingProducts] = await db.query(
        `SELECT id
         FROM products
         WHERE grading_company = ? AND cert_number = ?
         LIMIT 1`,
        [intake.grading_company, confirmation.certNumber],
      );
      if (existingProducts.length > 0) {
        return res.status(409).json({
          error: "Questo certificato è già associato a una carta registrata",
        });
      }

      const [existingIntakes] = await db.query(
        `SELECT id
         FROM slab_intakes
         WHERE grading_company = ? AND cert_number = ? AND id <> ?
         LIMIT 1`,
        [intake.grading_company, confirmation.certNumber, intakeId],
      );
      if (existingIntakes.length > 0) {
        return res.status(409).json({
          error: "Questo certificato è già associato a un'altra bozza slab",
        });
      }

      const [result] = await db.query(
        `UPDATE slab_intakes
         SET cert_number = ?, status = 'ready',
             cert_confirmed_at = CURRENT_TIMESTAMP
         WHERE id = ? AND owner_id = ? AND status = 'awaiting_confirmation'`,
        [confirmation.certNumber, intakeId, ownerId],
      );
      if (result.affectedRows !== 1) {
        return res.status(409).json({
          error: "La bozza è stata aggiornata da un'altra richiesta",
        });
      }

      return res.json({
        id: intakeId,
        cert_number: confirmation.certNumber,
        cert_source: confirmation.source,
        status: "ready",
      });
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          error: "Questo certificato è già associato a un'altra bozza slab",
        });
      }
      console.error("Errore PATCH /api/slabs/:id/confirm:", error);
      return res
        .status(500)
        .json({ error: "Errore nella conferma del certificato" });
    }
  }

  async function estimate(req, res) {
    const intakeId = Number(req.params.id);
    const ownerId = Number(req.query?.owner_id);
    if (!isPositiveInteger(intakeId) || !isPositiveInteger(ownerId)) {
      return res.status(400).json({
        error: "ID slab e owner_id validi sono obbligatori",
      });
    }

    try {
      const intake = await getOwnedIntake(intakeId, ownerId);
      if (!intake) {
        return res.status(404).json({ error: "Bozza slab non trovata" });
      }
      if (intake.status !== "ready") {
        return res.status(409).json({
          error: "Conferma prima il codice certificato per stimare il prezzo",
        });
      }

      const estimate = await priceEstimationService.estimatePrice(intake);
      return res.json({ id: intakeId, ...estimate });
    } catch (error) {
      console.error("Errore GET /api/slabs/:id/estimate:", error);
      return res
        .status(500)
        .json({ error: "Errore nella stima del prezzo slab" });
    }
  }

  async function publish(req, res) {
    const intakeId = Number(req.params.id);
    const ownerId = Number(req.body?.owner_id);
    const productStatus = req.body?.status;
    const submittedPrice = req.body?.estimated_value;
    const hasSubmittedPrice =
      submittedPrice !== undefined &&
      submittedPrice !== null &&
      String(submittedPrice).trim() !== "";
    const selectedPrice = hasSubmittedPrice ? Number(submittedPrice) : null;

    if (
      !isPositiveInteger(intakeId) ||
      !isPositiveInteger(ownerId) ||
      !["available", "in_collection"].includes(productStatus) ||
      (hasSubmittedPrice &&
        (!Number.isFinite(selectedPrice) ||
          selectedPrice <= 0 ||
          selectedPrice > 99999999.99))
    ) {
      return res.status(400).json({
        error:
          "Inserisci proprietario, destinazione e prezzo validi (il prezzo è facoltativo)",
      });
    }

    let connection;
    let transactionStarted = false;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      transactionStarted = true;

      const [rows] = await connection.query(
        `SELECT ${intakeColumns}
         FROM slab_intakes
         WHERE id = ? AND owner_id = ?
         FOR UPDATE`,
        [intakeId, ownerId],
      );
      const intake = rows[0];
      if (!intake) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(404).json({ error: "Bozza slab non trovata" });
      }
      if (intake.status !== "ready") {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "Solo una slab pronta può essere pubblicata",
          status: intake.status,
        });
      }
      if (!intake.cert_number || !intake.photo_url) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "La slab deve avere foto e certificato confermato",
        });
      }

      let estimatedValue = selectedPrice;
      if (estimatedValue === null) {
        const estimateResult = await priceEstimationService.estimatePrice(
          intake,
          connection.query.bind(connection),
        );
        estimatedValue = estimateResult.averagePrice;
      }
      if (!Number.isFinite(estimatedValue) || estimatedValue <= 0) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error:
            "Stima non disponibile: inserisci un prezzo scelto prima di pubblicare",
        });
      }

      const [result] = await connection.query(
        `INSERT INTO products
          (owner_id, title, set_name, grading_company, grade, cert_number,
           estimated_value, image_url, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ownerId,
          intake.title,
          intake.set_name,
          intake.grading_company,
          intake.grade,
          intake.cert_number,
          estimatedValue,
          intake.photo_url,
          productStatus,
        ],
      );

      const [updateResult] = await connection.query(
        `UPDATE slab_intakes
         SET status = 'published'
         WHERE id = ? AND owner_id = ? AND status = 'ready'`,
        [intakeId, ownerId],
      );
      if (updateResult.affectedRows !== 1) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: "La bozza è stata aggiornata da un'altra richiesta",
        });
      }

      await connection.commit();
      transactionStarted = false;
      return res.status(201).json({
        id: result.insertId,
        slab_intake_id: intakeId,
        owner_id: ownerId,
        title: intake.title,
        grading_company: intake.grading_company,
        grade: intake.grade,
        cert_number: intake.cert_number,
        image_url: intake.photo_url,
        estimated_value: estimatedValue,
        status: productStatus,
      });
    } catch (error) {
      if (transactionStarted) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error("Errore rollback pubblicazione slab:", rollbackError);
        }
      }
      if (error.code === "ER_DUP_ENTRY") {
        return res.status(409).json({
          error: "Questo certificato è già associato a una carta registrata",
        });
      }
      console.error("Errore POST /api/slabs/:id/publish:", error);
      return res.status(500).json({ error: "Errore nella pubblicazione della slab" });
    } finally {
      releaseConnection(connection);
    }
  }

  return { list, create, uploadPhoto, confirmCertificate, estimate, publish };
}

module.exports = { createSlabController };
