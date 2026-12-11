const db = require("../db");
const { clean } = require("../utils/clean");
const {
  lockSwapParticipants,
  applySwapCashAdjustment,
  releaseProductIfNoActiveSwaps,
} = require("./swapController");

function isPositiveInteger(value) {
  if (typeof value !== "number" && typeof value !== "string") return false;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return false;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0;
}

function parseProductIds(value, field) {
  if (value === undefined) return { ids: [] };
  if (!Array.isArray(value)) {
    return { error: `${field} deve essere un array di ID positivi` };
  }
  if (value.some((id) => !isPositiveInteger(id))) {
    return { error: `${field} contiene un ID non valido` };
  }
  const ids = value.map(Number);
  if (new Set(ids).size !== ids.length) {
    return { error: `${field} non può contenere ID duplicati` };
  }
  return { ids };
}

function validateProductSelections(body) {
  const offeredResult = parseProductIds(
    body.offered_product_ids,
    "offered_product_ids",
  );
  const requestedResult = parseProductIds(
    body.requested_product_ids,
    "requested_product_ids",
  );
  if (offeredResult.error) return { error: offeredResult.error };
  if (requestedResult.error) return { error: requestedResult.error };

  const offeredIds = offeredResult.ids;
  const requestedIds = requestedResult.ids;
  if (offeredIds.some((id) => requestedIds.includes(id))) {
    return {
      error: "Una carta non può essere offerta e richiesta nello stesso scambio",
    };
  }
  return { offeredIds, requestedIds };
}

function normalizeCashAdjustment(value) {
  if (
    value !== undefined &&
    value !== null &&
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    return { error: "cash_adjustment non valido" };
  }
  return {
    value:
      value !== undefined && value !== null && String(value).trim() !== ""
        ? Number(value)
        : 0,
  };
}

function validateCashAdjustment(cashAdjustment, hasOfferedProducts, hasRequestedProducts) {
  if (
    (!hasOfferedProducts && !hasRequestedProducts) ||
    !Number.isFinite(cashAdjustment) ||
    Math.abs(cashAdjustment) > 99999999.99 ||
    Math.abs(cashAdjustment * 100 - Math.round(cashAdjustment * 100)) > 1e-7
  ) {
    return "Servono proposer_id, almeno una carta tra offered_product_ids e requested_product_ids e un cash_adjustment valido";
  }
  if (!hasOfferedProducts && cashAdjustment <= 0) {
    return "Per acquistare una carta senza offrirne altre è necessario indicare un conguaglio positivo";
  }
  if (!hasRequestedProducts && cashAdjustment >= 0) {
    return "Per cedere una carta senza richiederne altre è necessario indicare un conguaglio negativo";
  }
  return null;
}

function validateCreateSwapPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, error: "Il body deve essere un oggetto JSON" };
  }

  if (!isPositiveInteger(body.proposer_id)) {
    return { status: 400, error: "proposer_id non valido" };
  }
  const proposerId = Number(body.proposer_id);
  const products = validateProductSelections(body);
  if (products.error) return { status: 400, error: products.error };

  const cash = normalizeCashAdjustment(body.cash_adjustment);
  if (cash.error) return { status: 400, error: cash.error };

  const messageValue = body.message;
  if (
    (messageValue !== undefined &&
      messageValue !== null &&
      typeof messageValue !== "string") ||
    (typeof messageValue === "string" && messageValue.length > 5000)
  ) {
    return {
      status: 400,
      error: "message deve essere una stringa di massimo 5000 caratteri",
    };
  }

  const hasOfferedProducts = products.offeredIds.length > 0;
  const hasRequestedProducts = products.requestedIds.length > 0;
  const cashError = validateCashAdjustment(
    cash.value,
    hasOfferedProducts,
    hasRequestedProducts,
  );
  if (cashError) return { status: 400, error: cashError };

  return {
    value: {
      proposerId,
      offeredIds: products.offeredIds,
      requestedIds: products.requestedIds,
      cashAdjustment: cash.value,
      message: clean(messageValue) || null,
      hasOfferedProducts,
      hasRequestedProducts,
      allProductIds: [...products.offeredIds, ...products.requestedIds],
    },
  };
}

