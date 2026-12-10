const assert = require("node:assert/strict");
const test = require("node:test");
const sinon = require("sinon");

const donationsRouter = require("../src/routes/donations");
const { createDonationController } = require("../src/controllers/donationController");

function createResponse() {
  return {
    statusCode: 200,
    payload: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function createConnection({
  charity = { id: 5 },
  product = { id: 8, owner_id: 3, status: "available" },
  pendingSwaps = [],
  updateAffectedRows = 1,
} = {}) {
  const query = sinon.stub();
  query.callsFake(async (sql) => {
    const queryText = String(sql);
    if (queryText.includes("FROM partner_charities")) {
      return [charity ? [charity] : []];
    }
    if (queryText.includes("FROM products")) {
      return [product ? [product] : []];
    }
    if (queryText.includes("FROM swap_order_products")) {
      return [pendingSwaps];
    }
    if (queryText.includes("UPDATE products")) {
      return [{ affectedRows: updateAffectedRows }];
    }
    if (queryText.includes("INSERT INTO slab_donations")) {
      return [{ insertId: 21 }];
    }
    return [[]];
  });

  return {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query,
  };
}

function createController({ connection, rows = [] } = {}) {
  const db = {
    query: sinon.stub().resolves([rows]),
    getConnection: sinon.stub().resolves(connection),
  };
  const expirePendingSwaps = sinon.stub().resolves([]);
  return {
    controller: createDonationController({ db, expirePendingSwaps }),
    db,
    expirePendingSwaps,
  };
}

function getRoute(method, path) {
  const layer = donationsRouter.stack.find(
    (item) => item.route && item.route.path === path && item.route.methods[method],
  );
  return layer?.route?.stack[0]?.handle;
}

test("GET /api/charities restituisce solo le organizzazioni partner attive", async () => {
  const charities = [{ id: 5, name: "Progetto pediatrico" }];
  const { controller, db } = createController({ rows: charities });
  const res = createResponse();

  await controller.listCharities({}, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, charities);
  assert.match(db.query.firstCall.args[0], /WHERE is_active = 1/);
});

test("POST /api/donations registra la donazione e marca il prodotto donated", async () => {
  const connection = createConnection();
  const { controller, expirePendingSwaps } = createController({ connection });
  const res = createResponse();

  await controller.createDonation(
    {
      body: {
        donor_id: "3",
        product_id: "8",
        charity_id: "5",
        dedication_note: " Per i bambini del reparto ",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.payload, {
    id: 21,
    product_id: 8,
    donor_id: 3,
    charity_id: 5,
    dedication_note: "Per i bambini del reparto",
    status: "donated",
  });
  sinon.assert.calledOnce(expirePendingSwaps);
  sinon.assert.calledOnce(connection.beginTransaction);
  assert.deepEqual(connection.query.getCall(3).args[1], [
    "donated",
    8,
    3,
    "available",
    "in_collection",
  ]);
  assert.deepEqual(connection.query.getCall(4).args[1], [
    8,
    3,
    5,
    "Per i bambini del reparto",
  ]);
  sinon.assert.calledOnce(connection.commit);
  sinon.assert.notCalled(connection.rollback);
  sinon.assert.calledOnce(connection.release);
});

test("POST /api/donations rifiuta una carta che appartiene a un altro utente", async () => {
  const connection = createConnection({
    product: { id: 8, owner_id: 4, status: "available" },
  });
  const { controller } = createController({ connection });
  const res = createResponse();

  await controller.createDonation(
    { body: { donor_id: 3, product_id: 8, charity_id: 5 } },
    res,
  );

  assert.equal(res.statusCode, 403);
  assert.match(res.payload.error, /proprietario/);
  sinon.assert.calledOnce(connection.rollback);
  sinon.assert.notCalled(connection.commit);
  assert.equal(connection.query.calledWithMatch(/UPDATE products/), false);
});

test("POST /api/donations valida i campi prima di aprire una transazione", async () => {
  for (const body of [
    { donor_id: 0, product_id: 8, charity_id: 5 },
    { donor_id: 3, product_id: 8, charity_id: 5, dedication_note: 42 },
    {
      donor_id: 3,
      product_id: 8,
      charity_id: 5,
      dedication_note: "x".repeat(501),
    },
  ]) {
    const connection = createConnection();
    const { controller, expirePendingSwaps } = createController({ connection });
    const res = createResponse();

    await controller.createDonation({ body }, res);

    assert.equal(res.statusCode, 400);
    sinon.assert.notCalled(expirePendingSwaps);
    sinon.assert.notCalled(connection.beginTransaction);
  }
});

test("POST /api/donations restituisce 404 se il prodotto non esiste", async () => {
  const connection = createConnection({ product: null });
  const { controller } = createController({ connection });
  const res = createResponse();

  await controller.createDonation(
    { body: { donor_id: 3, product_id: 8, charity_id: 5 } },
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.match(res.payload.error, /Carta non trovata/);
  sinon.assert.calledOnce(connection.rollback);
  sinon.assert.notCalled(connection.commit);
});

for (const status of ["donated", "completed"]) {
  test(`POST /api/donations rifiuta una carta in stato ${status}`, async () => {
    const connection = createConnection({
      product: { id: 8, owner_id: 3, status },
    });
    const { controller } = createController({ connection });
    const res = createResponse();

    await controller.createDonation(
      { body: { donor_id: 3, product_id: 8, charity_id: 5 } },
      res,
    );

    assert.equal(res.statusCode, 409);
    sinon.assert.calledOnce(connection.rollback);
    assert.equal(connection.query.calledWithMatch(/UPDATE products/), false);
  });
}

test("POST /api/donations blocca una carta coinvolta in uno scambio pending", async () => {
  const connection = createConnection({
    product: { id: 8, owner_id: 3, status: "in_negotiation" },
    pendingSwaps: [{ id: 17 }],
  });
  const { controller } = createController({ connection });
  const res = createResponse();

  await controller.createDonation(
    { body: { donor_id: 3, product_id: 8, charity_id: 5 } },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.match(res.payload.error, /scambio in corso/);
  assert.match(connection.query.getCall(2).args[0], /so\.status = 'pending'/);
  sinon.assert.calledOnce(connection.rollback);
  assert.equal(connection.query.calledWithMatch(/UPDATE products/), false);
});

test("GET /api/donations restituisce donazioni e applica filtri parametrizzati", async () => {
  const donations = [{ id: 21, product_title: "Charizard" }];
  const { controller, db } = createController({ rows: donations });
  const res = createResponse();

  await controller.listDonations(
    { query: { donor_id: "3", charity_id: "5" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload, donations);
  assert.match(db.query.firstCall.args[0], /sd\.donor_id = \? AND sd\.charity_id = \?/);
  assert.deepEqual(db.query.firstCall.args[1], [3, 5]);
  assert.match(db.query.firstCall.args[0], /JOIN products/);
  assert.match(db.query.firstCall.args[0], /JOIN users/);
  assert.match(db.query.firstCall.args[0], /JOIN partner_charities/);
});

test("il router registra gli endpoint di charities e donations", () => {
  assert.equal(typeof getRoute("get", "/charities"), "function");
  assert.equal(typeof getRoute("get", "/donations"), "function");
  assert.equal(typeof getRoute("post", "/donations"), "function");
});
