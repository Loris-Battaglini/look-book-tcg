import {
  currencyFormatter,
  makeElement,
  renderEmpty,
  requestApi,
  requiredId,
  showLocalError,
  showResponse,
  statusLabels,
} from "./ui.js";

const userList = document.getElementById("userList");
const productList = document.getElementById("productList");
const collectionList = document.getElementById("collectionList");
const userEditorSelect = document.getElementById("editUserId");
let currentUsers = [];

function setUserFeedback(message, isSuccess = false) {
  const feedback = document.getElementById("userManagementFeedback");
  feedback.textContent = message;
  feedback.className = `footnote user-management-feedback ${
    isSuccess ? "feedback-success" : "feedback-error"
  }`;
}

function fillUserEditor(user) {
  document.getElementById("editUserFirstName").value = user.first_name || "";
  document.getElementById("editUserLastName").value = user.last_name || "";
}

function renderUsers(users) {
  currentUsers = Array.isArray(users) ? users : [];
  const selectedId = userEditorSelect.value;
  const options = [makeElement("option", "", "Seleziona un utente")];
  options[0].value = "";
  for (const user of currentUsers) {
    const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
    const option = makeElement(
      "option",
      "",
      `${name || user.username || "Utente"} (@${user.username}) · #${user.id}`,
    );
    option.value = String(user.id);
    options.push(option);
  }
  userEditorSelect.replaceChildren(...options);
  if (currentUsers.some((user) => String(user.id) === selectedId)) {
    userEditorSelect.value = selectedId;
  }

  document.getElementById("userCount").textContent = String(users.length);
  if (!users.length) {
    renderEmpty(userList, "Nessun utente trovato.");
    return;
  }

  const rows = users.map((user) => {
    const row = makeElement("div", "user-row");
    const details = makeElement("div");
    const fullName = [user.first_name, user.last_name]
      .filter(Boolean)
      .join(" ");
    details.append(
      makeElement("div", "user-name", fullName || user.username || "Utente"),
      makeElement(
        "div",
        "user-email",
        `${user.username ? `@${user.username}` : ""}${
          user.email ? ` · ${user.email}` : ""
        }`,
      ),
      makeElement(
        "span",
        "wallet-balance",
        Number.isFinite(Number(user.wallet_balance))
          ? `Wallet ${currencyFormatter.format(Number(user.wallet_balance))}`
          : "Saldo non disponibile",
      ),
    );
    row.append(details, makeElement("span", "id-chip", `#${user.id}`));
    return row;
  });
  userList.replaceChildren(...rows);
}

async function refreshUsers(selectedUserId) {
  const result = await requestApi("/api/users", { displayResponse: false });
  if (!result?.ok) {
    showResponse(
      "Aggiornamento utenti non riuscito",
      result?.payload ?? { error: "Richiesta non riuscita" },
      false,
    );
    return false;
  }

  renderUsers(Array.isArray(result.payload) ? result.payload : []);
  if (selectedUserId !== undefined) {
    userEditorSelect.value = String(selectedUserId);
    const selectedUser = currentUsers.find(
      (user) => String(user.id) === userEditorSelect.value,
    );
    if (selectedUser) fillUserEditor(selectedUser);
  }
  return true;
}

function describeUserRequestError(result) {
  const label =
    result.status === 400
      ? "Dati non validi (400)"
      : result.status === 409
        ? "Conflitto (409)"
        : `Errore HTTP ${result.status}`;
  const detail =
    result.payload &&
    typeof result.payload === "object" &&
    !Array.isArray(result.payload)
      ? result.payload.error
      : null;
  return `${label}: ${detail || "La richiesta non è stata completata."}`;
}

async function saveUser(method, body, selectedUserId) {
  const url =
    method === "POST" ? "/api/users" : `/api/users/${selectedUserId}`;
  const result = await requestApi(url, { method, body });
  if (!result) {
    setUserFeedback("Errore di rete: l'utente non è stato salvato.");
    return false;
  }
  if (!result.ok) {
    setUserFeedback(describeUserRequestError(result));
    return false;
  }

  const updatedUserId =
    method === "POST" ? result.payload?.id : selectedUserId;
  const refreshed = await refreshUsers(updatedUserId);
  if (!refreshed) {
    setUserFeedback(
      "Utente salvato, ma non è stato possibile aggiornare la lista utenti.",
    );
    return false;
  }

  setUserFeedback(
    method === "POST"
      ? "Utente creato e lista aggiornata."
      : "Dati anagrafici aggiornati e lista aggiornata.",
    true,
  );
  return true;
}

