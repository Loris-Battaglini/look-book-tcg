# LookBook TCG

Applicazione web e API REST per il collezionismo di carte TCG gradate (slab). LookBook organizza profili e catalogo, facilita gli scambi tra collezionisti, presenta stime di prezzo con provenienza esplicita e include un flusso di donazione a progetti partner. La gestione dei certificati e le segnalazioni anti-fake supportano la catalogazione, ma non costituiscono una verifica esterna dell'autenticità.

## Funzionalità

- **Utenti e catalogo:** profili con username, email e saldo wallet; prodotti con titolo, set, ente e voto di gradazione, certificato, foto, valore stimato e stato.
- **Ciclo slab (`slab_intakes`):** creazione bozza, upload foto locale, riconoscimento OCR opzionale, conferma/correzione manuale del codice e pubblicazione transazionale in Collezione (`in_collection`) o Vetrina (`available`). Le bozze non sono prodotti scambiabili.
- **Stima trasparente:** usa lo storico interno dei prodotti completati (`final_value`) e le caratteristiche `title`, `set_name`, `grading_company` e `grade`; può adattare campioni affini, consultare un provider iniettato e ricorrere a un fallback euristico marcato esplicitamente. Non viene effettuato scraping né sono necessarie chiamate esterne.
- **Scambi:** proposte multi-carta, messaggio e conguaglio, transazioni atomiche, controlli di proprietà e anti-doppio-impegno. Le proposte `pending` scadono dopo 72 ore e le carte passano tra `available`, `in_negotiation` e `in_collection` secondo il flusso.
- **Donazioni e impatto sociale:** donazione di una slab a un progetto partner attivo, con dedica facoltativa; la transazione imposta il prodotto a `donated` e impedisce una seconda donazione dello stesso prodotto.

## Stack e requisiti

- Node.js 18 o superiore
- MySQL 8 o superiore
- Express 5, `mysql2/promise`, Multer
- Test con `node:test`, `node:assert/strict` e Sinon
- Facoltativo: Tesseract OCR installato localmente per il riconoscimento dalla foto

## Avvio locale

1. Installa le dipendenze:

   ```sh
   npm install
   ```

2. Crea `.env` nella root. Esempio senza credenziali reali:

   ```env
   DB_HOST=localhost
   DB_USER=root
   DB_PASSWORD=la_tua_password_locale
   DB_NAME=lookbook_psa
   PORT=3000
   # Facoltativo: percorso all'eseguibile Tesseract installato localmente
   SLAB_OCR_EXECUTABLE=C:/Program Files/Tesseract-OCR/tesseract.exe
   SLAB_OCR_LANGUAGE=eng
   ```

   Le variabili DB sono lette da `src/db.js`; `PORT` è letto da `src/app.js`. Le ultime due variabili abilitano l'OCR locale, che altrimenti richiede inserimento/conferma manuale del certificato.

3. Inizializza MySQL da un database locale nuovo:

   ```sh
   mysql -u root -p < migrations.sql
   ```

   **Attenzione:** `migrations.sql` inizia con `DROP DATABASE IF EXISTS lookbook_psa`; eseguirlo integralmente elimina e ricrea quel database. Non eseguire il file completo su un database con dati da conservare. Per database esistenti, consulta ed esegui solo il blocco additivo previsto nel file, dopo aver verificato la versione dello schema.