function getPayerId(order) {
  return Number(order.cash_adjustment) > 0
    ? Number(order.proposer_id)
    : Number(order.receiver_id);
}

async function insertSwapProducts(connection, swapOrderId, productIds, side) {
  const insertQuery =
    side === "offered"
      ? `INSERT INTO swap_order_products (swap_order_id, product_id, side)
         VALUES (?, ?, 'offered')`
      : `INSERT INTO swap_order_products (swap_order_id, product_id, side)
         VALUES (?, ?, 'requested')`;

  for (const productId of productIds) {
    await connection.query(insertQuery, [swapOrderId, productId]);
  }
}

async function finalizeSwap(connection, order, offeredIds, requestedIds) {
  await connection.query(
    "UPDATE swap_orders SET status = 'accepted' WHERE id = ?",
    [order.id],
  );

  const receiverId = Number(order.receiver_id);
  const proposerId = Number(order.proposer_id);
  if (offeredIds.length > 0) {
    const placeholders = offeredIds.map(() => "?").join(", ");
    await connection.query(
      `UPDATE products
       SET owner_id = ?, status = 'in_collection'
       WHERE id IN (${placeholders})`,
      [receiverId, ...offeredIds],
    );
  }
  if (requestedIds.length > 0) {
    const placeholders = requestedIds.map(() => "?").join(", ");
    await connection.query(
      `UPDATE products
       SET owner_id = ?, status = 'in_collection'
       WHERE id IN (${placeholders})`,
      [proposerId, ...requestedIds],
    );
  }

  const involvedIds = [...new Set([...offeredIds, ...requestedIds])];
  if (involvedIds.length === 0) return;

  const placeholders = involvedIds.map(() => "?").join(", ");
  const [conflictingSwaps] = await connection.query(
    `SELECT DISTINCT sop.swap_order_id
     FROM swap_order_products sop
     JOIN swap_orders so ON so.id = sop.swap_order_id
     WHERE sop.product_id IN (${placeholders})
       AND so.id <> ?
       AND (so.status = 'pending' OR so.status = 'awaiting_payment')`,
    [...involvedIds, order.id],
  );
  const conflictingIds = conflictingSwaps.map((swap) => swap.swap_order_id);
  if (conflictingIds.length === 0) return;

  const conflictPlaceholders = conflictingIds.map(() => "?").join(", ");
  await connection.query(
    `UPDATE swap_orders
     SET status = 'rejected'
     WHERE id IN (${conflictPlaceholders})`,
    conflictingIds,
  );

  const [otherItems] = await connection.query(
    `SELECT DISTINCT product_id
     FROM swap_order_products
     WHERE swap_order_id IN (${conflictPlaceholders})`,
    conflictingIds,
  );
  for (const item of otherItems) {
    if (involvedIds.includes(Number(item.product_id))) continue;
    await releaseProductIfNoActiveSwaps(connection, item.product_id);
  }
}


