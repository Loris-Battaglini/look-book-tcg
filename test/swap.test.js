const test = require("node:test");
const assert = require("node:assert/strict");
const sinon = require("sinon");

const db = require("../src/db");
const swapController = require("../src/controllers/swapController");
const swapsRouter = require("../src/routes/swap");

function getPatchHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/:id" && l.route.methods.patch,
  );
  return layer.route.stack[0].handle;
}
function getPostHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/" && l.route.methods.post,
  );
  return layer.route.stack[0].handle;
}

function getPayHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/:id/pay" && l.route.methods.post,
  );
  return layer.route.stack[0].handle;
}

function createMockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.payload = data;
      return this;
    },
  };
}

function getGetHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/" && l.route.methods.get,
  );
  return layer.route.stack[0].handle;
}

function getByIdHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/:id" && l.route.methods.get,
  );
  return layer.route.stack[0].handle;
}

function getDeleteHandler(router) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === "/:id" && l.route.methods.delete,
  );
  return layer.route.stack[0].handle;
}

function getExpiryMiddleware(router) {
  const layer = router.stack.find((item) => !item.route);
  return layer.handle;
}

function createMockConn() {
  return {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub(),
  };
}

function stubDbConnections(...connections) {
  const stub = sinon.stub(db, "getConnection");
  connections.forEach((connection, index) => {
    stub.onCall(index).resolves(connection);
  });
  return stub;
}

async function withDbConnections(connections, callback) {
  const stub = stubDbConnections(...connections);
  try {
    return await callback(stub);
  } finally {
    stub.restore();
  }
}

async function invokeWithDbConnections(handler, request, ...connections) {
  const res = createMockRes();
  await withDbConnections(connections, () => handler(request, res));
  return res;
}

function assertCommitted(connection) {
  assert.equal(connection.commit.calledOnce, true);
  assert.equal(connection.rollback.called, false);
  assert.equal(connection.release.calledOnce, true);
}

function assertRolledBack(connection) {
  assert.equal(connection.rollback.calledOnce, true);
  assert.equal(connection.commit.called, false);
  assert.equal(connection.release.calledOnce, true);
}

function createProposalConn(products, swapOrderId = 42) {
  const insertedItems = [];
  const conn = createMockConn();
  conn.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);

    if (queryText.includes("FROM users")) {
      return [[{ id: params[0] }]];
    }

    if (queryText.includes("FROM products")) {
      return [products.filter((product) => params.includes(product.id))];
    }

    if (queryText.includes("INSERT INTO swap_orders")) {
      return [{ insertId: swapOrderId }];
    }

    if (queryText.includes("INSERT INTO swap_order_products")) {
      insertedItems.push({ params, side: queryText.includes("'offered'") ? "offered" : "requested" });
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("UPDATE products SET status = 'in_negotiation'")) {
      return [{ affectedRows: params.length }];
    }

    return [[]];
  });

  return { conn, insertedItems };
}

function createPostValidationConn({
  users = [{ id: 1 }],
  products = [],
  failAfterValidation,
} = {}) {
  const conn = createMockConn();
  conn.query.callsFake(async (sql) => {
    const queryText = String(sql);

    if (queryText.includes("FROM users")) return [users];
    if (queryText.includes("FROM products")) return [products];
    if (failAfterValidation) throw failAfterValidation;
    return [[]];
  });
  return conn;
}

function createPatchOrderConn(orders) {
  const conn = createMockConn();
  conn.query.callsFake(async (sql) =>
    String(sql).includes("FROM swap_orders") ? [orders] : [[]],
  );
  return conn;
}

function createAcceptanceConn(
  cashAdjustment,
  balances,
  items = [
    { product_id: 11, side: "offered", owner_id: 1, status: "in_negotiation" },
    { product_id: 21, side: "requested", owner_id: 2, status: "in_negotiation" },
  ],
  swapOrderId = 10,
  {
    conflictingOrders = [],
    conflictingProducts = [],
    activePendingCount = 0,
    awaitingOrders = [],
    orderStatus = "pending",
  } = {},
) {
  const wallets = new Map(
    Object.entries(balances).map(([id, balance]) => [Number(id), balance]),
  );
  const transactions = [];
  const conn = createMockConn();
  conn.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);

    if (queryText.includes("FROM swap_orders") && queryText.includes("FOR UPDATE")) {
      return [[{
        id: swapOrderId,
        proposer_id: 1,
        receiver_id: 2,
        cash_adjustment: cashAdjustment,
        status: orderStatus,
      }]];
    }

    if (
      queryText.includes("SELECT so.id") &&
      queryText.includes("so.status = 'awaiting_payment'")
    ) {
      return [awaitingOrders];
    }

    if (queryText.includes("FROM users") && queryText.includes("FOR UPDATE")) {
      return [[
        ...[...wallets.keys()]
          .sort((a, b) => a - b)
          .map((id) => ({ id, wallet_balance: wallets.get(id) })),
      ]];
    }

    if (
      queryText.includes("FROM swap_order_products sop") &&
      queryText.includes("JOIN products p") &&
      queryText.includes("FOR UPDATE")
    ) {
      return [items];
    }

    if (queryText.includes("UPDATE users") && queryText.includes("wallet_balance = wallet_balance - ?")) {
      const [amount, userId] = params;
      const balance = wallets.get(userId);
      if (balance < amount) return [{ affectedRows: 0 }];
      wallets.set(userId, Number((balance - amount).toFixed(2)));
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("UPDATE users") && queryText.includes("wallet_balance = wallet_balance + ?")) {
      const [amount, userId] = params;
      wallets.set(userId, Number((wallets.get(userId) + amount).toFixed(2)));
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("INSERT INTO wallet_transactions")) {
      transactions.push(params);
      return [{ affectedRows: 2 }];
    }

    if (queryText.includes("UPDATE swap_orders SET status = 'accepted'")) {
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("UPDATE swap_orders") && queryText.includes("SET status = 'awaiting_payment'")) {
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("UPDATE swap_orders") && queryText.includes("SET status = 'rejected'")) {
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("SET owner_id = ?, status = 'in_collection'")) {
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("SELECT DISTINCT sop.swap_order_id")) {
      return [conflictingOrders];
    }

    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [conflictingProducts];
    }

    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: activePendingCount }]];
    }

    if (queryText.includes("UPDATE products SET status = 'available'")) {
      return [{ affectedRows: 1 }];
    }

    return [[]];
  });

  return { conn, wallets, transactions };
}

