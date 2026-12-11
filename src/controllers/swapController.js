// src/controllers/swapController.js
const db = require("../db");
const { clean } = require("../utils/clean");

function isValidPositiveInt(value) {
  if (typeof value !== "number" && typeof value !== "string") return false;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return false;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0;
}

function isValidDateString(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return false;
  }
  const [year, month, day] = value.trim().split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

async function getSwapProducts(orderIds) {
  const placeholders = orderIds.map(() => "?").join(", ");
  const [items] = await db.query(
    `
    SELECT
      sop.swap_order_id,
      sop.side,
      p.id AS product_id,
      p.title,
      p.grading_company,
      p.grade,
      p.cert_number,
      p.estimated_value,
      p.owner_id
    FROM swap_order_products sop
    JOIN products p ON p.id = sop.product_id
    WHERE sop.swap_order_id IN (${placeholders})
    `,
    orderIds,
  );
  return items;
}

async function lockSwapParticipants(connection, proposerId, receiverId) {
  const userIds = [...new Set([proposerId, receiverId])].sort((a, b) => a - b);
  const placeholders = userIds.map(() => "?").join(", ");
  const [users] = await connection.query(
    `SELECT id, wallet_balance
     FROM users
     WHERE id IN (${placeholders})
     ORDER BY id
     FOR UPDATE`,
    userIds,
  );

  if (users.length !== userIds.length) {
    throw new Error("Utenti dello scambio non trovati durante il blocco wallet");
  }

  return users;
}

async function applySwapCashAdjustment(connection, order, users) {
  const adjustmentCents = Math.round(Number(order.cash_adjustment || 0) * 100);
  if (!Number.isSafeInteger(adjustmentCents)) {
    throw new Error("Conguaglio dello scambio non valido");
  }
  if (adjustmentCents === 0) return true;

  const amountCents = Math.abs(adjustmentCents);
  const payerId =
    adjustmentCents > 0 ? order.proposer_id : order.receiver_id;
  const recipientId =
    adjustmentCents > 0 ? order.receiver_id : order.proposer_id;
  const payer = users.find((user) => user.id === payerId);
  if (!payer) {
    throw new Error("Pagante dello scambio non trovato durante il blocco wallet");
  }

  const payerBalanceCents = Math.round(Number(payer.wallet_balance) * 100);
  if (!Number.isSafeInteger(payerBalanceCents) || payerBalanceCents < amountCents) {
    return false;
  }

  const amount = amountCents / 100;
  const [debit] = await connection.query(
    `UPDATE users
     SET wallet_balance = wallet_balance - ?
     WHERE id = ? AND wallet_balance >= ?`,
    [amount, payerId, amount],
  );
  if (debit.affectedRows !== 1) return false;

  const [credit] = await connection.query(
    "UPDATE users SET wallet_balance = wallet_balance + ? WHERE id = ?",
    [amount, recipientId],
  );
  if (credit.affectedRows !== 1) {
    throw new Error("Ricevente dello scambio non trovato durante il credito wallet");
  }

  await connection.query(
    `INSERT INTO wallet_transactions
      (user_id, swap_order_id, amount, direction)
     VALUES (?, ?, ?, 'debit'), (?, ?, ?, 'credit')`,
    [payerId, order.id, amount, recipientId, order.id, amount],
  );

  return true;
}

async function restoreProductsIfUnused(conn, productIds) {
  for (const productId of productIds) {
    const [pendingOthers] = await conn.query(
      `
      SELECT COUNT(*) AS total
      FROM swap_order_products sop
      JOIN swap_orders so ON so.id = sop.swap_order_id
      WHERE sop.product_id = ?
        AND (so.status = 'pending' OR so.status = 'awaiting_payment')
        AND so.created_at > DATE_SUB(NOW(), INTERVAL 3 DAY)
      `,
      [productId],
    );

    if (Number(pendingOthers[0]?.total || 0) === 0) {
      await conn.query(
        `UPDATE products
         SET status = 'available'
         WHERE id = ? AND status = 'in_negotiation'`,
        [productId],
      );
    }
  }
}