async function createSwap(req, res) {
  const body = req.body;
  const validation = validateCreateSwapPayload(body);
  if (validation.error) {
    return res.status(validation.status).json({ error: validation.error });
  }
  const {
    proposerId,
    offeredIds,
    requestedIds,
    cashAdjustment,
    message,
    hasOfferedProducts,
    hasRequestedProducts,
    allProductIds,
  } = validation.value;
  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    // 1. Controlla che il proponente esista
    const [users] = await connection.query(
      "SELECT id FROM users WHERE id = ?",
      [proposerId],
    );
    if (users.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Utente proponente non trovato" });
    }

    // 2. Controlla che tutti i prodotti esistano
    const placeholders = allProductIds.map(() => "?").join(", ");
    const [products] = await connection.query(
      `SELECT id, owner_id, status
       FROM products
       WHERE id IN (${placeholders})
       ORDER BY id
       FOR UPDATE`,
      allProductIds,
    );

    if (products.length !== allProductIds.length) {
      await connection.rollback();
      transactionStarted = false;
      return res
        .status(404)
        .json({ error: "Uno o più prodotti selezionati non esistono" });
    }

    // 3. Controlla stato e proprietà di ogni prodotto coinvolto
    for (const product of products) {
      if (!["available", "in_negotiation"].includes(product.status)) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: `Il prodotto #${product.id} non è disponibile (stato attuale: ${product.status})`,
        });
      }

      if (offeredIds.includes(Number(product.id)) && Number(product.owner_id) !== proposerId) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(403).json({
          error: `Non puoi offrire il prodotto #${product.id} perché non è tuo`,
        });
      }

      if (
        requestedIds.includes(Number(product.id)) &&
        Number(product.owner_id) === proposerId
      ) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(400).json({
          error: `Non puoi richiedere il tuo stesso prodotto #${product.id}`,
        });
      }
    }

    const requestedProducts = products.filter((product) =>
      requestedIds.includes(Number(product.id)),
    );
    const receiverId = hasRequestedProducts
      ? Number(requestedProducts[0].owner_id)
      : Number(body.receiver_id);

    if (!isPositiveInteger(hasRequestedProducts ? requestedProducts[0].owner_id : body.receiver_id)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(400).json({
        error:
          "receiver_id è obbligatorio quando non vengono richieste carte",
      });
    }

    if (receiverId === proposerId) {
      await connection.rollback();
      transactionStarted = false;
      return res
        .status(400)
        .json({ error: "Il ricevente non può coincidere con il proponente" });
    }

    if (requestedProducts.some((product) => Number(product.owner_id) !== receiverId)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(400).json({
        error: "Tutti i prodotti richiesti devono appartenere allo stesso utente",
      });
    }

    if (!hasRequestedProducts) {
      const [receivers] = await connection.query(
        "SELECT id FROM users WHERE id = ?",
        [receiverId],
      );
      if (receivers.length === 0) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(404).json({ error: "Utente ricevente non trovato" });
      }
    }

    // 4. Inserisce la testata in swap_orders
    const [orderResult] = await connection.query(
      `INSERT INTO swap_orders
        (proposer_id, receiver_id, cash_adjustment, status, message)
       VALUES (?, ?, ?, 'pending', ?)`,
      [proposerId, receiverId, cashAdjustment, message],
    );
    const swapOrderId = orderResult.insertId;

    // 5. Collega i prodotti offerti e richiesti allo scambio
    await insertSwapProducts(connection, swapOrderId, offeredIds, "offered");
    await insertSwapProducts(connection, swapOrderId, requestedIds, "requested");

    // 6. Aggiorna i prodotti coinvolti a 'in_negotiation'
    await connection.query(
      `UPDATE products SET status = 'in_negotiation' WHERE id IN (${placeholders})`,
      allProductIds,
    );

    await connection.commit();
    transactionStarted = false;

    return res.status(201).json({
      id: swapOrderId,
      proposer_id: proposerId,
      receiver_id: receiverId,
      offered_product_ids: offeredIds,
      requested_product_ids: requestedIds,
      cash_adjustment: cashAdjustment,
      message,
      status: "pending",
    });
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback POST /api/swaps:", rollbackError);
      }
    }
    console.error("Errore POST /api/swaps:", err);
    return res
      .status(500)
      .json({ error: "Errore nella creazione della proposta di scambio" });
  } finally {
    if (connection) connection.release();
  }

}

