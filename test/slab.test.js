const assert = require("node:assert/strict");
const test = require("node:test");
const sinon = require("sinon");

const { createSlabController } = require("../src/controllers/slabController");
const {
  createPriceEstimationService,
} = require("../src/services/priceEstimationService");
const {
  createSlabRecognitionService,
  extractCertificateFromText,
} = require("../src/services/slabRecognitionService");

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

function createIntake(overrides = {}) {
  return {
    id: 8,
    owner_id: 3,
    title: "Charizard",
    set_name: "Base Set",
    grading_company: "PSA",
    grade: 9,
    cert_number: null,
    recognized_cert_number: "12345678",
    photo_url: "/uploads/slabs/photo.jpg",
    status: "awaiting_confirmation",
    ...overrides,
  };
}

function createController(query, overrides = {}) {
  return createSlabController({
    db: { query },
    recognitionService: createSlabRecognitionService(),
    priceEstimationService: { estimatePrice: sinon.stub() },
    ...overrides,
  });
}

function createPublishConnection(intake) {
  const query = sinon.stub();
  query.onFirstCall().resolves([[intake]]);
  query.onSecondCall().resolves([{ insertId: 19 }]);
  query.onThirdCall().resolves([{ affectedRows: 1 }]);
  return {
    beginTransaction: sinon.stub().resolves(),
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub(),
    query,
  };
}

test("slab recognition extracts labeled certificate and allows manual correction", () => {
  assert.deepEqual(extractCertificateFromText("PSA CERT #12345678"), {
    certNumber: "12345678",
    confidence: 0.98,
    candidates: ["12345678"],
  });

  const service = createSlabRecognitionService();
  const confirmation = service.confirmCertificate({
    recognizedCertNumber: "12345678",
    confirmedCertNumber: "87654321",
  });
  assert.deepEqual(confirmation, {
    certNumber: "87654321",
    source: "manual",
  });
});

test("slab recognition requests manual entry for ambiguous OCR and supports a local OCR provider", async () => {
  const ambiguous = await createSlabRecognitionService().recognize({
    text: "12345678 and 87654321",
  });
  assert.equal(ambiguous.certNumber, null);
  assert.equal(ambiguous.requiresConfirmation, true);
  assert.deepEqual(ambiguous.candidates, ["12345678", "87654321"]);

  const provider = { recognize: sinon.stub().resolves("Certificate No. 12345678") };
  const result = await createSlabRecognitionService({
    ocrProvider: provider,
  }).recognize({ imagePath: "local-image.jpg" });
  assert.equal(result.certNumber, "12345678");
  assert.equal(result.source, "image");
  sinon.assert.calledOnceWithExactly(provider.recognize, "local-image.jpg");
});

test("price estimation averages exact completed sales and reports source and sample size", async () => {
  const db = {
    query: sinon.stub().resolves([
      [
        { price: "90.00", grade: 9, grading_company: "PSA" },
        { price: "100.00", grade: 9, grading_company: "PSA" },
        { price: "110.00", grade: 9, grading_company: "PSA" },
      ],
    ]),
  };
  const service = createPriceEstimationService({ db });
  const result = await service.estimatePrice(createIntake({ status: "ready" }));

  assert.equal(result.averagePrice, 100);
  assert.equal(result.average_price, 100);
  assert.equal(result.estimated_price, 100);
  assert.equal(result.minPrice, 90);
  assert.equal(result.maxPrice, 110);
  assert.equal(result.source, "internal_completed_sales");
  assert.equal(result.mode, "exact_historical_average");
  assert.equal(result.sample_size, 3);
  assert.equal(result.fallback, false);
  assert.equal(result.formula, "sum(products.final_value) / sample_size");
  assert.match(db.query.firstCall.args[0], /status = 'completed'/);
  assert.match(db.query.firstCall.args[0], /set_name <=> \?/);
  assert.deepEqual(db.query.firstCall.args[1], ["Charizard", "Base Set"]);
});

test("price estimation adapts similar completed sales for grade and grading company", async () => {
  const db = {
    query: sinon.stub().resolves([
      [
        { price: "100.00", grade: 8, grading_company: "PSA" },
        { price: "120.00", grade: 10, grading_company: "BGS" },
      ],
    ]),
  };
  const service = createPriceEstimationService({ db });
  const result = await service.estimatePrice(
    createIntake({ status: "ready", grade: 10 }),
  );

  assert.equal(result.averagePrice, 132.13);
  assert.equal(result.source, "internal_completed_sales");
  assert.equal(result.mode, "limited_adjusted_historical_average");
  assert.equal(result.sample_size, 2);
  assert.equal(result.fallback, false);
  assert.match(result.formula, /target_grade \/ sample_grade/);
  assert.match(result.formula, /0\.9/);
  assert.deepEqual(db.query.firstCall.args[1], ["Charizard", "Base Set"]);
});

