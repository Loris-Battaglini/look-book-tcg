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

function createMockConn() {
  return {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub(),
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
    assert.equal(res.payload.receiver_id, 2);
    assert.equal(res.payload.message, "Offerta per scambio diretto");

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

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().resolves([[]]), // nessun utente trovato in users
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 999,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});
test("POST /api/swaps restituisce 404 se il proponente non esiste", async () => {
  const handler = getPostHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (queryText.includes("FROM users")) {
        return [[]];
      }

      return [[]];
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    body: {
      proposer_id: 999,
      offered_product_ids: [11],
      requested_product_ids: [21],
      cash_adjustment: 0,
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.payload, {
      error: "Utente proponente non trovato",
    });
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("POST /api/swaps restituisce 404 se una carta selezionata non esiste", async () => {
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
        // Richieste 2 carte (11 e 21), ma ne esiste solo 1
        return [[{ id: 11, owner_id: 1, status: "available" }]];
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
    },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.payload, {
      error: "Uno o più prodotti selezionati non esistono",
    });
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});

test("PATCH /api/swaps/:id restituisce 404 se la proposta non esiste", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (queryText.includes("FROM swap_orders")) {
        return [[]];
      }

      return [[]];
    }),
  };

  const getConnStub = sinon.stub(db, "getConnection").resolves(fakeConn);

  const req = {
    params: { id: "999" },
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.payload, {
      error: "Proposta di scambio non trovata",
    });
    assert.equal(fakeConn.rollback.calledOnce, true);
    assert.equal(fakeConn.commit.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});