function createRejectionConn({
  order = { id: 10, proposer_id: 1, receiver_id: 2, status: "pending" },
  items = [
    { product_id: 11, side: "offered", owner_id: 1 },
    { product_id: 21, side: "requested", owner_id: 2 },
  ],
  activePendingCount = 0,
  failureAfterItems,
} = {}) {
  const conn = createMockConn();
  conn.query.callsFake(async (sql) => {
    const queryText = String(sql);

    if (
      queryText.includes("FROM swap_orders") &&
      !queryText.trim().startsWith("UPDATE")
    ) {
      return [[order]];
    }

    if (queryText.includes("FROM users")) {
      return [[
        { id: 1, wallet_balance: "0.00" },
        { id: 2, wallet_balance: "0.00" },
      ]];
    }

    if (queryText.includes("FROM swap_order_products") && !queryText.includes("COUNT(*)")) {
      if (failureAfterItems) throw failureAfterItems;
      return [items];
    }

    if (queryText.includes("UPDATE swap_orders SET status = 'rejected'")) {
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: activePendingCount }]];
    }

    if (queryText.includes("UPDATE products SET status = 'available'")) {
      return [{ affectedRows: 1 }];
    }

    return [[]];
  });

  return conn;
}

test("expirePendingSwaps scade le proposte vecchie e libera solo carte senza offerte attive", async () => {
  const connection = createMockConn();
  const releasedProductIds = [];
  connection.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);

    if (queryText.includes("SELECT id") && queryText.includes("FROM swap_orders")) {
      return [[{ id: 70 }, { id: 71 }]];
    }

    if (queryText.includes("SET status = 'expired'")) {
      return [{ affectedRows: 2 }];
    }

    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 21 }, { product_id: 31 }]];
    }

    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [[
        { id: 21, status: "in_negotiation" },
        { id: 31, status: "in_negotiation" },
      ]];
    }

    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: params[0] === 21 ? 0 : 1 }]];
    }

    if (
      queryText.includes("UPDATE products") &&
      queryText.includes("SET status = 'available'")
    ) {
      releasedProductIds.push(params[0]);
      return [{ affectedRows: 1 }];
    }

    return [[]];
  });
  const getConnStub = sinon.stub(db, "getConnection").resolves(connection);

  try {
    const expiredIds = await swapController.expirePendingSwaps();
    const staleOrdersQuery = connection.query.firstCall.args[0];
    const activeOrdersQuery = connection.query
      .getCalls()
      .find((call) => String(call.args[0]).includes("SELECT COUNT(*) AS total"));

    assert.deepEqual(expiredIds, [70, 71]);
    assert.match(staleOrdersQuery, /status = 'pending'/);
    assert.match(staleOrdersQuery, /status = 'awaiting_payment'/);
    assert.match(staleOrdersQuery, /created_at <= DATE_SUB\(NOW\(\), INTERVAL 3 DAY\)/);
    assert.match(staleOrdersQuery, /FOR UPDATE/);
    assert.match(activeOrdersQuery.args[0], /created_at > DATE_SUB\(NOW\(\), INTERVAL 3 DAY\)/);
    assert.deepEqual(releasedProductIds, [21]);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.rollback.called, false);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("expirePendingSwaps scade anche gli ordini awaiting_payment e libera le carte", async () => {
  const connection = createMockConn();
  const releasedProductIds = [];
  connection.query.callsFake(async (sql) => {
    const queryText = String(sql);
    if (queryText.includes("SELECT id") && queryText.includes("FROM swap_orders")) {
      return [[{ id: 80 }]];
    }
    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 44 }]];
    }
    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [[{ id: 44, status: "in_negotiation" }]];
    }
    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: 0 }]];
    }
    if (queryText.includes("UPDATE products") && queryText.includes("SET status = 'available'")) {
      releasedProductIds.push(44);
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  });
  const getConnStub = sinon.stub(db, "getConnection").resolves(connection);

  try {
    const expiredIds = await swapController.expirePendingSwaps();
    const expiryQuery = connection.query.firstCall.args[0];

    assert.deepEqual(expiredIds, [80]);
    assert.match(expiryQuery, /status = 'awaiting_payment'/);
    assert.match(expiryQuery, /created_at <= DATE_SUB\(NOW\(\), INTERVAL 3 DAY\)/);
    assert.deepEqual(releasedProductIds, [44]);
    assertCommitted(connection);
  } finally {
    getConnStub.restore();
  }
});