function renderProducts(products) {
  const activeProducts = products.filter(
    (product) => product.status !== "donated",
  );
  document.getElementById("productCount").textContent = String(
    activeProducts.length,
  );
  if (!activeProducts.length) {
    renderEmpty(productList, "Nessuna carta disponibile in vetrina.");
    return;
  }

  const cards = activeProducts.map((product) => {
    const card = makeElement("article", "product-card");
    const top = makeElement("div", "product-topline");
    const title = makeElement(
      "h4",
      "product-title",
      product.title || "Carta senza titolo",
    );
    const status = [
      "available",
      "in_negotiation",
      "in_collection",
      "completed",
      "donated",
      "expired",
    ].includes(product.status)
      ? product.status
      : "";
    const statusBadge = makeElement(
      "span",
      `badge ${status ? `status-${status}` : ""}`,
      statusLabels[product.status] ||
        product.status ||
        "Stato non disponibile",
    );
    top.append(title, statusBadge);

    const details = makeElement("div", "product-details");
    const grading = [
      product.grading_company,
      product.grade !== undefined && product.grade !== null
        ? `Grade ${product.grade}`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    if (grading) {
      details.append(makeElement("span", "grade-chip", grading));
    }
    if (product.cert_number) {
      details.append(
        makeElement("span", "badge", `Cert. ${product.cert_number}`),
      );
    }
    if (product.set_name) {
      details.append(makeElement("span", "badge", product.set_name));
    }

    const bottom = makeElement("div", "product-bottomline");
    bottom.append(
      makeElement(
        "span",
        "meta-line",
        `ID #${product.id} · ${product.owner_username || `owner ${product.owner_id}`}`,
      ),
      makeElement(
        "span",
        "meta-line",
        product.estimated_value !== undefined
          ? `€ ${product.estimated_value}`
          : "",
      ),
    );
    const imageUrl =
      product.image_url ||
      (Array.isArray(product.photos) ? product.photos[0] : null);
    if (imageUrl) {
      const image = makeElement("img", "product-image");
      image.src = imageUrl;
      image.alt = `Foto ${product.title || "carta"}`;
      card.append(image);
    }
    card.append(top, details, bottom);
    return card;
  });
  productList.replaceChildren(...cards);
}

function renderCollections(products, users) {
  const collectionProducts = products.filter(
    (product) => product.status === "in_collection",
  );
  document.getElementById("collectionCount").textContent = String(
    collectionProducts.length,
  );
  const collections = users
    .map((user) => ({
      user,
      products: collectionProducts.filter(
        (product) => Number(product.owner_id) === Number(user.id),
      ),
    }))
    .filter((collection) => collection.products.length > 0);

  if (!collections.length) {
    renderEmpty(
      collectionList,
      "Nessuna carta in collezione per gli utenti caricati.",
    );
    return;
  }

  const groups = collections.map(({ user, products: userProducts }) => {
    const group = makeElement("section", "collection-owner");
    group.append(
      makeElement(
        "div",
        "collection-owner-heading",
        `${user.username || "Utente"} · #${user.id}`,
      ),
    );

    for (const product of userProducts) {
      const card = makeElement("div", "collection-card");
      const info = makeElement("div", "collection-card-info");
      const title = product.title || "Carta senza titolo";
      const grading = [
        product.grading_company,
        product.grade !== undefined && product.grade !== null
          ? `Grade ${product.grade}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
      info.append(
        makeElement("div", "collection-card-title", `#${product.id} · ${title}`),
        makeElement(
          "div",
          "collection-card-meta",
          grading || "Gradazione non disponibile",
        ),
      );

      const button = makeElement("button", "secondary", "Metti in vetrina");
      button.type = "button";
      button.dataset.productId = String(product.id);
      button.dataset.ownerId = String(user.id);
      button.setAttribute(
        "aria-label",
        `Metti in vetrina ${title} (#${product.id})`,
      );
      card.append(info, button);
      group.append(card);
    }

    return group;
  });
  collectionList.replaceChildren(...groups);
}

async function refreshCollections(users) {
  const result = await requestApi("/api/products?status=in_collection", {
    displayResponse: false,
  });
  if (!result?.ok) {
    showResponse(
      "Aggiornamento collezioni non riuscito",
      result?.payload ?? { error: "Richiesta non riuscita" },
      false,
    );
    return;
  }

  renderCollections(
    Array.isArray(result.payload) ? result.payload : [],
    users,
  );
}

export async function refreshCatalog() {
  const [usersResult, productsResult, collectionsResult] = await Promise.all([
    requestApi("/api/users", { displayResponse: false }),
    requestApi("/api/products", { displayResponse: false }),
    requestApi("/api/products?status=in_collection", {
      displayResponse: false,
    }),
  ]);

  if (!usersResult?.ok || !productsResult?.ok || !collectionsResult?.ok) {
    const failedEndpoint = !usersResult?.ok
      ? "/api/users"
      : !productsResult?.ok
        ? "/api/products"
        : "/api/products?status=in_collection";
    const failedResult = !usersResult?.ok
      ? usersResult
      : !productsResult?.ok
        ? productsResult
        : collectionsResult;
    showResponse(
      `Aggiornamento ${failedEndpoint} non riuscito`,
      failedResult?.payload ?? { error: "Richiesta non riuscita" },
      false,
    );
    return;
  }

  renderUsers(Array.isArray(usersResult.payload) ? usersResult.payload : []);
  renderProducts(
    Array.isArray(productsResult.payload) ? productsResult.payload : [],
  );
  renderCollections(
    Array.isArray(collectionsResult.payload)
      ? collectionsResult.payload
      : [],
    Array.isArray(usersResult.payload) ? usersResult.payload : [],
  );
}



export function initializeCatalog() {
  userEditorSelect.addEventListener("change", () => {
    const selectedUser = currentUsers.find(
      (user) => String(user.id) === userEditorSelect.value,
    );
    if (selectedUser) fillUserEditor(selectedUser);
  });

  document
    .getElementById("createUserForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const body = {
        first_name:
          document.getElementById("newUserFirstName").value.trim() || null,
        last_name:
          document.getElementById("newUserLastName").value.trim() || null,
        username: document.getElementById("newUsername").value.trim(),
        email: document.getElementById("newUserEmail").value.trim(),
      };
      if (await saveUser("POST", body)) {
        document.getElementById("createUserForm").reset();
      }
    });

  document
    .getElementById("editUserForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const userId = requiredId(userEditorSelect.value, "ID utente");
        await saveUser(
          "PATCH",
          {
            first_name:
              document.getElementById("editUserFirstName").value.trim() || null,
            last_name:
              document.getElementById("editUserLastName").value.trim() || null,
          },
          userId,
        );
      } catch (error) {
        setUserFeedback(error.message);
        showLocalError(error);
      }
    });

  document.getElementById("loadUsers").addEventListener("click", async () => {
    const result = await requestApi("/api/users");
    if (result?.ok) {
      const users = Array.isArray(result.payload) ? result.payload : [];
      renderUsers(users);
      await refreshCollections(users);
    }
  });

  document
    .getElementById("loadProducts")
    .addEventListener("click", async () => {
      const result = await requestApi("/api/products");
      if (result?.ok) {
        renderProducts(Array.isArray(result.payload) ? result.payload : []);
      }
    });

  document
    .getElementById("productFilterForm")
    .addEventListener("submit", async (event) => {
      event.preventDefault();
      const params = new URLSearchParams();
      const gradingCompany = document
        .getElementById("filterGradingCompany")
        .value.trim();
      const grade = document.getElementById("filterGrade").value.trim();
      if (gradingCompany) params.set("grading_company", gradingCompany);
      if (grade) params.set("grade", grade);

      const query = params.toString();
      const result = await requestApi(
        `/api/products${query ? `?${query}` : ""}`,
      );
      if (result?.ok) {
        renderProducts(Array.isArray(result.payload) ? result.payload : []);
      }
    });

  document
    .getElementById("clearProductFilters")
    .addEventListener("click", () => {
      document.getElementById("productFilterForm").reset();
    });


  collectionList.addEventListener("click", async (event) => {
    const button =
      event.target instanceof Element
        ? event.target.closest("button[data-product-id]")
        : null;
    if (!button) return;

    button.disabled = true;
    try {
      const productId = requiredId(button.dataset.productId, "ID carta");
      const ownerId = requiredId(button.dataset.ownerId, "ID proprietario");
      const result = await requestApi(
        `/api/products/${productId}/status`,
        {
          method: "PATCH",
          body: { status: "available", owner_id: ownerId },
        },
      );
      if (result?.ok) await refreshCatalog();
    } catch (error) {
      showLocalError(error);
    } finally {
      button.disabled = false;
    }
  });


}