4. Avvia l'applicazione:

   ```sh
   npm start
   ```

   Per lo sviluppo con riavvio automatico:

   ```sh
   npm run dev
   ```

   La Console web è disponibile su [http://localhost:3000](http://localhost:3000) (o sulla porta configurata). Le immagini caricate sono servite da `/uploads/slabs/` e restano locali; la cartella `uploads/` è esclusa da Git.

Il progetto attualmente non contiene `src/config/`: la configurazione è gestita nei moduli `src/db.js`, `src/app.js` e `src/routes/slabs.js`. Non è implementato un sistema di autenticazione; gli endpoint ricevono gli ID utente nei payload o nei parametri, quindi l'app non va esposta pubblicamente senza aggiungere autenticazione e autorizzazione.

## API

Le route restituiscono JSON. In generale `400` indica input non valido e `500` un errore interno; i codici specifici sono riepilogati sotto. I percorsi senza prefisso indicato sono sotto `/api`.

### Servizio, utenti e catalogo

| Metodo e percorso | Parametri principali | Risposte principali |
|---|---|---|
| `GET /api/health` | — | `200` database raggiungibile; `500` errore DB |
| `GET /api/users` | — | `200` elenco; `500` errore DB |
| `GET /api/users/:id` | ID nell'URL | `200`, `400`, `404`, `500` |
| `POST /api/users` | JSON: `username`, `email`; facoltativi `first_name`, `last_name` | `201` creato; `400` dati non validi; `409` username/email duplicati; `500` errore DB |
| `PUT /api/users/:id` | JSON: `username`, `email`; `first_name`, `last_name` facoltativi | `200`; `400`, `404`, `409` duplicato, `500` |
| `PATCH /api/users/:id` | JSON: uno o più campi tra `username`, `email`, `first_name`, `last_name` | `200`; `400`, `404`, `409` duplicato, `500` |
| `DELETE /api/users/:id` | ID nell'URL | `200`; `400`, `404`, `409` se esistono prodotti, bozze, segnalazioni, donazioni o scambi collegati, `500` |
| `GET /api/products` | Query: `status`, `owner_id`, `grading_company`, `grade`, `min_grade` | `200` risultati; `400` filtro non valido; `500` errore DB |
| `GET /api/products/:id` | ID nell'URL | `200`, `400`, `404`, `500` |
| `POST /api/products` | JSON: `owner_id`, `title`, `grading_company`, `grade`, `cert_number`, `estimated_value`; facoltativi `set_name`, `language`, `notes`, `image_url`, `photos` (array di URL/riferimenti) | `201` creato; `400`, `404` proprietario assente, `409` certificato già censito, `500` |
| `PUT /api/products/:id` | Prodotto completo e `owner_id`; supporta `image_url` e `photos` | `200`; `400`, `403`, `404`, `409` stato/conflitto o certificato duplicato, `500` |
| `PATCH /api/products/:id` | `owner_id` e uno o più campi modificabili; `status` va inviato invariato o gestito tramite l'endpoint dedicato | `200`; `400`, `403`, `404`, `409`, `500` |
| `DELETE /api/products/:id` | JSON: `owner_id` | `200`; `400`, `403`, `404`, `409` stato non eliminabile o storico/segnalazione collegati, `500` |
| `GET /api/products/sold` | — | `200` prodotti completati; `500` errore DB |
| `PATCH /api/products/:id/status` | JSON: `owner_id`, `status` (`available` o `in_collection`) | `200` aggiornato; `400`, `403` proprietario diverso, `404`, `409`, `500` |
| `PATCH /api/products/:id/relist` | JSON: `owner_id` | `200` rimesso in vetrina; `400`, `403`, `404`, `409`, `500` |

Il filtro `status` di `GET /api/products` accetta `available`, `in_negotiation`, `in_collection`, `completed` e `donated`. Senza filtro restituisce solo `available` e `in_negotiation`. `PATCH .../status` non può riattivare prodotti `completed` o `donated`; modifica, rilistatura ed eliminazione sono inoltre bloccate per carte impegnate in scambi attivi. L'endpoint di eliminazione rifiuta prodotti con storico di scambio, donazione o segnalazione per preservare le relazioni.

### Slab

| Metodo e percorso | Parametri principali | Risposte principali |
|---|---|---|
| `GET /api/slabs` | Query facoltative: `owner_id`, `status` (`to_photograph`, `awaiting_confirmation`, `ready`, `published`) | `200`, `400`, `500` |
| `POST /api/slabs` | JSON: `owner_id`, `title`, `grading_company`, `grade`; facoltativo `set_name` | `201`, `400`, `404` proprietario assente, `500` |
| `POST /api/slabs/:id/photo` | Multipart: `owner_id`, file `photo` (JPEG/PNG/WebP, max 5 MB) | `200`, `400`, `404`, `409`, `413` file troppo grande, `500` |
| `PATCH /api/slabs/:id/confirm` | JSON: `owner_id`, `cert_number` | `200`, `400`, `404`, `409`, `500` |
| `GET /api/slabs/:id/estimate` | Query: `owner_id` | `200`, `400`, `404`, `409`, `500`; la risposta indica fonte, campioni, formula e fallback |
| `POST /api/slabs/:id/publish` | JSON: `owner_id`, `status` (`in_collection` o `available`), `estimated_value` facoltativo | `201`, `400`, `404`, `409` bozza non pronta/conflitto, `500` |

Il codice letto dalla foto non viene confermato automaticamente. La pubblicazione trasferisce foto, certificato e prezzo al catalogo `products` e marca l'intake `published`.

### Donazioni e progetti partner

| Metodo e percorso | Parametri principali | Risposte principali |
|---|---|---|
| `GET /api/charities` | — | `200` progetti attivi; `500` |
| `GET /api/donations` | Query facoltative: `donor_id`, `charity_id` | `200`, `400` filtro non valido, `500` |
| `POST /api/donations` | JSON: `donor_id`, `product_id`, `charity_id`, `dedication_note` facoltativa (max 500 caratteri) | `201`; `400`, `403` carta non propria, `404`, `409` già donata/completata/in scambio o non donabile, `500` |

La donazione è registrata in `slab_donations`, con unicità su `product_id`, insieme all'aggiornamento transazionale di `products.status` a `donated`. Non esiste un endpoint per annullarla. I record partner precaricati sono progetti esemplificativi; verificare e configurare contatti e missioni prima di presentarli come partner reali.

### Scambi e panoramica

Le stesse route scambi sono disponibili sotto `/api/swaps` e l'alias `/api/swap`.

| Metodo e percorso | Parametri principali | Risposte principali |
|---|---|---|
| `GET /api/swaps` | Query facoltative: `product_id`, `date` (`YYYY-MM-DD`), `from`, `to` | `200`, `400` filtri non validi, `500` |
| `GET /api/swaps/:id` | ID nell'URL | `200`, `400`, `404`, `500` |
| `POST /api/swaps` | JSON: `proposer_id`, `offered_product_ids`, `requested_product_ids`; facoltativi `receiver_id`, `cash_adjustment`, `message` | `201`; `400`, `403`, `404`, `409`, `500` |
| `PATCH /api/swaps/:id` | JSON: `responder_id`, `action` (`accept` o `reject`) | `200`; `400`, `403`, `404`, `409`, `500` |
| `DELETE /api/swaps/:id` | Query: `user_id` o `proposer_id`; in alternativa body: `proposer_id` | `200`; `400`, `403`, `404`, `409`, `500` |
| `GET /api/overview` | — | `200` riepilogo; `500` errore DB |

Le proposte possono includere un messaggio e un conguaglio (`cash_adjustment`). La creazione e la risposta aggiornano ordini, carte e wallet con transazioni DB; i controlli impediscono di impegnare carte non proprie o di selezionare ID malformati, duplicati o sovrapposti. Le proposte `pending` vengono marcate `expired` dopo 72 ore quando sono eseguite le operazioni che applicano la scadenza automatica (catalogo prodotti e route GET/PATCH/DELETE degli scambi). Per `GET /api/swaps` si usa `date` oppure `from`/`to`, non entrambi; le date devono esistere realmente e l'intervallo non può essere invertito.

## Database e struttura

`migrations.sql` definisce utenti, prodotti, ordini e righe di scambio, transazioni wallet, segnalazioni slab, bozze slab, progetti partner e donazioni, con chiavi esterne e indici.

```text
├── migrations.sql
├── public/                         # Console web servita da Express
│   ├── index.html
│   ├── styles.css
│   └── js/                         # Moduli UI catalogo, slab, donazioni, scambi e utility
├── src/
│   ├── app.js                       # App Express, static files e mounting route
│   ├── db.js                        # Pool MySQL e configurazione DB_*
│   ├── controllers/                 # Handler HTTP per prodotti, slab, scambi e donazioni
│   ├── routes/                      # Endpoint utenti, prodotti, slab, scambi, donazioni
│   ├── services/                    # Normalizzazione prodotti, OCR slab e stima prezzo
│   └── utils/clean.js               # Normalizzazione input condivisa
├── test/                            # Suite Node.js con Sinon
├── uploads/slabs/                   # File runtime ignorati da Git
├── .gitignore
├── package.json
└── README.md
```

Non esiste una cartella `src/config/` nell'albero attuale. Le variabili di configurazione sono lette direttamente dai moduli indicati nella sezione di avvio.

## Test

Esegui tutti i test unitari senza richiedere un database MySQL attivo:

```sh
npm test
```

La suite usa `node:test` e stub/mock Sinon per coprire rotte e query prodotti, flusso slab e servizi di stima/riconoscimento, permessi e transazioni degli scambi (inclusi filtri, concorrenza e scadenza) e donazioni. La suite non sostituisce test d'integrazione con un'istanza MySQL reale.
