const express = require("express");
const db = require("../db");
const { createDonationController } = require("../controllers/donationController");
const { expirePendingSwaps } = require("../controllers/swapController");

const router = express.Router();
const controller = createDonationController({ db, expirePendingSwaps });

router.get("/charities", controller.listCharities);
router.get("/donations", controller.listDonations);
router.post("/donations", controller.createDonation);

module.exports = router;
