const db = require("../db");
const { clean } = require("../utils/clean");
const { releaseConnection } = require("../utils/connection");
const {
  manualProductStatuses,
  isPositiveInteger,
  formatProduct,
  lockProductForMutation,
} = require("../services/productService");

async function updateProductStatus(req, res) {
  const productId = Number(req.params.id);
  const body = req.body || {};
  const ownerId = Number(body.owner_id);
  const status = clean(body.status);

  if (
    !isPositiveInteger(productId) ||
    !isPositiveInteger(body.owner_id)
  ) {
    return res
      .status(400)
      .json({ error: "ID prodotto e owner_id validi sono obbligatori" });
  }

  if (!manualProductStatuses.has(status)) {
    return res.status(400).json({
      error: "Lo stato deve essere 'available' oppure 'in_collection'",
    });
  }

  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const access = await lockProductForMutation(
      connection,
      productId,
      ownerId,
    );
    if (access.error) {
      await connection.rollback();
      transactionStarted = false;
      return res
        .status(access.error.status)
        .json({ error: access.error.message });
    }
    const { product } = access;

    if (["in_negotiation", "completed", "donated"].includes(product.status)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: `La carta con stato '${product.status}' non può essere spostata manualmente`,
      });
    }

    await connection.query(
      "UPDATE products SET status = ? WHERE id = ?",
      [status, productId],
    );
    const [updatedRows] = await connection.query(
      `SELECT p.*, u.username AS owner_username
       FROM products p
       JOIN users u ON u.id = p.owner_id
       WHERE p.id = ?`,
      [productId],
    );
    if (updatedRows.length === 0) {
      throw new Error("Carta non trovata dopo l'aggiornamento dello stato");
    }

    await connection.commit();
    transactionStarted = false;
    return res.json(formatProduct(updatedRows[0]));
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error(
          "Errore rollback PATCH /api/products/:id/status:",
          rollbackError,
        );
      }
    }
    console.error("Errore PATCH /api/products/:id/status:", err);
    return res
      .status(500)
      .json({ error: "Errore durante l'aggiornamento dello stato della carta" });
  } finally {
    releaseConnection(connection);
  }

}

async function relistProduct(req, res) {
  const productId = Number(req.params.id);
  const ownerId = Number(req.body && req.body.owner_id);

  if (!isPositiveInteger(productId) || !isPositiveInteger(req.body && req.body.owner_id)) {
    return res
      .status(400)
      .json({ error: "ID prodotto e owner_id sono obbligatori" });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const access = await lockProductForMutation(
      connection,
      productId,
      ownerId,
    );
    if (access.error) {
      await connection.rollback();
      transactionStarted = false;
      return res
        .status(access.error.status)
        .json({ error: access.error.message });
    }
    const { product } = access;

    if (product.status !== "in_collection") {
      await connection.rollback();
      transactionStarted = false;
      if (["donated", "completed", "in_negotiation"].includes(product.status)) {
        return res.status(409).json({
          error: `Una carta con stato '${product.status}' non può essere rilistata`,
        });
      }
      return res.status(400).json({
        error: `Puoi rilistare solo carte in collezione (stato attuale: ${product.status})`,
      });
    }

    await connection.query("UPDATE products SET status = 'available' WHERE id = ?", [
      productId,
    ]);
    await connection.commit();
    transactionStarted = false;
    return res.json({
      id: productId,
      status: "available",
      message: "Carta rimessa in vetrina con successo",
    });
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback PATCH /api/products/:id/relist:", rollbackError);
      }
    }
    console.error("Errore PATCH /api/products/:id/relist:", err);
    res
      .status(500)
      .json({ error: "Errore durante la rilistatura della carta" });
  } finally {
    releaseConnection(connection);
  }

}

module.exports = { updateProductStatus, relistProduct };
