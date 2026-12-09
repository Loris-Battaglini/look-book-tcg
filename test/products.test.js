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

test("GET /api/products senza filtri restituisce le carte visibili", async () => {
  const handler = getProductsHandler();
  const products = [
    { id: 1, title: "Carta PSA 9", grading_company: "PSA", grade: "9.0" },
  ];
  const queryStub = sinon.stub(db, "query").resolves([products]);
  const res = createMockRes();

  try {
    await handler({ query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, products);
    assert.match(queryStub.firstCall.args[0], /p\.status IN/);
    assert.deepEqual(queryStub.firstCall.args[1], []);
  } finally {
    queryStub.restore();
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
