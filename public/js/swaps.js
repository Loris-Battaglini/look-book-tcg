import { parseProductIds, requestApi, requiredId, showLocalError } from "./ui.js";
import { refreshCatalog } from "./catalog.js";

export function initializeSwaps() {
  document
    .getElementById("createSwapForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const receiverIdValue = document
          .getElementById("receiverId")
          .value.trim();
        const body = {
          proposer_id: requiredId(
            document.getElementById("proposerId").value,
            "ID proponente",
          ),
          offered_product_ids: parseProductIds(
            document.getElementById("offeredIds").value,
          ),
          requested_product_ids: parseProductIds(
            document.getElementById("requestedIds").value,
          ),
          cash_adjustment:
            Number(document.getElementById("cashAdjustment").value) || 0,
          message: document.getElementById("swapMessage").value,
        };
        if (receiverIdValue) {
          body.receiver_id = requiredId(receiverIdValue, "ID ricevente");
        }
        const result = await requestApi("/api/swaps", {
          method: "POST",
          body,
        });
        if (result?.ok) await refreshCatalog();
      } catch (error) {
        showLocalError(error);
      }
    });


  document
    .getElementById("listSwapsForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const date = document.getElementById("filterDate").value;
      const from = document.getElementById("filterFrom").value;
      const to = document.getElementById("filterTo").value;
      if (date && (from || to)) {
        showLocalError(
          new Error("Scegli una data singola oppure un intervallo, non entrambi."),
        );
        return;
      }
      if (from && to && from > to) {
        showLocalError(
          new Error("La data iniziale non può essere successiva alla data finale."),
        );
        return;
      }
      const params = new URLSearchParams();
      for (const id of ["filterProductId", "filterDate", "filterFrom", "filterTo"]) {
        const input = document.getElementById(id);
        if (input.value) params.set(input.name, input.value);
      }
      const query = params.toString();
      await requestApi(`/api/swaps${query ? `?${query}` : ""}`);
    });

  document
    .getElementById("clearFilters")
    .addEventListener("click", () => {
      document.getElementById("listSwapsForm").reset();
    });

  document
    .getElementById("swapDetailForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const id = requiredId(
          document.getElementById("detailSwapId").value,
          "ID scambio",
        );
        await requestApi(`/api/swaps/${id}`);
      } catch (error) {
        showLocalError(error);
      }
    });

  document
    .getElementById("updateSwapForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const id = requiredId(
          document.getElementById("actionSwapId").value,
          "ID scambio",
        );
        const responderId = requiredId(
          document.getElementById("responderId").value,
          "ID responder",
        );
        const selection = document.getElementById("swapAction").value;
        const result = await requestApi(`/api/swaps/${id}`, {
          method: "PATCH",
          body: {
            responder_id: responderId,
            action: selection === "accepted" ? "accept" : "reject",
          },
        });
        if (result?.ok) await refreshCatalog();
      } catch (error) {
        showLocalError(error);
      }
    });

  document.getElementById("deleteSwap").addEventListener("click", async () => {
    try {
      const id = requiredId(
        document.getElementById("actionSwapId").value,
        "ID scambio",
      );
      const requesterId = requiredId(
        document.getElementById("deleteRequesterId").value,
        "ID utente / proponente",
      );
      if (!window.confirm(`Eliminare la proposta di scambio #${id}?`)) {
        return;
      }
      const query = new URLSearchParams({ user_id: String(requesterId) });
      const result = await requestApi(`/api/swaps/${id}?${query}`, {
        method: "DELETE",
      });
      if (result?.ok) await refreshCatalog();
    } catch (error) {
      showLocalError(error);
    }
  });

}