async function expirePendingSwaps() {
  const connection = await db.getConnection();
  let transactionStarted = false;

  try {
    await connection.beginTransaction();
    transactionStarted = true;

    const [expiredOrders] = await connection.query(
      `SELECT id
       FROM swap_orders
      WHERE (status = 'pending' OR status = 'awaiting_payment')
         AND created_at <= DATE_SUB(NOW(), INTERVAL 3 DAY)
       ORDER BY created_at, id
       FOR UPDATE`,
    );
    const expiredIds = expiredOrders.map((order) => order.id);

    if (expiredIds.length === 0) {
      await connection.commit();
      transactionStarted = false;
      return [];
    }

    const orderPlaceholders = expiredIds.map(() => "?").join(", ");
    await connection.query(
      `UPDATE swap_orders
       SET status = 'expired'
      WHERE (status = 'pending' OR status = 'awaiting_payment')
         AND id IN (${orderPlaceholders})`,
      expiredIds,
    );

    const [linkedProducts] = await connection.query(
      `SELECT DISTINCT product_id
       FROM swap_order_products
       WHERE swap_order_id IN (${orderPlaceholders})
       ORDER BY product_id`,
      expiredIds,
    );
    const productIds = linkedProducts.map((row) => row.product_id);

    if (productIds.length > 0) {
      const productPlaceholders = productIds.map(() => "?").join(", ");
      const [products] = await connection.query(
        `SELECT id, status
         FROM products
         WHERE id IN (${productPlaceholders})
         ORDER BY id
         FOR UPDATE`,
        productIds,
      );

      for (const product of products) {
        if (product.status !== "in_negotiation") continue;

        const [activeOrders] = await connection.query(
          `SELECT COUNT(*) AS total
           FROM swap_order_products sop
           JOIN swap_orders so ON so.id = sop.swap_order_id
           WHERE sop.product_id = ?
             AND (so.status = 'pending' OR so.status = 'awaiting_payment')
             AND so.created_at > DATE_SUB(NOW(), INTERVAL 3 DAY)`,
          [product.id],
        );

        if (Number(activeOrders[0]?.total || 0) === 0) {
          await connection.query(
            `UPDATE products
             SET status = 'available'
             WHERE id = ? AND status = 'in_negotiation'`,
            [product.id],
          );
        }
      }
    }

    await connection.commit();
    transactionStarted = false;
    return expiredIds;
  } catch (err) {
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Errore rollback expirePendingSwaps:", rollbackError);
      }
    }
    throw err;
  } finally {
    connection.release();
  }
}

// GET /api/swaps con filtri opzionali: product_id, date, from, to
async function getSwaps(req, res) {
  try {
    const query = req.query || {};
    const conditions = [];
    const params = [];
    const hasDate = query.date !== undefined && String(query.date).trim() !== "";
    const hasFrom = query.from !== undefined && String(query.from).trim() !== "";
    const hasTo = query.to !== undefined && String(query.to).trim() !== "";

    if (hasDate && (hasFrom || hasTo)) {
      return res.status(400).json({
        error: "Usa date oppure l'intervallo from/to, non entrambi",
      });
    }

    if (hasFrom && hasTo && String(query.from).trim() > String(query.to).trim()) {
      return res.status(400).json({ error: "L'intervallo date non è valido: from supera to" });
    }

    if (
      query.product_id !== undefined &&
      String(query.product_id).trim() !== ""
    ) {
      if (!isValidPositiveInt(query.product_id)) {
        return res
          .status(400)
          .json({ error: "Parametro product_id non valido" });
      }
      conditions.push(`
        EXISTS (
          SELECT 1
          FROM swap_order_products sop_filter
          WHERE sop_filter.swap_order_id = so.id
            AND sop_filter.product_id = ?
        )
      `);
      params.push(Number(query.product_id));
    }

    if (hasDate) {
      const dateStr = String(query.date).trim();
      if (!isValidDateString(dateStr)) {
        return res
          .status(400)
          .json({ error: "Parametro date non valido (usa YYYY-MM-DD)" });
      }
      conditions.push(
        "so.created_at >= ? AND so.created_at < DATE_ADD(?, INTERVAL 1 DAY)",
      );
      params.push(`${dateStr} 00:00:00`, `${dateStr} 00:00:00`);
    } else {
      if (hasFrom) {
        const fromStr = String(query.from).trim();
        if (!isValidDateString(fromStr)) {
          return res
            .status(400)
            .json({ error: "Parametro from non valido (usa YYYY-MM-DD)" });
        }
        conditions.push("so.created_at >= ?");
        params.push(`${fromStr} 00:00:00`);
      }

      if (hasTo) {
        const toStr = String(query.to).trim();
        if (!isValidDateString(toStr)) {
          return res
            .status(400)
            .json({ error: "Parametro to non valido (usa YYYY-MM-DD)" });
        }
        conditions.push("so.created_at < DATE_ADD(?, INTERVAL 1 DAY)");
        params.push(`${toStr} 00:00:00`);
      }
    }
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const [orders] = await db.query(
      `
      SELECT
        so.id,
        so.proposer_id,
        so.receiver_id,
        u.username AS proposer_username,
        so.cash_adjustment,
        so.message,
        so.status,
        so.created_at
      FROM swap_orders so
      JOIN users u ON u.id = so.proposer_id
      ${whereClause}
      ORDER BY so.created_at DESC
      `,
      params,
    );

    if (orders.length === 0) {
      return res.json([]);
    }

    const orderIds = orders.map((o) => o.id);
    const items = await getSwapProducts(orderIds);

    const grouped = orders.map((order) => ({
      ...order,
      offered_products: items.filter(
        (item) => item.swap_order_id === order.id && item.side === "offered",
      ),
      requested_products: items.filter(
        (item) => item.swap_order_id === order.id && item.side === "requested",
      ),
    }));

    return res.json(grouped);
  } catch (err) {
    console.error("Errore GET /api/swaps:", err);
    return res.status(500).json({ error: "Errore nel recupero degli scambi" });
  }
}