test("price estimation uses exact catalog references before the characteristic fallback", async () => {
  const db = {
    query: sinon.stub(),
  };
  db.query.onFirstCall().resolves([[]]);
  db.query.onSecondCall().resolves([
    [
      { price: "125.50", grade: 9, grading_company: "PSA" },
      { price: "100.00", grade: 9, grading_company: "PSA" },
    ],
  ]);
  const catalogResult = await createPriceEstimationService({ db }).estimatePrice(
    createIntake({ status: "ready", cert_number: "12345678" }),
  );
  assert.equal(catalogResult.averagePrice, 112.75);
  assert.equal(catalogResult.mode, "exact_catalog_reference");
  assert.equal(catalogResult.source, "internal_catalog");
  assert.equal(catalogResult.sample_size, 2);
  assert.equal(catalogResult.fallback, true);
  assert.match(db.query.getCall(1).args[0], /estimated_value > 0/);

  const sparseDb = { query: sinon.stub().resolves([[]]) };
  const fallbackResult = await createPriceEstimationService({
    db: sparseDb,
    fallbackBasePrice: 25,
  }).estimatePrice(createIntake({ status: "ready", grade: 8 }));
  assert.equal(fallbackResult.averagePrice, 16);
  assert.equal(fallbackResult.estimated_price, 16);
  assert.equal(fallbackResult.source, "characteristic_fallback");
  assert.equal(fallbackResult.mode, "heuristic_fallback");
  assert.equal(fallbackResult.sample_size, 0);
  assert.equal(fallbackResult.fallback, true);
  assert.match(fallbackResult.formula, /fallback_base_price \* \(grade \/ 10\)\^2/);
});

test("price estimation uses a configured provider when internal history is sparse", async () => {
  const db = { query: sinon.stub().resolves([[]]) };
  const referenceProvider = {
    estimate: sinon.stub().resolves({
      averagePrice: 100,
      minPrice: 80,
      maxPrice: 120,
      source: "test-reference",
    }),
  };
  const slab = createIntake({ status: "ready" });
  const result = await createPriceEstimationService({
    db,
    referenceProvider,
  }).estimatePrice(slab);

  assert.equal(result.mode, "configured_provider");
  assert.equal(result.source, "test-reference");
  assert.equal(result.fallback, false);
  assert.equal(result.sample_size, 0);
  sinon.assert.calledOnceWithExactly(referenceProvider.estimate, {
    title: slab.title,
    set_name: slab.set_name,
    grading_company: slab.grading_company,
    grade: slab.grade,
  });
});

