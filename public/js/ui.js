const httpStatus = document.getElementById("httpStatus");
const responseBody = document.getElementById("responseBody");
const responseStateBadge = document.getElementById("responseStateBadge");

export const currencyFormatter = new Intl.NumberFormat("it-IT", {
  style: "currency",
  currency: "EUR",
});
export const statusLabels = {
  available: "Disponibile",
  in_negotiation: "In trattativa",
  in_collection: "In collezione",
  completed: "Completata",
  donated: "Donata",
  pending: "In attesa",
  awaiting_payment: "In attesa di pagamento",
  accepted: "Accettato",
  rejected: "Rifiutato",
  expired: "Scaduto",
  to_photograph: "Da fotografare",
  awaiting_confirmation: "Da confermare",
  ready: "Pronta",
  published: "Pubblicata",
};

export function showResponse(status, payload, isSuccess) {
  httpStatus.textContent = status;
  httpStatus.className = `http-status ${isSuccess ? "success" : "failure"}`;
  const responseStatus =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload.status
      : null;
  if (
    typeof responseStatus === "string" &&
    Object.prototype.hasOwnProperty.call(statusLabels, responseStatus)
  ) {
    responseStateBadge.textContent = statusLabels[responseStatus];
    responseStateBadge.className =
      `badge response-state-badge visible status-${responseStatus}`;
  } else {
    responseStateBadge.textContent = "";
    responseStateBadge.className = "badge response-state-badge";
  }
  responseBody.textContent =
    typeof payload === "string"
      ? payload
      : JSON.stringify(payload, null, 2) ?? "null";
}

export async function requestApi(url, options = {}) {
  const requestOptions = { method: options.method || "GET" };
  const displayResponse = options.displayResponse !== false;
  if (options.formData !== undefined) {
    requestOptions.body = options.formData;
  } else if (options.body !== undefined) {
    requestOptions.headers = { "Content-Type": "application/json" };
    requestOptions.body = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(url, requestOptions);
    const text = await response.text();
    let payload = text;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    } else {
      payload = null;
    }

    if (displayResponse) {
      showResponse(
        `HTTP ${response.status} ${response.statusText}`,
        payload,
        response.ok,
      );
    }
    return { ok: response.ok, status: response.status, payload };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Errore di rete";
    if (displayResponse) {
      showResponse("Errore di rete", { error: message }, false);
    }
    return null;
  }
}

export function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function renderEmpty(container, message) {
  container.replaceChildren(makeElement("div", "empty-state", message));
}

export function parseProductIds(value) {
  if (!value.trim()) return [];
  const values = value
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (values.some((id) => !Number.isInteger(id) || id <= 0)) {
    throw new Error("Inserisci ID prodotto interi e maggiori di zero.");
  }
  return [...new Set(values)];
}

export function requiredId(value, label) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Inserisci un ${label} valido.`);
  }
  return id;
}

export function showLocalError(error) {
  const message =
    error instanceof Error ? error.message : "Dati non validi.";
  showResponse("Validazione locale", { error: message }, false);
}
