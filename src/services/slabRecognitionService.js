const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const numericCertificatePattern = /\b\d{6,12}\b/g;
const manualCertificatePattern = /^(?=.*\d)[A-Z0-9-]{4,50}$/;

function normalizeCertificateNumber(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const certificate = String(value).trim().replace(/\s+/g, "").toUpperCase();
  return manualCertificatePattern.test(certificate) ? certificate : null;
}

function extractCertificateFromText(text) {
  if (typeof text !== "string" || text.trim() === "") {
    return { certNumber: null, confidence: 0, candidates: [] };
  }

  const labeledCandidates = [
    ...text.matchAll(
      /\b(?:cert(?:ificate|ification)?|serial)\s*(?:no\.?|number|#)?\s*[:#-]?\s*([A-Z0-9-]{4,50})/gi,
    ),
  ].map((match) => normalizeCertificateNumber(match[1]));
  const uniqueLabeledCandidates = [...new Set(labeledCandidates.filter(Boolean))];

  if (uniqueLabeledCandidates.length === 1) {
    return {
      certNumber: uniqueLabeledCandidates[0],
      confidence: 0.98,
      candidates: uniqueLabeledCandidates,
    };
  }

  if (uniqueLabeledCandidates.length > 1) {
    return {
      certNumber: null,
      confidence: 0.35,
      candidates: uniqueLabeledCandidates,
    };
  }

  const numericCandidates = [
    ...new Set(text.match(numericCertificatePattern) || []),
  ];
  if (numericCandidates.length === 1) {
    return {
      certNumber: numericCandidates[0],
      confidence: 0.7,
      candidates: numericCandidates,
    };
  }

  return {
    certNumber: null,
    confidence: numericCandidates.length > 1 ? 0.35 : 0,
    candidates: numericCandidates,
  };
}

function createTesseractOcrProvider({
  executable = "tesseract",
  language = "eng",
  timeoutMs = 15000,
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs deve essere un intero positivo");
  }

  return {
    async recognize(imagePath) {
      const { stdout } = await execFileAsync(
        executable,
        [imagePath, "stdout", "-l", language],
        {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        },
      );
      return stdout;
    },
  };
}

function createSlabRecognitionService({ ocrProvider = null } = {}) {
  return {
    async recognize({ imagePath, text, manualCertNumber } = {}) {
      if (manualCertNumber !== undefined && String(manualCertNumber).trim()) {
        const certNumber = normalizeCertificateNumber(manualCertNumber);
        if (!certNumber) {
          return {
            certNumber: null,
            confidence: 0,
            candidates: [],
            source: "manual",
            requiresConfirmation: true,
            message: "Inserisci un codice certificato valido.",
          };
        }
        return {
          certNumber,
          confidence: 1,
          candidates: [certNumber],
          source: "manual",
          requiresConfirmation: true,
          message: "Conferma il codice prima di completare la scheda.",
        };
      }

      let sourceText = text;
      let source = "text";
      if ((!sourceText || !sourceText.trim()) && imagePath && ocrProvider) {
        sourceText = await ocrProvider.recognize(imagePath);
        source = "image";
      }

      if ((!sourceText || !sourceText.trim()) && imagePath && !ocrProvider) {
        return {
          certNumber: null,
          confidence: 0,
          candidates: [],
          source: "manual_required",
          requiresConfirmation: true,
          message:
            "OCR locale non configurato: inserisci o correggi manualmente il codice.",
        };
      }

      const extracted = extractCertificateFromText(sourceText);
      return {
        ...extracted,
        source,
        requiresConfirmation: true,
        message: extracted.certNumber
          ? "Codice proposto: verifica e conferma prima di proseguire."
          : "Codice non riconosciuto con certezza: inseriscilo manualmente.",
      };
    },

    confirmCertificate({ recognizedCertNumber, confirmedCertNumber } = {}) {
      const selectedValue =
        confirmedCertNumber !== undefined &&
        String(confirmedCertNumber).trim() !== ""
          ? confirmedCertNumber
          : recognizedCertNumber;
      const certNumber = normalizeCertificateNumber(selectedValue);

      if (!certNumber) {
        const error = new Error("Inserisci un codice certificato valido");
        error.code = "INVALID_CERT_NUMBER";
        throw error;
      }

      return {
        certNumber,
        source:
          confirmedCertNumber !== undefined &&
          String(confirmedCertNumber).trim() !== ""
            ? "manual"
            : "recognized",
      };
    },
  };
}

module.exports = {
  createSlabRecognitionService,
  createTesseractOcrProvider,
  extractCertificateFromText,
  normalizeCertificateNumber,
};
