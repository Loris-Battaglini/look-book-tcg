const test = require("node:test");
const assert = require("node:assert/strict");
const sinon = require("sinon");

const db = require("../src/db");
const usersRouter = require("../src/routes/users");

function getHandler(method, routePath) {
  const layer = usersRouter.stack.find(
    (item) => item.route && item.route.path === routePath && item.route.methods[method],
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

function createConnection(queryHandler) {
  return {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query: sinon.stub().callsFake(queryHandler),
  };
}

test("POST /api/users crea l'utente con i dati anagrafici e query parametrizzata", async () => {
  const query = sinon.stub(db, "query").resolves([{ insertId: 17 }]);
  const res = createMockRes();

  try {
    await getHandler("post", "/")(
      {
        body: {
          first_name: " Ada ",
          last_name: "Lovelace",
          username: "ada",
          email: "ADA@example.test",
        },
      },
      res,
    );

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.payload, {
      id: 17,
      first_name: "Ada",
      last_name: "Lovelace",
      username: "ada",
      email: "ada@example.test",
    });
    assert.match(query.firstCall.args[0], /VALUES \(\?, \?, \?, \?\)/);
    assert.deepEqual(query.firstCall.args[1], [
      "Ada",
      "Lovelace",
      "ada",
      "ada@example.test",
    ]);
  } finally {
    query.restore();
  }
});

test("POST /api/users rifiuta email non valide prima di accedere al database", async () => {
  const query = sinon.stub(db, "query");
  const res = createMockRes();

  try {
    await getHandler("post", "/")(
      { body: { username: "ada", email: "invalid" } },
      res,
    );

    assert.equal(res.statusCode, 400);
    assert.equal(query.called, false);
  } finally {
    query.restore();
  }
});

test("POST /api/users restituisce 409 per username o email duplicati", async () => {
  const query = sinon.stub(db, "query").rejects({ code: "ER_DUP_ENTRY" });
  const res = createMockRes();

  try {
    await getHandler("post", "/")(
      { body: { username: "ada", email: "ada@example.test" } },
      res,
    );

    assert.equal(res.statusCode, 409);
  } finally {
    query.restore();
  }
});

test("GET /api/users/:id restituisce 404 per un ID inesistente", async () => {
  const query = sinon.stub(db, "query").resolves([[]]);
  const res = createMockRes();

  try {
    await getHandler("get", "/:id")({ params: { id: "999" } }, res);

    assert.equal(res.statusCode, 404);
    assert.deepEqual(query.firstCall.args[1], [999]);
  } finally {
    query.restore();
  }
});

test("PATCH /api/users/:id aggiorna solo campi ammessi in transazione", async () => {
  const row = {
    id: 4,
    first_name: "Ada",
    last_name: null,
    username: "ada",
    email: "ada@example.test",
    wallet_balance: "0.00",
    created_at: "2025-01-01",
  };
  const connection = createConnection(async (sql) => {
    const text = String(sql);
    if (text.includes("SELECT id FROM users")) return [[{ id: 4 }]];
    if (text.includes("UPDATE users SET")) return [{ affectedRows: 1 }];
    if (text.includes("SELECT id, first_name")) return [[row]];
    return [[]];
  });
  const getConnection = sinon.stub(db, "getConnection").resolves(connection);
  const res = createMockRes();

  try {
    await getHandler("patch", "/:id")(
      { params: { id: "4" }, body: { username: "ada", first_name: "Ada" } },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, row);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.rollback.called, false);
    assert.equal(connection.query.getCall(1).args[0], "UPDATE users SET first_name = ?, username = ? WHERE id = ?");
    assert.deepEqual(connection.query.getCall(1).args[1], ["Ada", "ada", 4]);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnection.restore();
  }
});

test("DELETE /api/users/:id blocca la cancellazione se esistono scambi collegati", async () => {
  const connection = createConnection(async (sql) => {
    const text = String(sql);
    if (text.includes("SELECT id FROM users")) return [[{ id: 5 }]];
    if (text.includes("FROM swap_orders")) return [[{ id: 21 }]];
    return [[]];
  });
  const getConnection = sinon.stub(db, "getConnection").resolves(connection);
  const res = createMockRes();

  try {
    await getHandler("delete", "/:id")({ params: { id: "5" } }, res);

    assert.equal(res.statusCode, 409);
    assert.equal(connection.rollback.calledOnce, true);
    assert.equal(connection.commit.called, false);
    assert.equal(
      connection.query.calledWithMatch(/DELETE FROM users/),
      false,
    );
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnection.restore();
  }
});

test("DELETE /api/users/:id elimina un account senza dati collegati", async () => {
  const connection = createConnection(async (sql) => {
    const text = String(sql);
    if (text.includes("SELECT id FROM users")) return [[{ id: 8 }]];
    if (text.includes("DELETE FROM users")) return [{ affectedRows: 1 }];
    return [[]];
  });
  const getConnection = sinon.stub(db, "getConnection").resolves(connection);
  const res = createMockRes();

  try {
    await getHandler("delete", "/:id")({ params: { id: "8" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.payload, { id: 8, deleted: true });
    assert.equal(connection.query.calledWithMatch(/DELETE FROM users/), true);
    assert.equal(connection.commit.calledOnce, true);
    assert.equal(connection.release.calledOnce, true);
  } finally {
    getConnection.restore();
  }
});
