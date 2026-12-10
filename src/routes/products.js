const express = require("express");
const { expirePendingSwaps } = require("../controllers/swapController");
const productController = require("../controllers/productController");
const productStatusController = require("../controllers/productStatusController");

const router = express.Router();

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

router.get("/", productController.listProducts);
router.post("/", productController.createProduct);
router.get("/sold", productController.listSoldProducts);
router.get("/:id", productController.getProductById);
router.put("/:id", (req, res) => productController.updateProduct(req, res, true));
router.patch("/:id", (req, res) => productController.updateProduct(req, res, false));
router.delete("/:id", productController.deleteProduct);
router.patch("/:id/status", productStatusController.updateProductStatus);
router.patch("/:id/relist", productStatusController.relistProduct);

module.exports = router;
