import {
  currencyFormatter,
  makeElement,
  renderEmpty,
  requestApi,
  requiredId,
  showLocalError,
  statusLabels,
} from "./ui.js";
import { refreshCatalog } from "./catalog.js";

function renderSlabIntakes(intakes) {
  document.getElementById("slabCount").textContent = String(intakes.length);
  const container = document.getElementById("slabIntakeList");
  if (!intakes.length) {
    renderEmpty(container, "Nessuna bozza slab trovata per questo proprietario.");
    return;
  }

  const cards = intakes.map((intake) => {
    const card = makeElement("article", "slab-intake-card");
    card.dataset.slabId = String(intake.id);
    card.dataset.ownerId = String(intake.owner_id);
    const heading = makeElement("div", "product-topline");
    heading.append(
      makeElement("strong", "product-title", intake.title || "Slab senza titolo"),
      makeElement(
        "span",
        `badge status-${intake.status}`,
        statusLabels[intake.status] || intake.status,
      ),
    );
    card.append(heading);
    card.append(
      makeElement(
        "div",
        "meta-line",
        `#${intake.id} · ${intake.grading_company} ${intake.grade}` +
          (intake.set_name ? ` · ${intake.set_name}` : ""),
      ),
    );

    if (intake.photo_url) {
      const image = makeElement("img", "slab-intake-photo");
      image.src = intake.photo_url;
      image.alt = `Foto slab ${intake.title || intake.id}`;
      card.append(image);
    }
    if (intake.recognized_cert_number) {
      card.append(
        makeElement(
          "div",
          "meta-line",
          `Codice rilevato: ${intake.recognized_cert_number}`,
        ),
      );
    }
    if (intake.cert_number) {
      card.append(
        makeElement("div", "meta-line", `Codice confermato: ${intake.cert_number}`),
      );
    }

    const actions = makeElement("div", "form-actions");
    const actionItems = [];
    if (intake.status !== "published") {
      const photoField = makeElement("div", "field");
      const photoLabel = makeElement(
        "label",
        "",
        "Foto slab (JPEG, PNG o WebP; max 5 MB)",
      );
      const photoInput = makeElement("input");
      photoInput.type = "file";
      photoInput.accept = "image/*";
      photoInput.dataset.slabPhoto = "true";
      photoLabel.append(photoInput);
      photoField.append(photoLabel);
      card.append(photoField);
      actionItems.push(["upload", "Carica foto"]);
    }
    if (intake.status === "awaiting_confirmation") {
      const certificateField = makeElement("div", "field");
      const certificateLabel = makeElement(
        "label",
        "",
        "Conferma o inserisci il certificato",
      );
      const certificateInput = makeElement("input");
      certificateInput.type = "text";
      certificateInput.maxLength = 50;
      certificateInput.value =
        intake.cert_number || intake.recognized_cert_number || "";
      certificateInput.placeholder = "Codice certificato";
      certificateInput.dataset.slabCertificate = "true";
      certificateLabel.append(certificateInput);
      certificateField.append(certificateLabel);
      card.append(certificateField);
      actionItems.push(["confirm", "Conferma codice"]);
    }
    if (intake.status === "ready") {
      const priceField = makeElement("div", "field");
      const priceLabel = makeElement(
        "label",
        "",
        "Prezzo scelto (vuoto = usa la stima)",
      );
      const priceInput = makeElement("input");
      priceInput.type = "number";
      priceInput.min = "0.01";
      priceInput.max = "99999999.99";
      priceInput.step = "0.01";
      priceInput.placeholder = "Es. 125.00";
      priceInput.dataset.slabPrice = "true";
      priceLabel.append(priceInput);
      priceField.append(priceLabel);
      card.append(priceField);
      actionItems.push(
        ["estimate", "Stima prezzo"],
        ["publish", "Pubblica in Collezione", "in_collection"],
        ["publish", "Pubblica in Vetrina", "available"],
      );
    }
    for (const [action, label, productStatus] of actionItems) {
      const button = makeElement("button", "secondary", label);
      button.type = "button";
      button.dataset.slabAction = action;
      if (productStatus) button.dataset.productStatus = productStatus;
      actions.append(button);
    }
    card.append(actions);
    const estimate = makeElement("div", "slab-estimate");
    estimate.hidden = true;
    card.append(estimate);
    return card;
  });
  container.replaceChildren(...cards);
}

async function refreshSlabs(displayResponse = true, resetStatus = false) {
  const ownerValue = document.getElementById("slabOwnerId").value.trim();
  if (!ownerValue) return;
  try {
    const ownerId = requiredId(ownerValue, "ID proprietario");
    const params = new URLSearchParams({ owner_id: String(ownerId) });
    const statusFilter = document.getElementById("slabStatusFilter");
    if (resetStatus) statusFilter.value = "";
    const status = statusFilter.value;
    if (status) params.set("status", status);
    const result = await requestApi(`/api/slabs?${params}`, {
      displayResponse,
    });
    if (result?.ok) {
      renderSlabIntakes(Array.isArray(result.payload) ? result.payload : []);
    }
  } catch (error) {
    showLocalError(error);
  }
}