async function respondToSwap(req, res) {
  const swapId = Number(req.params.id);
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ error: "Il body deve essere un oggetto JSON" });
  }
  const responderId = Number(body.responder_id);
  if (!isPositiveInteger(body.responder_id)) {
    return res.status(400).json({ error: "responder_id non valido" });
  }
  const action =
    typeof body.action === "string"
      ? body.action.trim().toLowerCase()
      : "";

  if (
    !Number.isSafeInteger(swapId) ||
    swapId <= 0 ||
    !["accept", "reject"].includes(action)
  ) {
    return res.status(400).json({
      error:
        'Servono id scambio, responder_id e action ("accept" oppure "reject")',
    });
  }

  let connection;
  let transactionStarted = false;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const rollback = async () => {
      if (!transactionStarted) return;
      await connection.rollback();
      transactionStarted = false;
    };

    // 1. Recupera la proposta di scambio
    const [orders] = await connection.query(
      `SELECT id, proposer_id, receiver_id, cash_adjustment, status
       FROM swap_orders
       WHERE id = ?
       FOR UPDATE`,
      [swapId],
    );

    if (orders.length === 0) {
      await rollback();
      return res.status(404).json({ error: "Proposta di scambio non trovata" });
    }

    const order = orders[0];

    if (order.status !== "pending") {
      await rollback();
      return res.status(409).json({
        error: `La proposta è già stata gestita (stato attuale: ${order.status})`,
      });
    }

    const lockedUsers =
      action === "accept"
        ? await lockSwapParticipants(
            connection,
            order.proposer_id,
            order.receiver_id,
          )
        : null;

    // 2. Recupera e, in accettazione, blocca le carte collegate alla proposta
    const [items] = await connection.query(
      `SELECT sop.product_id, sop.side, p.owner_id
       FROM swap_order_products sop
       JOIN products p ON p.id = sop.product_id
       WHERE sop.swap_order_id = ?
       ${action === "accept" ? "ORDER BY p.id FOR UPDATE" : ""}`,
      [swapId],
    );

    const offeredIds = items
      .filter((i) => i.side === "offered")
      .map((i) => i.product_id);
    const requestedItems = items.filter((i) => i.side === "requested");
    const requestedIds = requestedItems.map((i) => i.product_id);

    // Il responder deve possedere le carte richieste o coincidere col receiver.
    const ownsRequested =
      requestedItems.length > 0
        ? requestedItems.every((item) => Number(item.owner_id) === responderId)
        : responderId === Number(order.receiver_id);

    if (!ownsRequested || responderId === Number(order.proposer_id)) {
      await rollback();
      return res.status(403).json({
        error: "Non sei autorizzato a gestire questa proposta di scambio",
      });
    }

    if (action === "accept") {
      const involvedIds = [...new Set([...offeredIds, ...requestedIds])];
      if (involvedIds.length > 0) {
        const placeholders = involvedIds.map(() => "?").join(", ");
        const [awaitingOrders] = await connection.query(
          `SELECT so.id
           FROM swap_orders so
           JOIN swap_order_products sop ON sop.swap_order_id = so.id
           WHERE sop.product_id IN (${placeholders})
             AND so.id <> ?
             AND so.status = 'awaiting_payment'
           ORDER BY so.id`,
          [...involvedIds, swapId],
        );
        if (awaitingOrders.length > 0) {
          await rollback();
          return res.status(409).json({
            error: "Una carta coinvolta è già in attesa del pagamento di un altro scambio",
          });
        }
      }

      const walletSettled = await applySwapCashAdjustment(
        connection,
        order,
        lockedUsers,
      );
      if (!walletSettled) {
        const [updatedOrder] = await connection.query(
          `UPDATE swap_orders
           SET status = 'awaiting_payment'
           WHERE id = ? AND status = 'pending'`,
          [swapId],
        );
        if (updatedOrder.affectedRows !== 1) {
          await rollback();
          return res.status(409).json({
            error: "La proposta non è più in attesa di accettazione",
          });
        }
        await connection.commit();
        transactionStarted = false;
        return res.status(202).json({
          id: swapId,
          status: "awaiting_payment",
          payer_id: getPayerId(order),
          message: "Accettazione in attesa del pagamento del conguaglio",
        });
      }
    }

    // 3. Caso RIFIUTO ('reject')
    if (action === "reject") {
      await connection.query(
        "UPDATE swap_orders SET status = 'rejected' WHERE id = ?",
        [swapId],
      );

      const involvedIds = [...new Set([...offeredIds, ...requestedIds])];

      // Ripristina solo le carte senza altri scambi attivi.
      for (const productId of involvedIds) {
        await releaseProductIfNoActiveSwaps(connection, productId, {
          requireNegotiation: false,
        });
      }

      await connection.commit();
      transactionStarted = false;
      return res.json({
        id: swapId,
        status: "rejected",
        message: "Proposta rifiutata",
      });
    }

    await finalizeSwap(connection, order, offeredIds, requestedIds);

    await connection.commit();
    transactionStarted = false;
    return res.json({
      id: swapId,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });
  } catch (err) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback PATCH /api/swaps/:id:", rollbackError);
      }
    }
    console.error("Errore PATCH /api/swaps/:id:", err);
    return res
      .status(500)
      .json({ error: "Errore durante la gestione della proposta" });
  } finally {
    if (connection) connection.release();
  }

}

