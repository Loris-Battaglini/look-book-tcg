require("dotenv").config();
const express = require("express");
const path = require("node:path");
const db = require("./db");

const app = express();
const PORT = process.env.PORT || 3000;

// Permette a Express di leggere il JSON inviato nelle richieste POST / PUT / PATCH
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));
app.use(
  "/uploads/slabs",
  express.static(path.join(__dirname, "..", "uploads", "slabs")),
);

// Rotta di test: controlla che il server e il database rispondano
app.get("/api/health", async (req, res) => {
  try {
    await db.query("SELECT 1");
    res.json({
      status: "ok",
      message: "LookBook PSA API e MySQL sono connessi!",
    });
  } catch (err) {
    console.error("Errore connessione DB:", err);
    res
      .status(500)
      .json({ status: "error", message: "Errore di connessione al database" });
  }
});

const usersRouter = require("./routes/users");
app.use("/api/users", usersRouter);

const productsRouter = require("./routes/products");
app.use("/api/products", productsRouter);

const slabsRouter = require("./routes/slabs");
app.use("/api/slabs", slabsRouter);

const donationsRouter = require("./routes/donations");
app.use("/api", donationsRouter);

const swapsRouter = require("./routes/swap");
app.use("/api/swaps", swapsRouter);
app.use("/api/swap", swapsRouter);

const overviewRouter = require("./routes/overview");
app.use("/api/overview", overviewRouter);

app.use("/api", (req, res) => {
  res.status(404).json({ error: "Endpoint API non trovato" });
});

app.use((err, req, res, next) => {
  console.error("Errore non gestito:", err);
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;
  const error = status < 500 ? "Richiesta non valida" : "Errore interno del server";
  return res.status(status).json({ error });
});

app.listen(PORT, () => {
  console.log(`Server avviato su http://localhost:${PORT}`);
});