test("middleware PATCH scade una proposta prima di restituire 409", async () => {
  const expiryConnection = createMockConn();
  expiryConnection.query.callsFake(async (sql) => {
    const queryText = String(sql);
    if (queryText.includes("SELECT id") && queryText.includes("FROM swap_orders")) {
      return [[{ id: 72 }]];
    }
    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 22 }]];
    }
    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [[{ id: 22, status: "in_negotiation" }]];
    }
    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: 0 }]];
    }
    return [{ affectedRows: 1 }];
  });

  const patchConnection = createMockConn();
  patchConnection.query.resolves([[
    {
      id: 72,
      proposer_id: 1,
      receiver_id: 2,
      cash_adjustment: 0,
      status: "expired",
    },
  ]]);

  const getConnStub = sinon
    .stub(db, "getConnection")
    .onFirstCall()
    .resolves(expiryConnection)
    .onSecondCall()
    .resolves(patchConnection);
  const middleware = getExpiryMiddleware(swapsRouter);
  const handler = getPatchHandler(swapsRouter);
  const res = createMockRes();
  let nextCalled = false;

  try {
    await middleware(
      { method: "PATCH", path: "/72" },
      res,
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);

    await handler(
      {
        params: { id: "72" },
        body: { responder_id: 2, action: "accept" },
      },
      res,
    );

    assert.equal(res.statusCode, 409);
    assert.match(res.payload.error, /stato attuale: expired/);
    assert.equal(expiryConnection.commit.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("middleware GET /api/swaps esegue la scadenza automatica", async () => {
  const connection = createMockConn();
  connection.query.resolves([[]]);
  const getConnStub = sinon.stub(db, "getConnection").resolves(connection);
  const middleware = getExpiryMiddleware(swapsRouter);
  let nextCalled = false;

  try {
    await middleware(
      { method: "GET", path: "/" },
      createMockRes(),
      () => {
        nextCalled = true;
      },
    );

    assert.equal(nextCalled, true);
    assert.equal(connection.beginTransaction.calledOnce, true);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("middleware POST /api/swaps/:id/pay scade gli ordini prima del pagamento", async () => {
  const connection = createMockConn();
  connection.query.resolves([[]]);
  const getConnStub = sinon.stub(db, "getConnection").resolves(connection);
  const middleware = getExpiryMiddleware(swapsRouter);
  let nextCalled = false;

  try {
    await middleware(
      { method: "POST", path: "/72/pay" },
      createMockRes(),
      () => {
        nextCalled = true;
      },
    );

    assert.equal(nextCalled, true);
    assert.equal(connection.beginTransaction.calledOnce, true);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id restituisce 403 se responder_id e il proponente", async () => {
  const handler = getPatchHandler(swapsRouter);
  const req = {
    params: { id: "10" },
    body: { responder_id: 1, action: "accept" },
  };
  const { conn } = createAcceptanceConn(0, { 1: 0, 2: 0 });
  const res = await invokeWithDbConnections(handler, req, conn);

  assert.equal(res.statusCode, 403);
  assert.equal(
    res.payload.error,
    "Non sei autorizzato a gestire questa proposta di scambio",
  );
  assertRolledBack(conn);
});

test("PATCH /api/swaps/:id accetta la proposta e aggiorna proprieta e stati", async () => {
  const handler = getPatchHandler(swapsRouter);
  const req = {
    params: { id: "10" },
    body: { responder_id: 2, action: "accept" },
  };
  const { conn } = createAcceptanceConn(0, { 1: 0, 2: 0 });
  const res = await invokeWithDbConnections(handler, req, conn);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "accepted");
  assertCommitted(conn);
});

test("PATCH /api/swaps/:id con conguaglio positivo trasferisce wallet dal proponente al ricevente", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(15.5, {
    1: 100,
    2: 20,
  });
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(wallets.get(1), 84.5);
  assert.equal(wallets.get(2), 35.5);
  assert.deepEqual(transactions, [[1, 10, 15.5, 2, 10, 15.5]]);
  assertCommitted(conn);

  const lockQueries = conn.query
    .getCalls()
    .map((call) => String(call.args[0]))
    .filter((sql) => /FOR UPDATE/i.test(sql));
  assert.equal(lockQueries.length, 3);
  assert.match(lockQueries[0], /FROM swap_orders/i);
  assert.match(lockQueries[1], /FROM users/i);
  assert.match(lockQueries[2], /JOIN products p/i);
});

test("PATCH /api/swaps/:id con conguaglio negativo trasferisce wallet dal ricevente al proponente", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(-12, {
    1: 5,
    2: 40,
  });
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(wallets.get(1), 17);
  assert.equal(wallets.get(2), 28);
  assert.deepEqual(transactions, [[2, 10, 12, 1, 10, 12]]);
  assertCommitted(conn);
});

test("PATCH /api/swaps/:id mette in attesa di pagamento se il saldo è insufficiente e mantiene bloccate le carte", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(15, {
    1: 10,
    2: 20,
  });
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
    conn,
  );

  assert.equal(res.statusCode, 202);
  assert.deepEqual(res.payload, {
    id: 10,
    status: "awaiting_payment",
    payer_id: 1,
    message: "Accettazione in attesa del pagamento del conguaglio",
  });
  assert.equal(wallets.get(1), 10);
  assert.equal(wallets.get(2), 20);
  assert.deepEqual(transactions, []);
  assert.equal(
    conn.query
      .getCalls()
      .some((call) =>
        /UPDATE products|UPDATE swap_orders SET status = 'accepted'/i.test(
          String(call.args[0]),
        ),
      ),
    false,
  );
  assert.ok(
    conn.query
      .getCalls()
      .some((call) =>
        String(call.args[0]).includes("SET status = 'awaiting_payment'"),
      ),
  );
  assertCommitted(conn);
});

test("PATCH /api/swaps/:id non accetta carte già impegnate in awaiting_payment", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn } = createAcceptanceConn(
    0,
    { 1: 10, 2: 20 },
    undefined,
    10,
    { awaitingOrders: [{ id: 20 }] },
  );
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
    conn,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.payload.error, /già in attesa del pagamento/);
  assert.equal(
    conn.query
      .getCalls()
      .some((call) => /UPDATE products|SET status = 'accepted'/.test(String(call.args[0]))),
    false,
  );
  assertRolledBack(conn);
});

test("POST /api/swaps/:id/pay regola il wallet e completa lo scambio in attesa", async () => {
  const handler = getPayHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(
    15.5,
    { 1: 100, 2: 20 },
    undefined,
    10,
    {
      orderStatus: "awaiting_payment",
      conflictingOrders: [{ swap_order_id: 20 }],
      conflictingProducts: [{ product_id: 11 }, { product_id: 31 }],
    },
  );
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { payer_id: 1 } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, {
    id: 10,
    status: "accepted",
    message: "Conguaglio pagato e scambio completato",
  });
  assert.equal(wallets.get(1), 84.5);
  assert.equal(wallets.get(2), 35.5);
  assert.deepEqual(transactions, [[1, 10, 15.5, 2, 10, 15.5]]);
  assert.ok(
    conn.query
      .getCalls()
      .some((call) =>
        String(call.args[0]).includes("SET owner_id = ?, status = 'in_collection'"),
      ),
  );
  assert.ok(
    conn.query
      .getCalls()
      .some(
        (call) =>
          String(call.args[0]).includes("SET status = 'rejected'") &&
          call.args[1].includes(20),
      ),
  );
  assertCommitted(conn);

  const lockQueries = conn.query
    .getCalls()
    .map((call) => String(call.args[0]))
    .filter((sql) => /FOR UPDATE/i.test(sql));
  assert.equal(lockQueries.length, 3);
  assert.match(lockQueries[0], /FROM swap_orders/i);
  assert.match(lockQueries[1], /FROM users/i);
  assert.match(lockQueries[2], /JOIN products p/i);
});

test("POST /api/swaps/:id/pay addebita il ricevente per un conguaglio negativo", async () => {
  const handler = getPayHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(
    -12,
    { 1: 5, 2: 40 },
    undefined,
    10,
    { orderStatus: "awaiting_payment" },
  );
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { payer_id: 2 } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(wallets.get(1), 17);
  assert.equal(wallets.get(2), 28);
  assert.deepEqual(transactions, [[2, 10, 12, 1, 10, 12]]);
  assertCommitted(conn);
});

test("POST /api/swaps/:id/pay rifiuta un pagante diverso da quello previsto", async () => {
  const handler = getPayHandler(swapsRouter);
  const { conn } = createAcceptanceConn(
    15,
    { 1: 100, 2: 20 },
    undefined,
    10,
    { orderStatus: "awaiting_payment" },
  );
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { payer_id: 2 } },
    conn,
  );

  assert.equal(res.statusCode, 403);
  assert.match(res.payload.error, /Solo il pagante previsto/);
  assertRolledBack(conn);
});

test("POST /api/swaps/:id/pay fa rollback se il saldo è ancora insufficiente", async () => {
  const handler = getPayHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(
    15,
    { 1: 10, 2: 20 },
    undefined,
    10,
    { orderStatus: "awaiting_payment" },
  );
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { payer_id: 1 } },
    conn,
  );

  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.payload, {
    error: "Saldo wallet insufficiente per completare il conguaglio",
  });
  assert.equal(wallets.get(1), 10);
  assert.equal(wallets.get(2), 20);
  assert.deepEqual(transactions, []);
  assert.equal(
    conn.query
      .getCalls()
      .some((call) =>
        /UPDATE products|UPDATE swap_orders SET status = 'accepted'/i.test(
          String(call.args[0]),
        ),
      ),
    false,
  );
  assertRolledBack(conn);
});

test("PATCH /api/swaps/:id senza conguaglio accetta senza movimenti wallet", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn, wallets, transactions } = createAcceptanceConn(0, {
    1: 10,
    2: 20,
  });
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(wallets.get(1), 10);
  assert.equal(wallets.get(2), 20);
  assert.deepEqual(transactions, []);
  assertCommitted(conn);
});

