const express = require("express");
const {
  getSwaps,
  getSwapById,
  deleteSwap,
  expirePendingSwaps,
} = require("../controllers/swapController");
const {
  createSwap,
  paySwap,
  respondToSwap,
} = require("../controllers/swapMutationController");

const router = express.Router();

router.use(async (req, res, next) => {
  const isPaymentRequest = req.method === "POST" && req.path.endsWith("/pay");
  if (!["GET", "PATCH", "DELETE"].includes(req.method) && !isPaymentRequest) {
    return next();
  }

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

router.get("/", getSwaps);
router.get("/:id", getSwapById);
router.delete("/:id", deleteSwap);
router.post("/", createSwap);
router.post("/:id/pay", paySwap);
router.patch("/:id", respondToSwap);

module.exports = router;