export function initializeSlabs() {
  document
    .getElementById("slabFilterForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      await refreshSlabs(false, true);
    });

  document
    .getElementById("createSlabForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const ownerId = requiredId(
          document.getElementById("slabOwnerId").value,
          "ID proprietario",
        );
        const result = await requestApi("/api/slabs", {
          method: "POST",
          body: {
            owner_id: ownerId,
            title: document.getElementById("slabTitle").value.trim(),
            set_name: document.getElementById("slabSetName").value.trim(),
            grading_company: document
              .getElementById("slabGradingCompany")
              .value.trim(),
            grade: Number(document.getElementById("slabGrade").value),
          },
        });
        if (result?.ok) {
          document.getElementById("createSlabForm").reset();
          await refreshSlabs();
        }
      } catch (error) {
        showLocalError(error);
      }
    });

  document
    .getElementById("slabIntakeList")
    .addEventListener("click", async (event) => {
      const button =
        event.target instanceof Element
          ? event.target.closest("button[data-slab-action]")
          : null;
      if (!button) return;
      const card = button.closest("[data-slab-id]");
      if (!card) return;

      button.disabled = true;
      try {
        const slabId = requiredId(card.dataset.slabId, "ID slab");
        const ownerId = requiredId(card.dataset.ownerId, "ID proprietario");
        if (button.dataset.slabAction === "upload") {
          const fileInput = card.querySelector("input[data-slab-photo]");
          const file = fileInput.files?.[0];
          if (!file) throw new Error("Seleziona prima una foto della slab.");
          if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
            throw new Error("Usa una foto JPEG, PNG o WebP.");
          }
          const formData = new FormData();
          formData.append("owner_id", String(ownerId));
          formData.append("photo", file);
          const result = await requestApi(`/api/slabs/${slabId}/photo`, {
            method: "POST",
            formData,
          });
          if (result?.ok) await refreshSlabs(false, true);
          return;
        }
        if (button.dataset.slabAction === "confirm") {
          const certNumber = card
            .querySelector("input[data-slab-certificate]")
            .value.trim();
          const result = await requestApi(`/api/slabs/${slabId}/confirm`, {
            method: "PATCH",
            body: { owner_id: ownerId, cert_number: certNumber },
          });
          if (result?.ok) await refreshSlabs(false, true);
          return;
        }
        if (button.dataset.slabAction === "estimate") {
          const params = new URLSearchParams({ owner_id: String(ownerId) });
          const result = await requestApi(
            `/api/slabs/${slabId}/estimate?${params}`,
          );
          if (result?.ok) {
            const estimate = card.querySelector(".slab-estimate");
            const payload = result.payload;
            const averagePrice =
              payload.averagePrice ??
              payload.average_price ??
              payload.estimated_price ??
              payload.estimatedPrice;
            const numericAveragePrice =
              averagePrice === null || averagePrice === undefined
                ? NaN
                : Number(averagePrice);
            const minPrice = payload.minPrice ?? payload.min_price;
            const maxPrice = payload.maxPrice ?? payload.max_price;
            const sampleSize = payload.sample_size ?? payload.sampleCount ?? 0;
            const isFallback = payload.fallback === true;
            const estimateKind = isFallback
              ? "Fallback/riferimento interno (non media di mercato)"
              : payload.source === "internal_completed_sales"
                ? "Media da vendite concluse"
                : "Stima da provider configurato";
            const estimateDetails = [
              Number.isFinite(numericAveragePrice)
                ? `Prezzo medio ${currencyFormatter.format(numericAveragePrice)}`
                : "Prezzo non disponibile",
              minPrice != null && maxPrice != null
                ? `range ${currencyFormatter.format(Number(minPrice))}–${currencyFormatter.format(Number(maxPrice))}`
                : null,
              `Fonte: ${payload.source || "non specificata"}`,
              `Campioni: ${sampleSize}`,
              `Metodo: ${estimateKind}`,
              payload.formula ? `Formula: ${payload.formula}` : null,
              payload.message || null,
            ].filter(Boolean);
            estimate.textContent = estimateDetails.join(" · ");
            estimate.hidden = false;
            const priceInput = card.querySelector("input[data-slab-price]");
            if (
              priceInput &&
              !priceInput.value &&
              Number.isFinite(numericAveragePrice) &&
              numericAveragePrice > 0
            ) {
              priceInput.value = String(numericAveragePrice);
            }
          }
          return;
        }
        if (button.dataset.slabAction === "publish") {
          const estimatedValue = card
            .querySelector("input[data-slab-price]")
            .value.trim();
          const status = button.dataset.productStatus;
          if (!["available", "in_collection"].includes(status)) {
            throw new Error("Seleziona una destinazione valida.");
          }
          const body = {
            owner_id: ownerId,
            status,
          };
          if (estimatedValue) body.estimated_value = Number(estimatedValue);
          const result = await requestApi(`/api/slabs/${slabId}/publish`, {
            method: "POST",
            body,
          });
          if (result?.ok) {
            await refreshSlabs(false, true);
            await refreshCatalog();
          }
        }
      } catch (error) {
        showLocalError(error);
      } finally {
        button.disabled = false;
      }
    });


}