// DELETE /api/swaps/:id
async function deleteSwap(req, res) {
  if (!isValidPositiveInt(req.params.id)) {
    return res.status(400).json({ error: "ID scambio non valido" });
  }

  const requesterId =
    req.user?.id ??
    req.body?.user_id ??
    req.body?.proposer_id ??
    req.query?.user_id ??
    req.query?.proposer_id;
  if (!isValidPositiveInt(requesterId)) {
    return res.status(400).json({
      error: "user_id o proposer_id valido è obbligatorio per cancellare lo scambio",
    });
  }

  const swapId = Number(req.params.id);
  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const [orders] = await connection.query(
      `SELECT id, proposer_id, status
       FROM swap_orders
       WHERE id = ?
       FOR UPDATE`,
      [swapId],
    );

    if (orders.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Proposta di scambio non trovata" });
    }

    if (Number(orders[0].proposer_id) !== Number(requesterId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(403).json({
        error: "Solo il proponente può ritirare la propria offerta",
      });
    }

    if (!["pending", "awaiting_payment"].includes(orders[0].status)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        error: `Impossibile eliminare uno scambio già gestito (stato attuale: ${orders[0].status})`,
      });
    }

    const [linkedProducts] = await connection.query(
      "SELECT DISTINCT product_id FROM swap_order_products WHERE swap_order_id = ?",
      [swapId],
    );
    const productIds = linkedProducts.map((row) => row.product_id);

    let negotiatingProductIds = [];
    if (productIds.length > 0) {
      const placeholders = productIds.map(() => "?").join(", ");
      const [negotiatingProducts] = await connection.query(
        `SELECT id
         FROM products
         WHERE id IN (${placeholders})
           AND status = 'in_negotiation'
         ORDER BY id
         FOR UPDATE`,
        productIds,
      );
      negotiatingProductIds = negotiatingProducts.map((row) => row.id);
    }

    await connection.query(
      "DELETE FROM swap_order_products WHERE swap_order_id = ?",
      [swapId],
    );
    await connection.query("DELETE FROM swap_orders WHERE id = ?", [swapId]);

    await restoreProductsIfUnused(connection, negotiatingProductIds);

    await connection.commit();
    transactionStarted = false;
    return res.status(200).json({
      id: swapId,
      message: "Proposta di scambio eliminata con successo",
    });
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback DELETE /api/swaps/:id:", rollbackError);
      }
    }
    console.error("Errore DELETE /api/swaps/:id:", err);
    return res
      .status(500)
      .json({ error: "Errore durante l'eliminazione dello scambio" });
  } finally {
    if (connection) connection.release();
  }
}

module.exports = {
  getSwaps,
  getSwapById,
  deleteSwap,
  expirePendingSwaps,
  restoreProductsIfUnused,
  lockSwapParticipants,
  applySwapCashAdjustment,
};
// GET /api/swaps/:id - Dettaglio singolo ordine di scambio
async function getSwapById(req, res) {
  if (!isValidPositiveInt(req.params.id)) {
    return res.status(400).json({ error: "ID scambio non valido" });
  }

  const swapId = Number(req.params.id);

  try {
    const [orders] = await db.query(
      `
      SELECT
        so.id,
        so.proposer_id,
        so.receiver_id,
        u.username AS proposer_username,
        so.cash_adjustment,
        so.message,
        so.status,
        so.created_at
      FROM swap_orders so
      JOIN users u ON u.id = so.proposer_id
      WHERE so.id = ?
      `,
      [swapId],
    );

    if (orders.length === 0) {
      return res.status(404).json({ error: "Proposta di scambio non trovata" });
    }

    const items = await getSwapProducts([swapId]);

    const order = orders[0];
    return res.status(200).json({
      ...order,
      offered_products: items.filter((item) => item.side === "offered"),
      requested_products: items.filter((item) => item.side === "requested"),
    });
  } catch (err) {
    console.error("Errore GET /api/swaps/:id:", err);
    return res
      .status(500)
      .json({ error: "Errore nel recupero del dettaglio dello scambio" });
  }
}
