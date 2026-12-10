function toPositivePrice(value) {
  const price = Number(value);
  return Number.isFinite(price) && price > 0
    ? Math.round(price * 100) / 100
    : null;
}

function summarizePrices(values, source, mode) {
  const prices = values.map(toPositivePrice).filter((price) => price !== null);
  const averagePrice =
    Math.round(
      (prices.reduce((total, price) => total + price, 0) / prices.length) * 100,
    ) / 100;

  return {
    averagePrice,
    minPrice: Math.min(...prices),
    maxPrice: Math.max(...prices),
    currency: "EUR",
    source,
    mode,
    sampleCount: prices.length,
  };
}

function normalizeProviderEstimate(estimate) {
  if (!estimate || typeof estimate !== "object") return null;

  const averagePrice = toPositivePrice(estimate.averagePrice);
  const minPrice = toPositivePrice(estimate.minPrice);
  const maxPrice = toPositivePrice(estimate.maxPrice);
  if (
    averagePrice === null ||
    minPrice === null ||
    maxPrice === null ||
    minPrice > averagePrice ||
    averagePrice > maxPrice
  ) {
    throw new TypeError("Il provider prezzo ha restituito una stima non valida");
  }

  return {
    averagePrice,
    minPrice,
    maxPrice,
    currency: estimate.currency || "EUR",
    source: estimate.source || "configured_provider",
    mode: "configured_provider",
    sampleCount: Number.isInteger(estimate.sampleCount)
      ? estimate.sampleCount
      : 0,
  };
}

function createPriceEstimationService({
  db,
  referenceProvider = null,
  minimumSamples = 3,
} = {}) {
  if (!db || typeof db.query !== "function") {
    throw new TypeError("È necessario un adapter database con query()");
  }
  if (!Number.isInteger(minimumSamples) || minimumSamples < 1) {
    throw new TypeError("minimumSamples deve essere un intero positivo");
  }

  async function estimatePrice(slab, query = db.query.bind(db)) {
    const conditions = [
      "status = 'completed'",
      "final_value IS NOT NULL",
      "final_value > 0",
      "grading_company = ?",
      "grade = ?",
    ];
    const params = [slab.grading_company, Number(slab.grade)];

    if (slab.title) {
      conditions.push("title = ?");
      params.push(slab.title);
    }
    if (slab.set_name) {
      conditions.push("set_name = ?");
      params.push(slab.set_name);
    }

    const [sales] = await query(
      `SELECT final_value
       FROM products
       WHERE ${conditions.join(" AND ")}
       ORDER BY completed_at DESC, id DESC
       LIMIT 30`,
      params,
    );
    const historicalPrices = sales
      .map((sale) => toPositivePrice(sale.final_value))
      .filter((price) => price !== null);

    if (historicalPrices.length >= minimumSamples) {
      return summarizePrices(
        historicalPrices,
        "internal_sales_history",
        "historical_average",
      );
    }

    if (referenceProvider) {
      const providerEstimate = normalizeProviderEstimate(
        await referenceProvider.estimate(slab),
      );
      if (providerEstimate) return providerEstimate;
    }

    if (slab.cert_number) {
      const [catalogRows] = await query(
        `SELECT estimated_value
         FROM products
         WHERE grading_company = ? AND cert_number = ?
         LIMIT 1`,
        [slab.grading_company, slab.cert_number],
      );
      const catalogValue = toPositivePrice(catalogRows[0]?.estimated_value);
      if (catalogValue !== null) {
        return summarizePrices(
          [catalogValue],
          "internal_catalog",
          "certificate_reference",
        );
      }
    }

    return {
      averagePrice: null,
      minPrice: null,
      maxPrice: null,
      currency: "EUR",
      source: "unavailable",
      mode: "insufficient_data",
      sampleCount: historicalPrices.length,
      message: "Dati insufficienti: inserisci una stima manuale o riprova più tardi.",
    };
  }

  return { estimatePrice };
}

module.exports = {
  createPriceEstimationService,
  normalizeProviderEstimate,
  summarizePrices,
  toPositivePrice,
};