test("GET slab intakes validates owner and applies a prepared status filter", async () => {
  const query = sinon.stub().resolves([[createIntake()]]);
  const controller = createController(query);
  const res = createResponse();
  await controller.list(
    { query: { owner_id: "3", status: "awaiting_confirmation" } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.length, 1);
  assert.match(query.firstCall.args[0], /owner_id = \? AND status = \?/);
  assert.deepEqual(query.firstCall.args[1], [3, "awaiting_confirmation"]);
});

test("POST slab intake creates a draft after validating its owner", async () => {
  const query = sinon.stub();
  query.onFirstCall().resolves([[{ id: 3 }]]);
  query.onSecondCall().resolves([{ insertId: 8 }]);
  const controller = createController(query);
  const res = createResponse();
  await controller.create(
    {
      body: {
        owner_id: "3",
        title: " Charizard ",
        set_name: " Base Set ",
        grading_company: "psa",
        grade: "9",
      },
    },
    res,
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.status, "to_photograph");
  assert.equal(res.payload.grading_company, "PSA");
  assert.deepEqual(query.secondCall.args[1], [3, "Charizard", "Base Set", "PSA", 9]);
});

test("photo upload stores recognition as unconfirmed and removes the new file on database failure", async () => {
  const query = sinon.stub();
  query.onFirstCall().resolves([[createIntake({ photo_url: null })]]);
  query.onSecondCall().resolves([{ affectedRows: 1 }]);
  const controller = createController(query);
  const res = createResponse();
  await controller.uploadPhoto(
    {
      params: { id: "8" },
      body: { owner_id: "3", ocr_text: "PSA Cert 12345678" },
      file: { path: "C:\\uploads\\new.jpg", filename: "new.jpg" },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.status, "awaiting_confirmation");
  assert.equal(res.payload.requires_confirmation, true);
  assert.equal(query.secondCall.args[1][1], "12345678");
  assert.equal(query.secondCall.args[1][2], 8);

  const removeUpload = sinon.stub().resolves();
  const failedQuery = sinon.stub().rejects(new Error("database unavailable"));
  const failedController = createController(failedQuery, { removeUpload });
  const failedRes = createResponse();
  const errorLogStub = sinon.stub(console, "error");
  try {
    await failedController.uploadPhoto(
      {
        params: { id: "8" },
        body: { owner_id: "3" },
        file: { path: "C:\\uploads\\failed.jpg", filename: "failed.jpg" },
      },
      failedRes,
    );
    assert.equal(failedRes.statusCode, 500);
    sinon.assert.calledOnceWithExactly(removeUpload, "C:\\uploads\\failed.jpg");
  } finally {
    errorLogStub.restore();
  }
});

test("certificate confirmation and price endpoint require an owned, ready intake", async () => {
  const query = sinon.stub();
  query.onCall(0).resolves([[createIntake()]]);
  query.onCall(1).resolves([[]]);
  query.onCall(2).resolves([[]]);
  query.onCall(3).resolves([{ affectedRows: 1 }]);
  query.onCall(4).resolves([[createIntake({ status: "ready", cert_number: "87654321" })]]);
  const estimator = {
    estimatePrice: sinon.stub().resolves({
      averagePrice: null,
      minPrice: null,
      maxPrice: null,
      currency: "EUR",
      source: "unavailable",
      mode: "insufficient_data",
      sampleCount: 0,
    }),
  };
  const controller = createController(query, {
    priceEstimationService: estimator,
  });

  const confirmRes = createResponse();
  await controller.confirmCertificate(
    {
      params: { id: "8" },
      body: { owner_id: "3", cert_number: "87654321" },
    },
    confirmRes,
  );
  assert.equal(confirmRes.statusCode, 200);
  assert.equal(confirmRes.payload.status, "ready");
  assert.equal(confirmRes.payload.cert_source, "manual");
  assert.deepEqual(query.getCall(3).args[1], ["87654321", 8, 3]);

  const estimateRes = createResponse();
  await controller.estimate({ params: { id: "8" }, query: { owner_id: "3" } }, estimateRes);
  assert.equal(estimateRes.statusCode, 200);
  assert.equal(estimateRes.payload.mode, "insufficient_data");
  sinon.assert.calledOnce(estimator.estimatePrice);
});

for (const [status, description] of [
  ["in_collection", "collezione"],
  ["available", "vetrina"],
]) {
  test(`POST slab publish promuove la slab pronta in ${description}`, async () => {
    const connection = createPublishConnection(
      createIntake({ status: "ready", cert_number: "12345678" }),
    );
    const estimatePrice = sinon.stub().resolves({ averagePrice: 104.5 });
    const query = sinon.stub();
    const controller = createController(query, {
      db: {
        query,
        getConnection: sinon.stub().resolves(connection),
      },
      priceEstimationService: { estimatePrice },
    });
    const res = createResponse();
    await controller.publish(
      {
        params: { id: "8" },
        body: {
          owner_id: "3",
          status,
          ...(status === "available" ? { estimated_value: "125.00" } : {}),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.status, status);
    assert.equal(res.payload.image_url, "/uploads/slabs/photo.jpg");
    assert.equal(res.payload.cert_number, "12345678");
    assert.equal(res.payload.estimated_value, status === "available" ? 125 : 104.5);
    assert.equal(connection.query.getCall(1).args[1][5], "12345678");
    assert.equal(
      connection.query.getCall(1).args[1][6],
      status === "available" ? 125 : 104.5,
    );
    assert.equal(connection.query.getCall(1).args[1][7], "/uploads/slabs/photo.jpg");
    assert.equal(connection.query.getCall(1).args[1][8], status);
    assert.match(connection.query.getCall(1).args[0], /INSERT INTO products/);
    assert.match(connection.query.getCall(2).args[0], /status = 'published'/);
    sinon.assert.calledOnce(connection.commit);
    sinon.assert.notCalled(connection.rollback);
    sinon.assert.calledOnce(connection.release);
    if (status === "in_collection") {
      sinon.assert.calledOnce(estimatePrice);
    } else {
      sinon.assert.notCalled(estimatePrice);
    }
  });
}

test("POST slab publish rifiuta intake non pronto senza creare un prodotto", async () => {
  const connection = createPublishConnection(
    createIntake({ status: "awaiting_confirmation" }),
  );
  const controller = createController(sinon.stub(), {
    db: {
      query: sinon.stub(),
      getConnection: sinon.stub().resolves(connection),
    },
  });
  const res = createResponse();
  await controller.publish(
    {
      params: { id: "8" },
      body: { owner_id: "3", status: "available", estimated_value: 100 },
    },
    res,
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.status, "awaiting_confirmation");
  assert.equal(connection.query.callCount, 1);
  sinon.assert.calledOnce(connection.rollback);
  sinon.assert.notCalled(connection.commit);
  sinon.assert.calledOnce(connection.release);
});
