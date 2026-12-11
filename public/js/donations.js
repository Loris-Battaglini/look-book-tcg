import {
  makeElement, renderEmpty, requestApi, requiredId, showLocalError, showResponse, statusLabels,
} from "./ui.js";
import { refreshCatalog } from "./catalog.js";

let partnerCharities = [];

function populateCharitySelect(select, placeholder) {
  const previousValue = select.value;
  const options = [makeElement("option", "", placeholder)];
  options[0].value = "";
  for (const charity of partnerCharities) {
    const option = makeElement(
      "option",
      "",
      charity.name || `Progetto #${charity.id}`,
    );
    option.value = String(charity.id);
    options.push(option);
  }
  select.replaceChildren(...options);
  if (partnerCharities.some((charity) => String(charity.id) === previousValue)) {
    select.value = previousValue;
  }
}

function renderCharities(charities) {
  document.getElementById("charityCount").textContent = String(
    charities.length,
  );
  const container = document.getElementById("charityList");
  if (!charities.length) {
    renderEmpty(container, "Nessuna iniziativa partner attiva trovata.");
    return;
  }

  const cards = charities.map((charity) => {
    const card = makeElement("article", "charity-card");
    card.append(
      makeElement("h4", "", charity.name || "Progetto partner"),
      makeElement(
        "p",
        "charity-mission",
        charity.mission || "Missione non specificata.",
      ),
    );
    if (charity.city) {
      card.append(makeElement("p", "donation-meta", charity.city));
    }
    return card;
  });
  container.replaceChildren(...cards);
}

async function refreshCharities(displayResponse = true) {
  const result = await requestApi("/api/charities", { displayResponse });
  if (!result?.ok) {
    if (!displayResponse) {
      showResponse(
        "Caricamento progetti partner non riuscito",
        result?.payload ?? { error: "Richiesta non riuscita" },
        false,
      );
    }
    return false;
  }

  partnerCharities = Array.isArray(result.payload) ? result.payload : [];
  renderCharities(partnerCharities);
  populateCharitySelect(
    document.getElementById("donationCharityId"),
    "Seleziona un progetto partner",
  );
  populateCharitySelect(
    document.getElementById("donationHistoryCharityId"),
    "Tutti i progetti",
  );
  return true;
}

function formatDonationDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value ? String(value) : "Data non disponibile";
  }
  return new Intl.DateTimeFormat("it-IT", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function renderDonationHistory(donations) {
  document.getElementById("donationCount").textContent = String(
    donations.length,
  );
  const container = document.getElementById("donationHistoryList");
  if (!donations.length) {
    renderEmpty(container, "Nessuna donazione trovata.");
    return;
  }

  const cards = donations.map((donation) => {
    const card = makeElement("article", "donation-card");
    const heading = makeElement("div", "donation-card-heading");
    heading.append(
      makeElement(
        "h4",
        "",
        donation.product_title || `Carta #${donation.product_id}`,
      ),
      makeElement(
        "span",
        "badge status-donated",
        statusLabels[donation.status] || "Donata",
      ),
    );
    const productDetails = [
      `Carta #${donation.product_id}`,
      donation.grading_company,
      donation.grade !== undefined && donation.grade !== null
        ? `Grade ${donation.grade}`
        : null,
      donation.cert_number ? `Cert. ${donation.cert_number}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    card.append(
      heading,
      makeElement(
        "p",
        "donation-meta",
        `Donatore: ${donation.donor_username || `utente #${donation.donor_id}`} · ` +
          `Progetto: ${donation.charity_name || `#${donation.charity_id}`}`,
      ),
      makeElement("p", "donation-meta", productDetails),
      makeElement(
        "p",
        "donation-meta",
        formatDonationDate(donation.created_at),
      ),
    );
    if (donation.dedication_note) {
      card.append(
        makeElement("p", "donation-note", `Dedica: ${donation.dedication_note}`),
      );
    }
    return card;
  });
  container.replaceChildren(...cards);
}

async function refreshDonationHistory(displayResponse = true) {
  const params = new URLSearchParams();
  const donorValue = document
    .getElementById("donationHistoryDonorId")
    .value.trim();
  const charityValue = document
    .getElementById("donationHistoryCharityId")
    .value.trim();
  try {
    if (donorValue) {
      params.set(
        "donor_id",
        String(requiredId(donorValue, "ID donatore")),
      );
    }
    if (charityValue) {
      params.set(
        "charity_id",
        String(requiredId(charityValue, "ID progetto partner")),
      );
    }
  } catch (error) {
    showLocalError(error);
    return false;
  }

  const query = params.toString();
  const result = await requestApi(
    `/api/donations${query ? `?${query}` : ""}`,
    { displayResponse },
  );
  if (!result?.ok) {
    if (!displayResponse) {
      showResponse(
        "Caricamento storico donazioni non riuscito",
        result?.payload ?? { error: "Richiesta non riuscita" },
        false,
      );
    }
    return false;
  }

  renderDonationHistory(Array.isArray(result.payload) ? result.payload : []);
  return true;
}

async function refreshDonationProducts(displayResponse = false) {
  const select = document.getElementById("donationProductId");
  const donorValue = document
    .getElementById("donationDonorId")
    .value.trim();
  if (!donorValue) {
    const option = makeElement("option", "", "Inserisci l'ID del donatore");
    option.value = "";
    select.replaceChildren(option);
    return false;
  }

  let donorId;
  try {
    donorId = requiredId(donorValue, "ID donatore");
  } catch (error) {
    const option = makeElement("option", "", "ID donatore non valido");
    option.value = "";
    select.replaceChildren(option);
    showLocalError(error);
    return false;
  }

  const ownerParams = new URLSearchParams({ owner_id: String(donorId) });
  const [catalogResult, collectionResult] = await Promise.all([
    requestApi(`/api/products?${ownerParams}`, { displayResponse }),
    requestApi(`/api/products?${ownerParams}&status=in_collection`, {
      displayResponse: false,
    }),
  ]);
  if (!catalogResult?.ok || !collectionResult?.ok) {
    const failedResult = !catalogResult?.ok
      ? catalogResult
      : collectionResult;
    showResponse(
      "Caricamento carte donabili non riuscito",
      failedResult?.payload ?? { error: "Richiesta non riuscita" },
      false,
    );
    return false;
  }

  const products = [
    ...(Array.isArray(catalogResult.payload) ? catalogResult.payload : []),
    ...(Array.isArray(collectionResult.payload)
      ? collectionResult.payload
      : []),
  ].filter(
    (product) =>
      Number(product.owner_id) === donorId &&
      ["available", "in_collection"].includes(product.status),
  );
  const previousProductId = select.value;
  const options = [
    makeElement(
      "option",
      "",
      products.length
        ? "Seleziona una carta donabile"
        : "Nessuna carta donabile trovata",
    ),
  ];
  options[0].value = "";
  for (const product of products) {
    const grade =
      product.grade !== undefined && product.grade !== null
        ? ` · grade ${product.grade}`
        : "";
    const option = makeElement(
      "option",
      "",
      `${product.title || "Carta senza titolo"} (#${product.id}) · ` +
        `${statusLabels[product.status] || product.status}${grade}`,
    );
    option.value = String(product.id);
    options.push(option);
  }
  select.replaceChildren(...options);
  if (products.some((product) => String(product.id) === previousProductId)) {
    select.value = previousProductId;
  }
  return true;
}



export function initializeDonations() {
  document
    .getElementById("loadCharities")
    .addEventListener("click", async () => {
      await refreshCharities();
    });

  document
    .getElementById("donationDonorId")
    .addEventListener("change", async () => {
      await refreshDonationProducts();
    });

  document
    .getElementById("loadDonationProducts")
    .addEventListener("click", async () => {
      await refreshDonationProducts(true);
    });

  document
    .getElementById("createDonationForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const donorId = requiredId(
          document.getElementById("donationDonorId").value,
          "ID donatore",
        );
        const productId = requiredId(
          document.getElementById("donationProductId").value,
          "ID carta",
        );
        const charityId = requiredId(
          document.getElementById("donationCharityId").value,
          "ID progetto partner",
        );
        const dedicationNote = document
          .getElementById("donationDedicationNote")
          .value.trim();
        const feedback = document.getElementById("donationFeedback");
        feedback.textContent = "Invio della donazione in corso...";
        feedback.className = "footnote";
        const result = await requestApi("/api/donations", {
          method: "POST",
          body: {
            donor_id: donorId,
            product_id: productId,
            charity_id: charityId,
            dedication_note: dedicationNote || null,
          },
        });
        if (result?.ok) {
          feedback.textContent =
            `Donazione registrata: la carta #${productId} è stata donata.`;
          feedback.className = "footnote feedback-success";
          document.getElementById("donationDedicationNote").value = "";
          await Promise.all([
            refreshDonationHistory(false),
            refreshDonationProducts(false),
            refreshCatalog(),
          ]);
        } else {
          const errorMessage =
            result?.payload &&
            typeof result.payload === "object" &&
            !Array.isArray(result.payload)
              ? result.payload.error
              : null;
          feedback.textContent =
            errorMessage ||
            "Donazione non completata. Controlla la risposta HTTP.";
          feedback.className = "footnote feedback-error";
        }
      } catch (error) {
        const feedback = document.getElementById("donationFeedback");
        feedback.textContent =
          error instanceof Error ? error.message : "Dati della donazione non validi.";
        feedback.className = "footnote feedback-error";
        showLocalError(error);
      }
    });

  document
    .getElementById("donationHistoryFilterForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      await refreshDonationHistory();
    });

  document
    .getElementById("clearDonationHistoryFilters")
    .addEventListener("click", async () => {
      document.getElementById("donationHistoryFilterForm").reset();
      await refreshDonationHistory();
    });


}
