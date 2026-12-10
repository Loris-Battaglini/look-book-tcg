function toPositivePrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) return null;
  const rounded = Math.round((price + Number.EPSILON) * 100) / 100;
  return rounded > 0 ? rounded : null;
}

function normalizeCharacteristics(item = {}) {
  const title = String(item.title ?? item.card_title ?? item.name ?? "").trim();
  const setName = String(item.set_name ?? item.set ?? "").trim() || null;
  const gradingCompany = String(
    item.grading_company ?? item.gradingCompany ?? item.grade_company ?? "",
  )
    .trim()
    .toUpperCase();
  const grade = Number(item.grade ?? item.grading_grade);

  if (!title || !gradingCompany || !Number.isFinite(grade) || grade <= 0 || grade > 10) {
    throw new TypeError(
      "Servono titolo, grading_company e grade valido per stimare il prezzo",
    );
  }
  return { title, set_name: setName, grading_company: gradingCompany, grade };
}

function buildResult(average, minimum, maximum, characteristics, options) {
  const averagePrice = toPositivePrice(average);
  const minPrice = toPositivePrice(minimum);
  const maxPrice = toPositivePrice(maximum);
  if (
    averagePrice === null ||
    minPrice === null ||
    maxPrice === null ||
    minPrice > averagePrice ||
    averagePrice > maxPrice
  ) {
    throw new TypeError("Il provider prezzo ha restituito una stima non valida");
  }

  const {
    source,
    mode,
    fallback = false,
    sampleSize = 0,
    formula,
    message,
    currency = "EUR",
  } = options;
  return {
    averagePrice,
    average_price: averagePrice,
    estimatedPrice: averagePrice,
    estimated_price: averagePrice,
    minPrice,
    min_price: minPrice,
    maxPrice,
    max_price: maxPrice,
    currency,
    source,
    mode,
    fallback,
    sampleCount: sampleSize,
    sample_size: sampleSize,
    formula,
    characteristics,
    ...(message ? { message } : {}),
  };
}

function averagePrices(values, characteristics, options) {
  const prices = values.map(toPositivePrice).filter((price) => price !== null);
  if (!prices.length) return null;
  const average = Math.round(
    (prices.reduce((sum, price) => sum + price, 0) / prices.length +
      Number.EPSILON) *
      100,
  ) / 100;
  return buildResult(
    average,
    Math.min(...prices),
    Math.max(...prices),
    characteristics,
    { ...options, sampleSize: prices.length },
  );
}

function normalizeProviderEstimate(estimate) {
  if (!estimate || typeof estimate !== "object") return null;
  return {
    average: estimate.averagePrice ?? estimate.average_price ?? estimate.estimated_price,
    min: estimate.minPrice ?? estimate.min_price,
    max: estimate.maxPrice ?? estimate.max_price,
    sampleSize: estimate.sample_size ?? estimate.sampleCount ?? 0,
    currency: estimate.currency || "EUR",
    source: estimate.source || "configured_provider",
  };
}

function isSameProfile(record, characteristics) {
  return (
    String(record.grading_company).trim().toUpperCase() ===
      characteristics.grading_company &&
    Math.round(Number(record.grade) * 10) ===
      Math.round(characteristics.grade * 10)
  );
}

function adjustedPrice(record, characteristics, crossCompanyFactor) {
  const sampleGrade = Number(record.grade);
  if (!Number.isFinite(sampleGrade) || sampleGrade <= 0) return null;
  const gradeFactor = (characteristics.grade / sampleGrade) ** 2;
  const companyFactor =
    String(record.grading_company).trim().toUpperCase() ===
    characteristics.grading_company
      ? 1
      : crossCompanyFactor;
  return toPositivePrice(record.price * gradeFactor * companyFactor);
}

