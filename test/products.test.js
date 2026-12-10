const test = require("node:test");
const assert = require("node:assert/strict");
const sinon = require("sinon");

const db = require("../src/db");
const productsRouter = require("../src/routes/products");

function getProductsHandler() {
  const layer = productsRouter.stack.find(
    (item) => item.route && item.route.path === "/" && item.route.methods.get,
  );
  return layer.route.stack[0].handle;
}

function getProductStatusHandler() {
  const layer = productsRouter.stack.find(
    (item) =>
      item.route &&
      item.route.path === "/:id/status" &&
      item.route.methods.patch,
  );
  return layer.route.stack[0].handle;
}

function getExpiryMiddleware() {
  const layer = productsRouter.stack.find((item) => !item.route);
  return layer.handle;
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

function createStatusConnection(product) {
  const connection = {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub(),
  };
  let updatedStatus = product.status;
  connection.query.callsFake(async (sql, params = []) => {
    const queryText = String(sql);

    if (queryText.includes("SELECT id, owner_id, status FROM products")) {
      return [[product]];
    }

    if (queryText.includes("UPDATE products SET status = ?")) {
      updatedStatus = params[0];
      return [{ affectedRows: 1 }];
    }

    if (queryText.includes("SELECT p.*, u.username AS owner_username")) {
      return [[{ ...product, status: updatedStatus, owner_username: "collector" }]];
    }

    return [[]];
  });
  return connection;
}

test("GET /api/products senza filtri include disponibili e in trattativa", async () => {
  const handler = getProductsHandler();
  const products = [
    { id: 1, title: "Carta PSA 9", status: "available" },
    { id: 2, title: "Carta in trattativa", status: "in_negotiation" },
  ];
  const queryStub = sinon.stub(db, "query").resolves([products]);
  const res = createMockRes();

  try {
    await handler({ query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, products);
    const sql = queryStub.firstCall.args[0];
    assert.match(sql, /p\.status IN \('available', 'in_negotiation'\)/);
    assert.doesNotMatch(sql, /'in_collection'/);
    assert.match(sql, /WHEN 'available' THEN 0[\s\S]*WHEN 'in_negotiation' THEN 1/);
    assert.deepEqual(
      res.payload.map((product) => product.status),
      ["available", "in_negotiation"],
    );
    assert.deepEqual(queryStub.firstCall.args[1], []);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products filtra le carte di un utente in collezione", async () => {
  const handler = getProductsHandler();
  const product = {
    id: 8,
    title: "Carta in collezione",
    owner_id: 1,
    status: "in_collection",
  };
  const queryStub = sinon.stub(db, "query").resolves([[product]]);
  const res = createMockRes();

  try {
    await handler({ query: { owner_id: "1", status: "in_collection" } }, res);

    const [sql, params] = queryStub.firstCall.args;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, [product]);
    assert.match(sql, /p\.status = \?/);
    assert.match(sql, /p\.owner_id = \?/);
    assert.deepEqual(params, ["in_collection", 1]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products filtra le carte donate", async () => {
  const handler = getProductsHandler();
  const product = { id: 12, title: "Carta donata", status: "donated" };
  const queryStub = sinon.stub(db, "query").resolves([[product]]);
  const res = createMockRes();

  try {
    await handler({ query: { status: "donated" } }, res);

    const [sql, params] = queryStub.firstCall.args;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, [product]);
    assert.match(sql, /p\.status = \?/);
    assert.deepEqual(params, ["donated"]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products esegue la scadenza degli scambi prima del catalogo", async () => {
  const connection = {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().resolves([[]]),
  };
  const getConnectionStub = sinon
    .stub(db, "getConnection")
    .resolves(connection);
  let nextCalled = false;

  try {
    await getExpiryMiddleware()(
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
    getConnectionStub.restore();
  }
});

test("GET /api/products filtra grading_company e grade esatto", async () => {
  const handler = getProductsHandler();
  const matchingProduct = {
    id: 1,
    title: "Carta PSA 9",
    grading_company: "PSA",
    grade: "9.0",
  };
  const queryStub = sinon.stub(db, "query").resolves([[matchingProduct]]);
  const res = createMockRes();

  try {
    await handler({ query: { grading_company: "PSA", grade: "9.0" } }, res);

    const [sql, params] = queryStub.firstCall.args;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, [matchingProduct]);
    assert.match(sql, /UPPER\(p\.grading_company\) = UPPER\(\?\)/);
    assert.match(sql, /CAST\(p\.grade AS DECIMAL\(4,1\)\) = \?/);
    assert.deepEqual(params, ["PSA", 9]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products restituisce array vuoto se il grade esatto non corrisponde", async () => {
  const handler = getProductsHandler();
  const queryStub = sinon.stub(db, "query").resolves([[]]);
  const res = createMockRes();

  try {
    await handler({ query: { grading_company: "PSA", grade: "10.0" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, []);
    assert.deepEqual(queryStub.firstCall.args[1], ["PSA", 10]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products filtra per voto minimo", async () => {
  const handler = getProductsHandler();
  const products = [
    { id: 1, title: "Carta PSA 9", grade: "9.0" },
    { id: 2, title: "Carta PSA 8.5", grade: "8.5" },
  ];
  const queryStub = sinon.stub(db, "query").resolves([products]);
  const res = createMockRes();

  try {
    await handler({ query: { min_grade: "8.5" } }, res);

    const [sql, params] = queryStub.firstCall.args;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, products);
    assert.match(sql, /CAST\(p\.grade AS DECIMAL\(4,1\)\) >= \?/);
    assert.deepEqual(params, [8.5]);
  } finally {
    queryStub.restore();
  }
});

test("GET /api/products supporta il filtro per stato", async () => {
  const handler = getProductsHandler();
  const product = { id: 1, title: "Carta in collezione", status: "in_collection" };
  const queryStub = sinon.stub(db, "query").resolves([[product]]);
  const res = createMockRes();

  try {
    await handler({ query: { status: "in_collection" } }, res);

    const [sql, params] = queryStub.firstCall.args;
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, [product]);
    assert.match(sql, /p\.status = \?/);
    assert.doesNotMatch(sql, /p\.status IN/);
    assert.deepEqual(params, ["in_collection"]);
  } finally {
    queryStub.restore();
  }
});

test("PATCH /api/products/:id/status rimette in vetrina una carta in collezione", async () => {
  const handler = getProductStatusHandler();
  const product = { id: 9, owner_id: 2, status: "in_collection", title: "Mew" };
  const connection = createStatusConnection(product);
  const getConnectionStub = sinon
    .stub(db, "getConnection")
    .resolves(connection);
  const res = createMockRes();

  try {
    await handler(
      { params: { id: "9" }, body: { owner_id: 2, status: "available" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.status, "available");
    assert.equal(res.payload.owner_username, "collector");
    assert.equal(connection.query.calledWith(
      "UPDATE products SET status = ? WHERE id = ?",
      ["available", 9],
    ), true);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.rollback.called, false);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnectionStub.restore();
  }
});

test("PATCH /api/products/:id/status restituisce 409 per carte in trattativa", async () => {
  const handler = getProductStatusHandler();
  const connection = createStatusConnection({
    id: 10,
    owner_id: 2,
    status: "in_negotiation",
  });
  const getConnectionStub = sinon
    .stub(db, "getConnection")
    .resolves(connection);
  const res = createMockRes();

  try {
    await handler(
      { params: { id: "10" }, body: { owner_id: 2, status: "available" } },
      res,
    );

    assert.equal(res.statusCode, 409);
    assert.equal(connection.commit.called, false);
    assert.equal(connection.rollback.calledOnce, true);
    assert.equal(
      connection.query.calledWithMatch(/UPDATE products SET status = \?/),
      false,
    );
  } finally {
    getConnectionStub.restore();
  }
});

test("PATCH /api/products/:id/status restituisce 403 se owner_id non coincide", async () => {
  const handler = getProductStatusHandler();
  const connection = createStatusConnection({
    id: 11,
    owner_id: 3,
    status: "in_collection",
  });
  const getConnectionStub = sinon
    .stub(db, "getConnection")
    .resolves(connection);
  const res = createMockRes();

  try {
    await handler(
      { params: { id: "11" }, body: { owner_id: 2, status: "available" } },
      res,
    );

    assert.equal(res.statusCode, 403);
    assert.equal(connection.commit.called, false);
    assert.equal(connection.rollback.calledOnce, true);
    assert.equal(
      connection.query.calledWithMatch(/UPDATE products SET status = \?/),
      false,
    );
  } finally {
    getConnectionStub.restore();
  }
});