test("PATCH /api/swaps/:id rifiuta la proposta e riporta ad available le carte senza offerte pendenti", async () => {
  const handler = getPatchHandler(swapsRouter);
  const fakeConn = createRejectionConn();
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "10" }, body: { responder_id: 2, action: "reject" } },
    fakeConn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "rejected");
  assert.match(fakeConn.query.firstCall.args[0], /FOR UPDATE/);
  assert.equal(
    fakeConn.query
      .getCalls()
      .filter((call) =>
        String(call.args[0]).includes("UPDATE products SET status = 'available'"),
      ).length,
    2,
  );
  assertCommitted(fakeConn);
});

test("PATCH /api/swaps/:id esegue rollback e release in caso di errore SQL", async () => {
  const handler = getPatchHandler(swapsRouter);
  const fakeConn = createRejectionConn({
    failureAfterItems: new Error("Errore simulato durante query SQL"),
  });
  const errorLogStub = sinon.stub(console, "error");
  try {
    const res = await invokeWithDbConnections(
      handler,
      { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
      fakeConn,
    );

    assert.equal(res.statusCode, 500);
    assertRolledBack(fakeConn);
  } finally {
    errorLogStub.restore();
  }
});

test("POST /api/swaps rifiuta la richiesta se mancano campi obbligatori", async () => {
  const handler = getPostHandler(swapsRouter);

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [],
    },
  };
  const res = createMockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 400);
});

test("POST /api/swaps blocca la proposta se una carta offerta non appartiene al proponente", async () => {
  const handler = getPostHandler(swapsRouter);
  const fakeConn = createPostValidationConn({
    products: [
      { id: 11, owner_id: 2, status: "available" },
      { id: 21, owner_id: 2, status: "available" },
    ],
  });
  const res = await invokeWithDbConnections(
    handler,
    {
      body: {
        proposer_id: 1,
        offered_product_ids: [11],
        requested_product_ids: [21],
        cash_adjustment: 0,
      },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 403);
  assertRolledBack(fakeConn);
});

test("POST /api/swaps rifiuta carte con uno stato non negoziabile", async () => {
  const handler = getPostHandler(swapsRouter);
  const fakeConn = createPostValidationConn({
    products: [
      { id: 11, owner_id: 1, status: "available" },
      { id: 21, owner_id: 2, status: "completed" },
    ],
  });
  const res = await invokeWithDbConnections(
    handler,
    {
      body: {
        proposer_id: 1,
        offered_product_ids: [11],
        requested_product_ids: [21],
        cash_adjustment: 0,
      },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 409);
  assertRolledBack(fakeConn);
});

test("POST /api/swaps crea la proposta (201) e porta le carte a in_negotiation", async () => {
  const handler = getPostHandler(swapsRouter);
  const proposal = createProposalConn([
    { id: 11, owner_id: 1, status: "available" },
    { id: 21, owner_id: 2, status: "available" },
  ]);
  const fakeConn = proposal.conn;

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
      message: "  Offerta per scambio diretto  ",
    },
  };

  const response = await invokeWithDbConnections(handler, req, fakeConn);

  assert.equal(response.statusCode, 201);
  assert.equal(response.payload.id, 42);
  assert.equal(response.payload.status, "pending");
  assert.equal(response.payload.receiver_id, 2);
  assert.equal(response.payload.message, "Offerta per scambio diretto");

  const insertOrderCall = fakeConn.query
    .getCalls()
    .find((call) =>
      String(call.args[0]).includes("INSERT INTO swap_orders"),
    );
  assert.match(insertOrderCall.args[0], /receiver_id/);
  assert.match(insertOrderCall.args[0], /message/);
  assert.deepEqual(insertOrderCall.args[1], [
    1,
    2,
    0,
    "Offerta per scambio diretto",
  ]);

  const negotiationCall = fakeConn.query
    .getCalls()
    .find(
      (call) =>
        typeof call.args[0] === "string" &&
        call.args[0].includes(
          "UPDATE products SET status = 'in_negotiation'",
        ),
    );

  assert.ok(
    negotiationCall,
    "Dovrebbe aggiornare lo stato delle carte coinvolte a 'in_negotiation'",
  );
  assertCommitted(fakeConn);
});

test("POST /api/swaps accetta proposte concorrenti sulla stessa carta", async () => {
  const handler = getPostHandler(swapsRouter);
  const firstProposal = createProposalConn(
    [
      { id: 11, owner_id: 1, status: "available" },
      { id: 21, owner_id: 2, status: "available" },
    ],
    61,
  );
  const secondProposal = createProposalConn(
    [
      { id: 31, owner_id: 3, status: "available" },
      { id: 21, owner_id: 2, status: "in_negotiation" },
    ],
    62,
  );
  await withDbConnections(
    [firstProposal.conn, secondProposal.conn],
    async () => {
      const firstRes = createMockRes();
      await handler(
        {
          body: {
            proposer_id: 1,
            offered_product_ids: [11],
            requested_product_ids: [21],
            cash_adjustment: 0,
          },
        },
        firstRes,
      );

      const secondRes = createMockRes();
      await handler(
        {
          body: {
            proposer_id: 3,
            offered_product_ids: [31],
            requested_product_ids: [21],
            cash_adjustment: 0,
          },
        },
        secondRes,
      );

      const secondProductLock = secondProposal.conn.query
        .getCalls()
        .find((call) => String(call.args[0]).includes("FROM products"));

      assert.equal(firstRes.statusCode, 201);
      assert.equal(secondRes.statusCode, 201);
      assert.equal(firstRes.payload.status, "pending");
      assert.equal(secondRes.payload.status, "pending");
      assert.match(secondProductLock.args[0], /FOR UPDATE/);
      assert.equal(secondProposal.conn.commit.calledOnce, true);
    },
  );
});