function estimateFromRecords(rows, characteristics, options) {
  const records = rows
    .map((row) => ({
      price: toPositivePrice(row.price),
      grade: row.grade,
      grading_company: row.grading_company,
    }))
    .filter((record) => record.price !== null);
  const exact = records.filter((record) => isSameProfile(record, characteristics));
  const similar = records.filter((record) => !isSameProfile(record, characteristics));
  const {
    source,
    priceField,
    minimumSamples,
    crossCompanyFactor,
    catalog = false,
  } = options;

  if (exact.length) {
    return averagePrices(exact.map((record) => record.price), characteristics, {
      source,
      mode: catalog
        ? "exact_catalog_reference"
        : exact.length >= minimumSamples
          ? "exact_historical_average"
          : "limited_exact_historical_average",
      fallback: catalog,
      formula: `sum(products.${priceField}) / sample_size`,
      message: catalog
        ? "Riferimento del catalogo interno, non media di vendite concluse."
        : exact.length < minimumSamples
          ? "Campione storico ridotto: interpretare la media con cautela."
          : undefined,
    });
  }

  const adjusted = similar
    .map((record) => adjustedPrice(record, characteristics, crossCompanyFactor))
    .filter((price) => price !== null);
  if (!adjusted.length) return null;
  return averagePrices(adjusted, characteristics, {
    source,
    mode: catalog
      ? "adjusted_catalog_fallback"
      : adjusted.length >= minimumSamples
        ? "adjusted_historical_average"
        : "limited_adjusted_historical_average",
    fallback: catalog,
    formula:
      `${priceField} * (target_grade / sample_grade)^2 * ` +
      `(same_grading_company ? 1 : ${crossCompanyFactor})`,
    message: catalog
      ? "Riferimento catalogo adattato, non media di vendite concluse."
      : adjusted.length < minimumSamples
        ? "Campione storico ridotto e prezzi adattati: stima orientativa."
        : undefined,
  });
}

function createPriceEstimationService({
  db,
  referenceProvider = null,
  minimumSamples = 3,
  fallbackBasePrice = 10,
  crossCompanyFactor = 0.9,
} = {}) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("È necessario un adapter database con query()");
  }
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new TypeError("minimumSamples deve essere un intero positivo");
  }
  if (!Number.isFinite(fallbackBasePrice) || fallbackBasePrice <= 0) {
    throw new TypeError("fallbackBasePrice deve essere un importo positivo");
  }
  if (
    !Number.isFinite(crossCompanyFactor) ||
    crossCompanyFactor <= 0 ||
    crossCompanyFactor > 1
  ) {
    throw new TypeError("crossCompanyFactor deve essere compreso tra 0 e 1");
  }

  async function estimatePrice(item, query = db.query.bind(db)) {
    const characteristics = normalizeCharacteristics(item);
    const matchParams = [characteristics.title, characteristics.set_name];
    const [sales] = await query(
      `SELECT final_value AS price, grade, grading_company
       FROM products
       WHERE status = 'completed'
         AND final_value IS NOT NULL
         AND final_value > 0
         AND grade > 0
         AND UPPER(TRIM(title)) = UPPER(?)
         AND set_name <=> ?
       ORDER BY completed_at DESC, id DESC
       LIMIT 100`,
      matchParams,
    );
    const historicalEstimate = estimateFromRecords(
      sales,
      characteristics,
      {
        source: "internal_completed_sales",
        priceField: "final_value",
        minimumSamples,
        crossCompanyFactor,
      },
    );
    if (historicalEstimate) return historicalEstimate;

    if (referenceProvider) {
      const provided = normalizeProviderEstimate(
        await referenceProvider.estimate(characteristics),
      );
      if (provided) {
        return buildResult(
          provided.average,
          provided.min,
          provided.max,
          characteristics,
          {
            source: provided.source,
            mode: "configured_provider",
            sampleSize: Number.isInteger(provided.sampleSize)
              ? Math.max(0, provided.sampleSize)
              : 0,
            currency: provided.currency,
            formula: "configured provider result",
          },
        );
      }
    }

    const [catalogRows] = await query(
      `SELECT estimated_value AS price, grade, grading_company
       FROM products
       WHERE estimated_value > 0
         AND grade > 0
         AND UPPER(TRIM(title)) = UPPER(?)
         AND set_name <=> ?
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
      matchParams,
    );
    const catalogEstimate = estimateFromRecords(
      catalogRows,
      characteristics,
      {
        source: "internal_catalog",
        priceField: "estimated_value",
        minimumSamples,
        crossCompanyFactor,
        catalog: true,
      },
    );
    if (catalogEstimate) return catalogEstimate;

    const fallbackPrice = Math.max(
      0.01,
      Math.round(
        (fallbackBasePrice * (characteristics.grade / 10) ** 2 +
          Number.EPSILON) *
          100,
      ) / 100,
    );
    return buildResult(
      fallbackPrice,
      fallbackPrice,
      fallbackPrice,
      characteristics,
      {
        source: "characteristic_fallback",
        mode: "heuristic_fallback",
        fallback: true,
        sampleSize: 0,
        formula:
          "max(0.01, round_to_cents(fallback_base_price * (grade / 10)^2))",
        message:
          `Valore euristico configurabile (base EUR ${fallbackBasePrice}), ` +
          "non rappresenta una media di mercato.",
      },
    );
  }

  return { estimatePrice };
}

module.exports = { createPriceEstimationService };