async function paySwap(req, res) {
  const swapId = Number(req.params.id);
  const payerId = Number(req.body?.payer_id);
  if (!isPositiveInteger(swapId) || !isPositiveInteger(req.body?.payer_id)) {
    return res.status(400).json({
      error: "ID scambio e payer_id validi sono obbligatori",
    });
  }

  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const rollback = async () => {
      if (!transactionStarted) return;
      await connection.rollback();
      transactionStarted = false;
    };

    const [orders] = await connection.query(
      `SELECT id, proposer_id, receiver_id, cash_adjustment, status
       FROM swap_orders
       WHERE id = ?
       FOR UPDATE`,
      [swapId],
    );
    if (orders.length === 0) {
      await rollback();
      return res.status(404).json({ error: "Proposta di scambio non trovata" });
    }

    const order = orders[0];
    if (order.status !== "awaiting_payment") {
      await rollback();
      return res.status(409).json({
        error: `Lo scambio non è in attesa di pagamento (stato attuale: ${order.status})`,
      });
    }

    const adjustmentCents = Math.round(Number(order.cash_adjustment || 0) * 100);
    if (!Number.isSafeInteger(adjustmentCents) || adjustmentCents === 0) {
      await rollback();
      return res.status(409).json({
        error: "Lo scambio non prevede un conguaglio da pagare",
      });
    }
    if (payerId !== getPayerId(order)) {
      await rollback();
      return res.status(403).json({
        error: "Solo il pagante previsto può saldare il conguaglio",
      });
    }

    const lockedUsers = await lockSwapParticipants(
      connection,
      order.proposer_id,
      order.receiver_id,
    );
    const [items] = await connection.query(
      `SELECT sop.product_id, sop.side, p.owner_id, p.status
       FROM swap_order_products sop
       JOIN products p ON p.id = sop.product_id
       WHERE sop.swap_order_id = ?
       ORDER BY p.id
       FOR UPDATE`,
      [swapId],
    );
    if (items.length === 0) {
      await rollback();
      return res.status(409).json({
        error: "Lo scambio non contiene più carte da trasferire",
      });
    }

    const productsAreProtected = items.every((item) => {
      const expectedOwner =
        item.side === "offered" ? Number(order.proposer_id) : Number(order.receiver_id);
      return (
        ["offered", "requested"].includes(item.side) &&
        Number(item.owner_id) === expectedOwner &&
        item.status === "in_negotiation"
      );
    });
    if (!productsAreProtected) {
      await rollback();
      return res.status(409).json({
        error: "Le carte dello scambio non sono più bloccate per questo ordine",
      });
    }

    const walletSettled = await applySwapCashAdjustment(
      connection,
      order,
      lockedUsers,
    );
    if (!walletSettled) {
      await rollback();
      return res.status(409).json({
        error: "Saldo wallet insufficiente per completare il conguaglio",
      });
    }

    const offeredIds = items
      .filter((item) => item.side === "offered")
      .map((item) => Number(item.product_id));
    const requestedIds = items
      .filter((item) => item.side === "requested")
      .map((item) => Number(item.product_id));
    await finalizeSwap(connection, order, offeredIds, requestedIds);
    await connection.commit();
    transactionStarted = false;
    return res.json({
      id: swapId,
      status: "accepted",
      message: "Conguaglio pagato e scambio completato",
    });
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
        transactionStarted = false;
      } catch (rollbackError) {
        console.error("Errore rollback POST /api/swaps/:id/pay:", rollbackError);
      }
    }
    console.error("Errore POST /api/swaps/:id/pay:", error);
    return res
      .status(500)
      .json({ error: "Errore durante il pagamento del conguaglio" });
  } finally {
    if (connection) connection.release();
  }
}

module.exports = { createSwap, paySwap, respondToSwap };