test("PATCH /api/swaps/:id accept chiude proposte in conflitto e ripristina carte esterne libere", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql, params) => {
      const queryText = String(sql);

      if (
        queryText.includes("SELECT id, proposer_id, status FROM swap_orders")
      ) {
        return [[{ id: 10, proposer_id: 1, status: "pending" }]];
      }

      if (
        queryText.includes("FROM swap_order_products sop") &&
        queryText.includes("JOIN products p")
      ) {
        return [
          [
            { product_id: 11, side: "offered", owner_id: 1 },
            { product_id: 21, side: "requested", owner_id: 2 },
          ],
        ];
      }

      if (queryText.includes("UPDATE swap_orders SET status = 'accepted'")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("SET owner_id = ?, status = 'in_collection'")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("SELECT DISTINCT sop.swap_order_id")) {
        return [[{ swap_order_id: 20 }]];
      }

      if (
        queryText.includes(
          "UPDATE swap_orders\n         SET status = 'rejected'",
        )
      ) {
        return [{ affectedRows: 1 }];
      }

      if (
        queryText.includes(
          "SELECT DISTINCT product_id\n         FROM swap_order_products",
        )
      ) {
        // Carta 11 e gia coinvolta nello scambio accettato; carta 31 era solo nella proposta in conflitto 20
        return [[{ product_id: 11 }, { product_id: 31 }]];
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
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, {
      id: 10,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });

    const calls = fakeConn.query.getCalls();

    const rejectConflictCall = calls.find(
      (c) =>
        typeof c.args[0] === "string" &&
        c.args[0].includes("SET status = 'rejected'") &&
        Array.isArray(c.args[1]) &&
        c.args[1].includes(20),
    );
    assert.ok(
      rejectConflictCall,
      "Dovrebbe rifiutare la proposta in conflitto #20",
    );

    const restoreExternalCardCall = calls.find(
      (c) =>
        typeof c.args[0] === "string" &&
        c.args[0].includes("UPDATE products SET status = 'available'") &&
        Array.isArray(c.args[1]) &&
        c.args[1][0] === 31,
    );
    assert.ok(
      restoreExternalCardCall,
      "Dovrebbe riportare ad available la carta esterna #31 senza altre proposte pending",
    );

    assert.equal(fakeConn.commit.calledOnce, true);
    assert.equal(fakeConn.rollback.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
});
test("PATCH /api/swaps/:id accept non riporta ad available una carta esterna ancora pending", async () => {
  const handler = getPatchHandler(swapsRouter);

  const fakeConn = {
    beginTransaction: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(async (sql) => {
      const queryText = String(sql);

      if (
        queryText.includes("SELECT id, proposer_id, status FROM swap_orders")
      ) {
        return [[{ id: 10, proposer_id: 1, status: "pending" }]];
      }

      if (
        queryText.includes("FROM swap_order_products sop") &&
        queryText.includes("JOIN products p")
      ) {
        return [
          [
            { product_id: 11, side: "offered", owner_id: 1 },
            { product_id: 21, side: "requested", owner_id: 2 },
          ],
        ];
      }

      if (queryText.includes("UPDATE swap_orders SET status = 'accepted'")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("SET owner_id = ?, status = 'in_collection'")) {
        return [{ affectedRows: 1 }];
      }

      if (queryText.includes("SELECT DISTINCT sop.swap_order_id")) {
        return [[{ swap_order_id: 20 }]];
      }

      if (
        queryText.includes("UPDATE swap_orders") &&
        queryText.includes("SET status = 'rejected'")
      ) {
        return [{ affectedRows: 1 }];
      }

      if (
        queryText.includes("SELECT DISTINCT product_id") &&
        queryText.includes("FROM swap_order_products")
      ) {
        return [[{ product_id: 11 }, { product_id: 31 }]];
      }

      if (queryText.includes("SELECT COUNT(*) AS total")) {
        // La carta esterna #31 ha ancora 1 proposta pending attiva
        return [[{ total: 1 }]];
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
    body: { responder_id: 2, action: "accept" },
  };
  const res = createMockRes();

  try {
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, {
      id: 10,
      status: "accepted",
      message: "Scambio accettato e proprietà aggiornate",
    });

    const restoreExternalCardCall = fakeConn.query
      .getCalls()
      .find(
        (c) =>
          typeof c.args[0] === "string" &&
          c.args[0].includes("UPDATE products SET status = 'available'") &&
          Array.isArray(c.args[1]) &&
          c.args[1].includes(31),
      );

    assert.equal(
      restoreExternalCardCall,
      undefined,
      "Non dovrebbe riportare ad available la carta #31 se ha ancora proposte pending",
    );

    assert.equal(fakeConn.commit.calledOnce, true);
    assert.equal(fakeConn.rollback.called, false);
    assert.equal(fakeConn.release.calledOnce, true);
  } finally {
    getConnStub.restore();
  }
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

test("DELETE /api/swaps/:id restituisce 404 ed esegue rollback se l'ordine non esiste", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "999" } };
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

test("DELETE /api/swaps/:id elimina un ordine pending e riporta ad available le carte libere", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "5" } };
  const res = createMockRes();
  const conn = createMockConn();

  conn.query.onCall(0).resolves([[{ id: 5, status: "pending" }]]);
  conn.query.onCall(1).resolves([[{ product_id: 11 }, { product_id: 22 }]]);
  conn.query.onCall(2).resolves([{ affectedRows: 2 }]);
  conn.query.onCall(3).resolves([{ affectedRows: 1 }]);
  conn.query.onCall(4).resolves([[{ total: 0 }]]);
  conn.query.onCall(5).resolves([{ affectedRows: 1 }]);
  conn.query.onCall(6).resolves([[{ total: 1 }]]);

  const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(conn.beginTransaction.callCount, 1);
    assert.strictEqual(conn.commit.callCount, 1);
    assert.strictEqual(conn.rollback.callCount, 0);
    assert.strictEqual(conn.release.callCount, 1);

    const updateCalls = conn.query
      .getCalls()
      .filter((c) =>
        /UPDATE products SET status = 'available'/i.test(c.args[0]),
      );
    assert.strictEqual(updateCalls.length, 1);
    assert.deepStrictEqual(updateCalls[0].args[1], [11]);
  } finally {
    getConnStub.restore();
  }
});

test("DELETE /api/swaps/:id esegue rollback e release in caso di errore SQL", async () => {
  const handler = getDeleteHandler(swapsRouter);
  const req = { params: { id: "5" } };
  const res = createMockRes();
  const conn = createMockConn();

  conn.query.onFirstCall().rejects(new Error("DB failure"));
  const getConnStub = sinon.stub(db, "getConnection").resolves(conn);

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(conn.beginTransaction.callCount, 1);
    assert.strictEqual(conn.rollback.callCount, 1);
    assert.strictEqual(conn.commit.callCount, 0);
    assert.strictEqual(conn.release.callCount, 1);
  } finally {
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

  try {
    await handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.strictEqual(queryStub.callCount, 1);
  } finally {
    queryStub.restore();
  }
});
