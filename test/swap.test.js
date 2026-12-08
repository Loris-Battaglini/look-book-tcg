const test = require("node:test");
const assert = require("node:assert/strict");
const sinon = require("sinon");

const db = require("../src/db");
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

test("PATCH /api/swaps/:id restituisce 403 se responder_id e il proponente", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    query: sinon.stub(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
  };

  fakeConn.query
    .onFirstCall()
    .resolves([[{ id: 10, proposer_id: 1, status: "pending" }]])
    .onSecondCall()
    .resolves([[{ product_id: 20, side: "requested", owner_id: 2 }]]);

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "10" },
    body: { responder_id: 1, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(
      res.payload.error,
      "Non sei autorizzato a gestire questa proposta di scambio",
    );
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id accetta la proposta e aggiorna proprieta e stati", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    query: sinon.stub(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
  };

  fakeConn.query
    // 1. ordine pending: proposer_id = 1
    .onFirstCall()
    .resolves([[{ id: 10, proposer_id: 1, status: "pending" }]])
    // 2. carte coinvolte: offered=11 (utente 1), requested=21 (utente 2)
    .onSecondCall()
    .resolves([
      [
        { product_id: 11, side: "offered", owner_id: 1 },
        { product_id: 21, side: "requested", owner_id: 2 },
      ],
    ])
    // 3. UPDATE swap_orders SET status = 'accepted'
    .onThirdCall()
    .resolves([{ affectedRows: 1 }])
    // 4. UPDATE products offered -> responderId (2)
    .onCall(3)
    .resolves([{ affectedRows: 1 }])
    // 5. UPDATE products requested -> proposer_id (1)
    .onCall(4)
    .resolves([{ affectedRows: 1 }])
    // 6. SELECT conflictingSwaps
    .onCall(5)
    .resolves([[]]);

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "10" },
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.status, "accepted");
    assert.equal(fakeConn.commit.calledOnce, true);
    assert.equal(fakeConn.rollback.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id rifiuta la proposta e riporta ad available le carte senza offerte pendenti", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (
        queryText.includes("FROM swap_orders") &&
        !queryText.includes("JOIN swap_orders") &&
        !queryText.includes("UPDATE swap_orders")
      ) {
        return [[{ id: 10, proposer_id: 1, status: "pending" }]];
      }

      if (
        queryText.includes("FROM swap_order_products") &&
        !queryText.includes("COUNT(*)")
      ) {
        return [
          [
            { product_id: 11, side: "offered", owner_id: 1 },
            { product_id: 21, side: "requested", owner_id: 2 },
          ],
        ];
      }

      if (queryText.includes("UPDATE swap_orders SET status = 'rejected'")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("SELECT COUNT(*) AS total")) {
        return [[{ total: 0 }]];
      }

      if (queryText.includes("UPDATE products SET status = 'available'")) {
        return [{ affectedRows: 1 }];
      }

      return [[]];
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "10" },
    body: { responder_id: 2, action: "reject" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.status, "rejected");

    const restoreCalls = fakeConn.query
      .getCalls()
      .filter(
        (call) =>
          typeof call.args[0] === "string" &&
          call.args[0].includes("UPDATE products SET status = 'available'"),
      );

    assert.equal(restoreCalls.length, 2);
    assert.equal(fakeConn.commit.calledOnce, true);
    assert.equal(fakeConn.rollback.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id esegue rollback e release in caso di errore SQL", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (
        queryText.includes("FROM swap_orders") &&
        !queryText.includes("JOIN swap_orders") &&
        !queryText.includes("UPDATE swap_orders")
      ) {
        return [[{ id: 10, proposer_id: 1, status: "pending" }]];
      }

      if (
        queryText.includes("FROM swap_order_products") &&
        !queryText.includes("COUNT(*)")
      ) {
        return [
          [
            { product_id: 11, side: "offered", owner_id: 1 },
            { product_id: 21, side: "requested", owner_id: 2 },
          ],
        ];
      }

      throw new Error("Errore simulato durante query SQL");
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "10" },
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 500);
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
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

  assert.ok(res.statusCode >= 400 && res.statusCode < 500);
});

test("POST /api/swaps blocca la proposta se una carta offerta non appartiene al proponente", async () => {
  const handler = getPostHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().resolves([
      [
        { id: 11, owner_id: 2, status: "available" }, // appartiene a 2, non a 1
        { id: 21, owner_id: 2, status: "available" },
      ],
    ]),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.ok(res.statusCode >= 400 && res.statusCode < 500);
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("POST /api/swaps blocca la proposta se una carta coinvolta non e available", async () => {
  const handler = getPostHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().resolves([
      [
        { id: 11, owner_id: 1, status: "available" },
        { id: 21, owner_id: 2, status: "pending_swap" }, // non available
      ],
    ]),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.ok(res.statusCode >= 400 && res.statusCode < 500);
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("POST /api/swaps crea la proposta (201) e porta le carte a in_negotiation", async () => {
  const handler = getPostHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (queryText.includes("FROM users")) {
        return [[{ id: 1 }]];
      }

      if (queryText.includes("FROM products")) {
        return [
          [
            { id: 11, owner_id: 1, status: "available" },
            { id: 21, owner_id: 2, status: "available" },
          ],
        ];
      }

      if (queryText.includes("INSERT INTO swap_orders")) {
        return [{ insertId: 42 }];
      }

      if (queryText.includes("INSERT INTO swap_order_products")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("UPDATE products SET status = 'in_negotiation'")) {
        return [{ affectedRows: 2 }];
      }

      return [[]];
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
      message: "  Offerta per scambio diretto  ",
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.id, 42);
    assert.equal(res.payload.status, "pending");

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
    assert.equal(fakeConn.commit.calledOnce, true);
    assert.equal(fakeConn.rollback.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id rifiuta la modifica se ordine non e in stato pending", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (queryText.includes("FROM swap_orders")) {
        return [[{ id: 10, proposer_id: 1, status: "accepted" }]];
      }

      return [[]];
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "10" },
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.ok(
      res.statusCode >= 400 && res.statusCode < 500,
      `Atteso status 4xx per ordine non pending, ricevuto ${res.statusCode}`,
    );
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("POST /api/swaps esegue rollback e release in caso di errore SQL", async () => {
  const handler = getPostHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (queryText.includes("FROM users")) {
        return [[{ id: 1 }]];
      }

      if (queryText.includes("FROM products")) {
        return [
          [
            { id: 11, owner_id: 1, status: "available" },
            { id: 21, owner_id: 2, status: "available" },
          ],
        ];
      }

      throw new Error("Errore SQL simulato in POST /api/swaps");
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 1,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
      message: "Offerta di scambio",
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 500);
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});
