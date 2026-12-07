require("dotenv").config();
const express = require("express");
const db = require("./db");

const app = express();
const PORT = process.env.PORT || 3000;

// Permette a Express di leggere il JSON inviato nelle richieste POST / PUT / PATCH
app.use(express.json());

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

app.listen(PORT, () => {
  console.log(`Server avviato su http://localhost:${PORT}`);
});
