const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const multer = require("multer");

const db = require("../db");
const { createSlabController } = require("../controllers/slabController");
const {
  createSlabRecognitionService,
  createTesseractOcrProvider,
} = require("../services/slabRecognitionService");
const { createPriceEstimationService } = require("../services/priceEstimationService");

const router = express.Router();
const uploadDirectory = path.join(__dirname, "..", "..", "uploads", "slabs");
const allowedImageTypes = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

fs.mkdirSync(uploadDirectory, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDirectory,
    filename(req, file, callback) {
      callback(null, `${crypto.randomUUID()}${allowedImageTypes[file.mimetype]}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, callback) {
    if (!Object.prototype.hasOwnProperty.call(allowedImageTypes, file.mimetype)) {
      return callback(new Error("Formato foto non supportato"));
    }
    return callback(null, true);
  },
});

const ocrExecutable = process.env.SLAB_OCR_EXECUTABLE;
const recognitionService = createSlabRecognitionService({
  ocrProvider: ocrExecutable
    ? createTesseractOcrProvider({
        executable: ocrExecutable,
        language: process.env.SLAB_OCR_LANGUAGE || "eng",
      })
    : null,
});
const controller = createSlabController({
  db,
  recognitionService,
  priceEstimationService: createPriceEstimationService({ db }),
  uploadDirectory,
});

function uploadPhoto(req, res, next) {
  upload.single("photo")(req, res, (error) => {
    if (!error) return next();
    const statusCode =
      error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
        ? 413
        : 400;
    return res.status(statusCode).json({
      error:
        statusCode === 413
          ? "La foto non può superare 5 MB"
          : error.message,
    });
  });
}

router.get("/", controller.list);
router.post("/", controller.create);
router.post("/:id/photo", uploadPhoto, controller.uploadPhoto);
router.patch("/:id/confirm", controller.confirmCertificate);
router.get("/:id/estimate", controller.estimate);
router.post("/:id/publish", controller.publish);

module.exports = router;