test("POST e PATCH supportano l'acquisto diretto di una carta con conguaglio positivo", async () => {
  const postHandler = getPostHandler(swapsRouter);
  const patchHandler = getPatchHandler(swapsRouter);
  const product = { id: 21, owner_id: 2, status: "available" };
  const proposal = createProposalConn([product], 51);
  const acceptance = createAcceptanceConn(25, { 1: 100, 2: 20 }, [
    { product_id: 21, side: "requested", owner_id: 2 },
  ], 51);
  const getConnStub = sinon
    .stub(db, "getConnection")
    .onFirstCall()
    .resolves(proposal.conn)
    .onSecondCall()
    .resolves(acceptance.conn);

  try {
    const postRes = createMockRes();
    await postHandler(
      {
        body: {
          proposer_id: 1,
          offered_product_ids: [],
          requested_product_ids: [21],
          cash_adjustment: 25,
        },
      },
      postRes,
    );

    assert.equal(postRes.statusCode, 201);
    assert.equal(postRes.payload.receiver_id, 2);
    assert.deepEqual(proposal.insertedItems, [
      { params: [51, 21], side: "requested" },
    ]);

    const patchRes = createMockRes();
    await patchHandler(
      {
        params: { id: "51" },
        body: { responder_id: 2, action: "accept" },
      },
      patchRes,
    );

    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.payload.status, "accepted");
    assert.equal(acceptance.wallets.get(1), 75);
    assert.equal(acceptance.wallets.get(2), 45);
    assert.deepEqual(acceptance.transactions, [
      [1, 51, 25, 2, 51, 25],
    ]);
    const cardTransfer = acceptance.conn.query
      .getCalls()
      .find((call) =>
        String(call.args[0]).includes(
          "SET owner_id = ?, status = 'in_collection'",
        ),
      );
    assert.deepEqual(cardTransfer.args[1], [1, 21]);
    assert.equal(acceptance.conn.commit.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("POST /api/swaps rifiuta acquisto diretto senza conguaglio positivo", async () => {
  const handler = getPostHandler(swapsRouter);
  const res = createMockRes();

  await handler(
    {
      body: {
        proposer_id: 1,
        offered_product_ids: [],
        requested_product_ids: [2],
        cash_adjustment: 0,
      },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.match(res.payload.error, /conguaglio positivo/);
});

test("POST /api/swaps rifiuta una proposta senza carte", async () => {
  const handler = getPostHandler(swapsRouter);
  const res = createMockRes();

  await handler(
    {
      body: {
        proposer_id: 1,
        offered_product_ids: [],
        requested_product_ids: [],
      },
    },
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.match(res.payload.error, /almeno una carta/);
});

test("POST e PATCH supportano la cessione di una carta contro denaro", async () => {
  const postHandler = getPostHandler(swapsRouter);
  const patchHandler = getPatchHandler(swapsRouter);
  const product = { id: 11, owner_id: 1, status: "available" };
  const proposal = createProposalConn([product], 52);
  const acceptance = createAcceptanceConn(-15, { 1: 10, 2: 30 }, [
    { product_id: 11, side: "offered", owner_id: 1 },
  ], 52);
  const getConnStub = sinon
    .stub(db, "getConnection")
    .onFirstCall()
    .resolves(proposal.conn)
    .onSecondCall()
    .resolves(acceptance.conn);

  try {
    const postRes = createMockRes();
    await postHandler(
      {
        body: {
          proposer_id: 1,
          receiver_id: 2,
          offered_product_ids: [11],
          requested_product_ids: [],
          cash_adjustment: -15,
        },
      },
      postRes,
    );

    assert.equal(postRes.statusCode, 201);
    assert.equal(postRes.payload.receiver_id, 2);
    assert.deepEqual(proposal.insertedItems, [
      { params: [52, 11], side: "offered" },
    ]);

    const patchRes = createMockRes();
    await patchHandler(
      {
        params: { id: "52" },
        body: { responder_id: 2, action: "accept" },
      },
      patchRes,
    );

    assert.equal(patchRes.statusCode, 200);
    assert.equal(acceptance.wallets.get(1), 25);
    assert.equal(acceptance.wallets.get(2), 15);
    assert.deepEqual(acceptance.transactions, [
      [2, 52, 15, 1, 52, 15],
    ]);
    const cardTransfer = acceptance.conn.query
      .getCalls()
      .find((call) =>
        String(call.args[0]).includes(
          "SET owner_id = ?, status = 'in_collection'",
        ),
      );
    assert.deepEqual(cardTransfer.args[1], [2, 11]);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH rifiuta una proposta di acquisto diretto e ripristina la carta richiesta", async () => {
  const handler = getPatchHandler(swapsRouter);
  const fakeConn = createRejectionConn({
    order: {
        id: 53,
        proposer_id: 1,
        receiver_id: 2,
        cash_adjustment: 25,
        status: "pending",
    },
    items: [{ product_id: 21, side: "requested", owner_id: 2 }],
  });

  const res = await invokeWithDbConnections(
    handler,
    {
      params: { id: "53" },
      body: { responder_id: 2, action: "reject" },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "rejected");
  assert.equal(fakeConn.query.calledWith(
    "UPDATE products SET status = 'available' WHERE id = ?",
    [21],
  ), true);
  assertCommitted(fakeConn);
});

test("PATCH /api/swaps/:id rifiuta la modifica se ordine non e in stato pending", async () => {
  const handler = getPatchHandler(swapsRouter);
  const fakeConn = createPatchOrderConn([
    { id: 10, proposer_id: 1, status: "accepted" },
  ]);
  const res = await invokeWithDbConnections(
    handler,
    {
      params: { id: "10" },
      body: { responder_id: 2, action: "accept" },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 409);
  assertRolledBack(fakeConn);
});

test("POST /api/swaps esegue rollback e release in caso di errore SQL", async () => {
  const handler = getPostHandler(swapsRouter);
  const fakeConn = createPostValidationConn({
    products: [
      { id: 11, owner_id: 1, status: "available" },
      { id: 21, owner_id: 2, status: "available" },
    ],
    failAfterValidation: new Error("Errore SQL simulato in POST /api/swaps"),
  });
  const errorLogStub = sinon.stub(console, "error");
  try {
    const res = await invokeWithDbConnections(
      handler,
      {
        body: {
          proposer_id: 1,
          offered_product_ids: [11],
          requested_product_ids: [21],
          cash_adjustment: 0,
          message: "Offerta di scambio",
        },
      },
      fakeConn,
    );

    assert.equal(res.statusCode, 500);
    assertRolledBack(fakeConn);
  } finally {
    errorLogStub.restore();
  }
});

test("GET /api/swaps raggruppa offered_products e requested_products per ordine", async () => {
  const handler = getGetHandler(swapsRouter);

  const mockOrders = [
    {
      id: 10,
      proposer_id: 1,
      proposer_username: "collector_one",
      cash_adjustment: 0,
      status: "pending",
      created_at: "2026-12-08T10:00:00.000Z",
    },
    {
      id: 11,
      proposer_id: 2,
      proposer_username: "collector_two",
      cash_adjustment: 15,
      status: "accepted",
      created_at: "2026-12-07T15:30:00.000Z",
    },
  ];

  const mockItems = [
    {
      swap_order_id: 10,
      side: "offered",
      product_id: 101,
      title: "Charizard Base Set",
      grading_company: "PSA",
      grade: "9",
      cert_number: "12345678",
      estimated_value: 350,
      owner_id: 1,
    },
    {
      swap_order_id: 10,
      side: "requested",
      product_id: 202,
      title: "Blastoise Holo",
      grading_company: "BGS",
      grade: "8.5",
      cert_number: "87654321",
      estimated_value: 340,
      owner_id: 2,
    },
    {
      swap_order_id: 11,
      side: "offered",
      product_id: 203,
      title: "Umbreon VMAX",
      grading_company: "PSA",
      grade: "10",
      cert_number: "11223344",
      estimated_value: 500,
      owner_id: 2,
    },
  ];

  const queryStub = sinon.stub(db, "query").callsFake(async (sql) => {
    const queryText = String(sql);

    if (queryText.includes("FROM swap_orders")) {
      return [mockOrders];
    }

    if (queryText.includes("FROM swap_order_products")) {
      return [mockItems];
    }

    return [[]];
  });

  const req = {};
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(Array.isArray(res.payload), true);
    assert.equal(res.payload.length, 2);

    const order10 = res.payload.find((o) => o.id === 10);
    assert.equal(order10.offered_products.length, 1);
    assert.equal(order10.offered_products[0].product_id, 101);
    assert.equal(order10.requested_products.length, 1);
    assert.equal(order10.requested_products[0].product_id, 202);

    const order11 = res.payload.find((o) => o.id === 11);
    assert.equal(order11.offered_products.length, 1);
    assert.equal(order11.offered_products[0].product_id, 203);
    assert.deepEqual(order11.requested_products, []);
  } finally {
    queryStub.restore();
  }
});
test("GET /api/swaps restituisce array vuoto quando non ci sono ordini", async () => {
  const handler = getGetHandler(swapsRouter);

  const queryStub = sinon.stub(db, "query").resolves([[]]);

  const req = {};
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, []);
    assert.equal(queryStub.calledOnce, true);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps restituisce 500 se db.query lancia un errore", async () => {
  const handler = getGetHandler(swapsRouter);

  const queryStub = sinon
    .stub(db, "query")
    .rejects(new Error("Errore SQL simulato in GET /api/swaps"));

  const errorLogStub = sinon.stub(console, "error");

  const req = {};
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.payload, {
      error: "Errore nel recupero degli scambi",
    });
    assert.equal(errorLogStub.calledOnce, true);
  } finally {
    queryStub.restore();
    errorLogStub.restore();
  }
});
test("POST /api/swaps restituisce 404 se il proponente non esiste", async () => {
  const handler = getPostHandler(swapsRouter);
  const fakeConn = createPostValidationConn({ users: [] });
  const res = await invokeWithDbConnections(
    handler,
    {
      body: {
        proposer_id: 999,
        offered_product_ids: [11],
        requested_product_ids: [21],
        cash_adjustment: 0,
      },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.payload, {
    error: "Utente proponente non trovato",
  });
  assertRolledBack(fakeConn);
});

test("POST /api/swaps restituisce 404 se una carta selezionata non esiste", async () => {
  const handler = getPostHandler(swapsRouter);
  const fakeConn = createPostValidationConn({
    products: [{ id: 11, owner_id: 1, status: "available" }],
  });
  const res = await invokeWithDbConnections(
    handler,
    {
      body: {
        proposer_id: 1,
        offered_product_ids: [11],
        requested_product_ids: [21],
        cash_adjustment: 0,
      },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.payload, {
    error: "Uno o più prodotti selezionati non esistono",
  });
  assertRolledBack(fakeConn);
});

test("PATCH /api/swaps/:id restituisce 404 se la proposta non esiste", async () => {
  const handler = getPatchHandler(swapsRouter);
  const fakeConn = createPatchOrderConn([]);
  const res = await invokeWithDbConnections(
    handler,
    {
      params: { id: "999" },
      body: { responder_id: 2, action: "accept" },
    },
    fakeConn,
  );

  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.payload, {
    error: "Proposta di scambio non trovata",
  });
  assertRolledBack(fakeConn);
});
test("PATCH /api/swaps/:id accept chiude proposte in conflitto e ripristina carte esterne libere", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn: fakeConn } = createAcceptanceConn(
    0,
    { 1: 0, 2: 0 },
    undefined,
    10,
    {
      conflictingOrders: [{ swap_order_id: 20 }],
      conflictingProducts: [{ product_id: 11 }, { product_id: 31 }],
    },
  );

  await withDbConnections([fakeConn], async () => {
    const res = createMockRes();
    await handler(
      { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, {
      id: 10,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });

    const calls = fakeConn.query.getCalls();
    const rejectedCompetingOrder = calls.find(
      (call) =>
        String(call.args[0]).includes("SET status = 'rejected'") &&
        call.args[1].includes(20),
    );
    const releasedExternalCard = calls.find(
      (call) =>
        String(call.args[0]).includes("UPDATE products SET status = 'available'") &&
        call.args[1][0] === 31,
    );

    assert.ok(rejectedCompetingOrder, "La proposta concorrente #20 va rifiutata");
    assert.ok(releasedExternalCard, "La carta esterna #31 va liberata");
    assertCommitted(fakeConn);
  });
});

test("PATCH /api/swaps/:id accept non riporta ad available una carta esterna ancora pending", async () => {
  const handler = getPatchHandler(swapsRouter);
  const { conn: fakeConn } = createAcceptanceConn(
    0,
    { 1: 0, 2: 0 },
    undefined,
    10,
    {
      conflictingOrders: [{ swap_order_id: 20 }],
      conflictingProducts: [{ product_id: 11 }, { product_id: 31 }],
      activePendingCount: 1,
    },
  );

  await withDbConnections([fakeConn], async () => {
    const res = createMockRes();
    await handler(
      { params: { id: "10" }, body: { responder_id: 2, action: "accept" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, {
      id: 10,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });

    const restoredExternalCard = fakeConn.query.getCalls().find(
      (call) =>
        String(call.args[0]).includes("UPDATE products SET status = 'available'") &&
        call.args[1].includes(31),
    );
    assert.equal(
      restoredExternalCard,
      undefined,
      "La carta #31 non va liberata con un'offerta pending attiva",
    );
    assertCommitted(fakeConn);
  });
});

// --- Test aggiuntivi: Filtri GET /api/swaps e DELETE /api/swaps/:id ---

test("GET /api/swaps applica i filtri product_id e date con prepared statement", async () => {
  const handler = getGetHandler(swapsRouter);
  const req = {
    query: {
      product_id: "7",
      date: "2026-12-08",
    },
  };
  const res = createMockRes();

  const queryStub = sinon
    .stub(db, "query")
    .onFirstCall()
    .resolves([
      [
        {
          id: 10,
          proposer_id: 1,
          proposer_username: "marco",
          cash_adjustment: 0,
          status: "pending",
          created_at: "2026-12-08 10:15:00",
        },
      ],
    ])
    .onSecondCall()
    .resolves([
      [
        {
          swap_order_id: 10,
          side: "offered",
          product_id: 7,
          title: "Card A",
          grading_company: "PSA",
          grade: "10",
          cert_number: "123",
          estimated_value: 50,
          owner_id: 1,
        },
      ],
    ]);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(queryStub.callCount, 2);

    const [firstSql, firstParams] = queryStub.firstCall.args;
    assert.match(firstSql, /sop_filter\.product_id = \?/);
    assert.match(
      firstSql,
      /so\.created_at >= \? AND so\.created_at < DATE_ADD\(\?, INTERVAL 1 DAY\)/,
    );
    assert.deepStrictEqual(firstParams, [
      7,
      "2026-12-08 00:00:00",
      "2026-12-08 00:00:00",
    ]);

    assert.strictEqual(res.payload.length, 1);
    assert.strictEqual(res.payload[0].id, 10);
    assert.strictEqual(res.payload[0].offered_products.length, 1);
    assert.deepStrictEqual(res.payload[0].requested_products, []);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps restituisce 400 se product_id o date non sono validi", async () => {
  const handler = getGetHandler(swapsRouter);
  const queryStub = sinon.stub(db, "query");

  try {
    const resBadProduct = createMockRes();
    await handler({ query: { product_id: "abc" } }, resBadProduct);
    assert.strictEqual(resBadProduct.statusCode, 400);

    const resBadDate = createMockRes();
    await handler({ query: { date: "08-12-2026" } }, resBadDate);
    assert.strictEqual(resBadDate.statusCode, 400);

    const resBadRange = createMockRes();
    await handler(
      { query: { from: "2026/12/01", to: "2026-12-08" } },
      resBadRange,
    );
    assert.strictEqual(resBadRange.statusCode, 400);

    const resImpossibleDate = createMockRes();
    await handler({ query: { date: "2026-02-30" } }, resImpossibleDate);
    assert.strictEqual(resImpossibleDate.statusCode, 400);

    const resReversedRange = createMockRes();
    await handler(
      { query: { from: "2026-12-09", to: "2026-12-08" } },
      resReversedRange,
    );
    assert.strictEqual(resReversedRange.statusCode, 400);

    const resConflictingFilters = createMockRes();
    await handler(
      { query: { date: "2026-12-08", from: "2026-12-01" } },
      resConflictingFilters,
    );
    assert.strictEqual(resConflictingFilters.statusCode, 400);

    assert.strictEqual(queryStub.callCount, 0);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps supporta l'intervallo from e to", async () => {
  const handler = getGetHandler(swapsRouter);
  const req = {
    query: {
      from: "2026-12-01",
      to: "2026-12-08",
    },
  };
  const res = createMockRes();

  const queryStub = sinon.stub(db, "query").resolves([[]]);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    const [sql, params] = queryStub.firstCall.args;
    assert.match(sql, /so\.created_at >= \?/);
    assert.match(sql, /so\.created_at < DATE_ADD\(\?, INTERVAL 1 DAY\)/);
    assert.deepStrictEqual(params, [
      "2026-12-01 00:00:00",
      "2026-12-08 00:00:00",
    ]);
    assert.deepStrictEqual(res.payload, []);
  } finally {
    queryStub.restore();
  }
});

test("POST /api/swaps rifiuta ID prodotto malformati, duplicati o sovrapposti", async () => {
  const handler = getPostHandler(swapsRouter);
  const getConnection = sinon.stub(db, "getConnection");

  try {
    for (const body of [
      {
        proposer_id: 1,
        offered_product_ids: [11, "invalid"],
        requested_product_ids: [21],
      },
      {
        proposer_id: 1,
        offered_product_ids: [11, 11],
        requested_product_ids: [21],
      },
      {
        proposer_id: 1,
        offered_product_ids: [11],
        requested_product_ids: [11],
      },
      {
        proposer_id: true,
        offered_product_ids: [11],
        requested_product_ids: [21],
      },
      {
        proposer_id: 1,
        offered_product_ids: [true],
        requested_product_ids: [21],
      },
    ]) {
      const res = createMockRes();
      await handler({ body }, res);
      assert.equal(res.statusCode, 400);
    }
    assert.equal(getConnection.called, false);
  } finally {
    getConnection.restore();
  }
});

test("DELETE /api/swaps/:id restituisce 400 se id non e valido", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "non-numerico" } };
  const res = createMockRes();
  const getConnStub = sinon.stub(db, "getConnection");

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(getConnStub.callCount, 0);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id restituisce 400 se manca l'utente richiedente", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "5" }, body: {} };
  const res = createMockRes();
  const getConnStub = sinon.stub(db, "getConnection");

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.payload.error, /user_id o proposer_id valido/);
    assert.equal(getConnStub.called, false);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id restituisce 404 ed esegue rollback se l'ordine non esiste", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "999" }, body: { user_id: 1 } };
  const res = createMockRes();
  const conn = createMockConn();

  conn.query.onFirstCall().resolves([[]]);
  const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(conn.beginTransaction.callCount, 1);
    assert.strictEqual(conn.rollback.callCount, 1);
    assert.strictEqual(conn.commit.callCount, 0);
    assert.strictEqual(conn.release.callCount, 1);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id nega il permesso a receiver ed estranei", async () => {
  const handler = getDeleteHandler(swapsRouter);
  for (const requesterId of [2, 3]) {
    const conn = createMockConn();
    conn.query.onFirstCall().resolves([[
      { id: 5, proposer_id: 1, status: "pending" },
    ]]);
    const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

    try {
      const res = createMockRes();
      await handler(
        { params: { id: "5" }, body: { user_id: requesterId } },
        res,
      );

      assert.equal(res.statusCode, 403);
      assert.equal(conn.rollback.calledOnce, true);
      assert.equal(conn.commit.called, false);
      assert.equal(conn.query.calledOnce, true);
    } finally {
      getConnStub.restore();
    }
  }
});

test("DELETE /api/swaps/:id rifiuta ordini gia gestiti o scaduti", async () => {
  const handler = getDeleteHandler(swapsRouter);
  for (const status of ["accepted", "rejected", "expired"]) {
    const conn = createMockConn();
    conn.query.onFirstCall().resolves([[
      { id: 5, proposer_id: 1, status },
    ]]);
    const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

    try {
      const res = createMockRes();
      await handler(
        { params: { id: "5" }, body: { proposer_id: 1 } },
        res,
      );

      assert.equal(res.statusCode, 409);
      assert.match(res.payload.error, new RegExp(`stato attuale: ${status}`));
      assert.equal(conn.rollback.calledOnce, true);
      assert.equal(conn.commit.called, false);
      assert.equal(conn.query.calledOnce, true);
    } finally {
      getConnStub.restore();
    }
  }
});

test("DELETE /api/swaps/:id elimina l'offerta del proposer e libera solo carte senza offerte attive", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const conn = createMockConn();
  const releasedProductIds = [];
  conn.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);

    if (queryText.includes("SELECT id, proposer_id, status")) {
      return [[{ id: 5, proposer_id: 1, status: "pending" }]];
    }
    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 11 }, { product_id: 22 }]];
    }
    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [[{ id: 11 }, { id: 22 }]];
    }
    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: params[0] === 11 ? 0 : 1 }]];
    }
    if (
      queryText.includes("UPDATE products") &&
      queryText.includes("SET status = 'available'")
    ) {
      releasedProductIds.push(params[0]);
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  });
  const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

  try {
    const res = createMockRes();
    await handler(
      { params: { id: "5" }, query: { user_id: "1" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.id, 5);
    assert.equal(conn.beginTransaction.calledOnce, true);
    assert.equal(conn.commit.calledOnce, true);
    assert.equal(conn.rollback.called, false);
    assert.deepEqual(releasedProductIds, [11]);

    const orderLock = conn.query
      .getCalls()
      .find((call) =>
        String(call.args[0]).includes("FROM swap_orders") &&
        String(call.args[0]).includes("FOR UPDATE"),
      );
    assert.ok(orderLock);
    const activeOffersQuery = conn.query
      .getCalls()
      .find((call) => String(call.args[0]).includes("SELECT COUNT(*) AS total"));
    assert.match(activeOffersQuery.args[0], /created_at > DATE_SUB\(NOW\(\), INTERVAL 3 DAY\)/);
    assert.equal(conn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id annulla awaiting_payment e libera le carte senza altri vincoli", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const conn = createMockConn();
  const releasedProductIds = [];
  conn.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);
    if (queryText.includes("SELECT id, proposer_id, status")) {
      return [[{ id: 5, proposer_id: 1, status: "awaiting_payment" }]];
    }
    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 11 }, { product_id: 22 }]];
    }
    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [
        [
          { id: 11, status: "in_negotiation" },
          { id: 22, status: "in_negotiation" },
        ],
      ];
    }
    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: params[0] === 11 ? 0 : 1 }]];
    }
    if (
      queryText.includes("UPDATE products") &&
      queryText.includes("SET status = 'available'")
    ) {
      releasedProductIds.push(params[0]);
      return [{ affectedRows: 1 }];
    }
    return [{ affectedRows: 1 }];
  });
  const res = await invokeWithDbConnections(
    handler,
    { params: { id: "5" }, body: { proposer_id: 1 } },
    conn,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(releasedProductIds, [11]);
  const activeOrdersQuery = conn.query
    .getCalls()
    .find((call) => String(call.args[0]).includes("SELECT COUNT(*) AS total"));
  assert.match(activeOrdersQuery.args[0], /status = 'awaiting_payment'/);
  assertCommitted(conn);
});

test("DELETE automatico scade prima una proposta oltre 72 ore e poi restituisce 409", async () => {
  const expiryConnection = createMockConn();
  expiryConnection.query.callsFake(async (sql) => {
    const queryText = String(sql);
    if (queryText.includes("SELECT id") && queryText.includes("FROM swap_orders")) {
      return [[{ id: 73 }]];
    }
    if (queryText.includes("SELECT DISTINCT product_id")) {
      return [[{ product_id: 23 }]];
    }
    if (queryText.includes("FROM products") && queryText.includes("FOR UPDATE")) {
      return [[{ id: 23, status: "in_negotiation" }]];
    }
    if (queryText.includes("SELECT COUNT(*) AS total")) {
      return [[{ total: 0 }]];
    }
    return [{ affectedRows: 1 }];
  });
  const deleteConnection = createMockConn();
  deleteConnection.query.onFirstCall().resolves([[
    { id: 73, proposer_id: 1, status: "expired" },
  ]]);
  const getConnStub = sinon
    .stub(db, "getConnection")
    .onFirstCall()
    .resolves(expiryConnection)
    .onSecondCall()
    .resolves(deleteConnection);
  const middleware = getExpiryMiddleware(swapsRouter);
  const handler = getDeleteHandler(swapsRouter);
  const req = {
    method: "DELETE",
    path: "/73",
    params: { id: "73" },
    body: { user_id: 1 },
  };
  const res = createMockRes();
  let nextCalled = false;

  try {
    await middleware(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
    await handler(req, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.payload.error, /stato attuale: expired/);
    assert.equal(expiryConnection.commit.calledOnce, true);
    assert.equal(deleteConnection.rollback.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id esegue rollback e release in caso di errore SQL", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "5" }, body: { user_id: 1 } };
  const res = createMockRes();
  const conn = createMockConn();

  conn.query.onFirstCall().rejects(new Error("DB failure"));
  const getConnStub = sinon.stub(db, "getConnection").resolves(conn);
  const errorLogStub = sinon.stub(console, "error");

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(conn.beginTransaction.callCount, 1);
    assert.strictEqual(conn.rollback.callCount, 1);
    assert.strictEqual(conn.commit.callCount, 0);
    assert.strictEqual(conn.release.callCount, 1);
  } finally {
    errorLogStub.restore();
    getConnStub.restore();
  }
});

// --- Test aggiuntivi: GET /api/swaps/:id ---

test("GET /api/swaps/:id restituisce 400 se id non e valido", async () => {
  const handler = getByIdHandler(swapsRouter);
  const req = { params: { id: "abc" } };
  const res = createMockRes();
  const queryStub = sinon.stub(db, "query");

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(queryStub.callCount, 0);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps/:id restituisce 404 se l'ordine non esiste", async () => {
  const handler = getByIdHandler(swapsRouter);
  const req = { params: { id: "999" } };
  const res = createMockRes();
  const queryStub = sinon.stub(db, "query").resolves([[]]);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(queryStub.callCount, 1);
    assert.deepStrictEqual(queryStub.firstCall.args[1], [999]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps/:id restituisce il dettaglio con offered_products e requested_products", async () => {
  const handler = getByIdHandler(swapsRouter);
  const req = { params: { id: "12" } };
  const res = createMockRes();

  const queryStub = sinon
    .stub(db, "query")
    .onFirstCall()
    .resolves([
      [
        {
          id: 12,
          proposer_id: 2,
          proposer_username: "elena",
          cash_adjustment: 0,
          status: "pending",
          created_at: "2026-12-08 14:00:00",
        },
      ],
    ])
    .onSecondCall()
    .resolves([
      [
        {
          swap_order_id: 12,
          side: "offered",
          product_id: 3,
          title: "Giacca Vintage",
          grading_company: null,
          grade: null,
          cert_number: null,
          estimated_value: 45,
          owner_id: 2,
        },
        {
          swap_order_id: 12,
          side: "requested",
          product_id: 8,
          title: "Borsa Pelle",
          grading_company: null,
          grade: null,
          cert_number: null,
          estimated_value: 50,
          owner_id: 5,
        },
      ],
    ]);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.payload.id, 12);
    assert.strictEqual(res.payload.offered_products.length, 1);
    assert.strictEqual(res.payload.offered_products[0].product_id, 3);
    assert.strictEqual(res.payload.requested_products.length, 1);
    assert.strictEqual(res.payload.requested_products[0].product_id, 8);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/swaps/:id restituisce 500 se db.query lancia un errore", async () => {
  const handler = getByIdHandler(swapsRouter);
  const req = { params: { id: "12" } };
  const res = createMockRes();
  const queryStub = sinon.stub(db, "query").rejects(new Error("DB error"));
  const errorLogStub = sinon.stub(console, "error");

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(queryStub.callCount, 1);
  } finally {
    errorLogStub.restore();
    queryStub.restore();
  }
});
