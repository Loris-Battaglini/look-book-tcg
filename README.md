# LookBook TCG

API RESTful per la gestione di scambi di carte collezionabili (Trading Card Game) tra utenti, sviluppata con **Node.js**, **Express** e **MySQL**.

## Funzionalità principali

- **Gestione Utenti (`/api/users`)**: registrazione, consultazione e gestione dei profili utente.
- **Gestione Carte / Prodotti (`/api/products`)**: inserimento, aggiornamento e consultazione delle carte con attributi di gradazione (`grading_company`, `grade`, `cert_number`), valore stimato e stato (`available`, `in_negotiation`, `in_collection`).
- **Ordini di Scambio (`/api/swaps`)**:
  - Creazione di proposte di scambio multi-carta con eventuale conguaglio (`cash_adjustment`) e messaggio (`message`), con blocco automatico delle carte coinvolte (`in_negotiation`).
  - Accettazione o rifiuto delle proposte (`PATCH /api/swaps/:id`) in transazione ACID, con trasferimento di proprietà delle carte, chiusura automatica delle proposte in conflitto e ripristino dello stato `available` per le carte non più impegnate.
  - Consultazione completa degli scambi (`GET /api/swaps`) con filtri per carta (`product_id`), data singola (`date`) e intervallo temporale (`from`, `to`), oltre al dettaglio singolo (`GET /api/swaps/:id`).
  - Cancellazione sicura (`DELETE /api/swaps/:id`) degli ordini in stato `pending` con ripristino delle carte libere.
- **Intake slab (`/api/slabs`)**: bozze separate dalla vetrina di scambio, upload locale di foto, riconoscimento opzionale del certificato con conferma manuale e stima basata su vendite interne o provider configurabile.

## Stack tecnologico

- **Runtime**: Node.js
- **Framework web**: Express
- **Database**: MySQL (`mysql2/promise`)
- **Test**: `node:test`, `node:assert`, `Sinon.js`

## Requisiti

- Node.js (v18 o superiore)
- MySQL Server (v8.0 o superiore)

## Installazione e setup

1. Clona il repository e installa le dipendenze:

   ```bash
   git clone <URL_DEL_REPOSITORY>
   cd look-book-tcg
   npm install
   ```

2. Configura il file `.env` con i parametri di connessione MySQL e il nome del database:

   ```env
   DB_NAME=lookbook_psa
   ```

3. Inizializza il database:

   ```bash
   mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS lookbook_psa;"
   mysql -u root -p lookbook_psa < migrations.sql
   ```

   Lo schema crea anche `slab_intakes`. Per aggiornare un database già esistente,
   esegui il blocco additivo in fondo a `migrations.sql`, senza eseguire le
   istruzioni iniziali `DROP DATABASE` / `CREATE DATABASE`.

4. (Facoltativo) Per abilitare l'OCR locale installa Tesseract e imposta
   `SLAB_OCR_EXECUTABLE` sul percorso del relativo eseguibile. Puoi scegliere
   la lingua con `SLAB_OCR_LANGUAGE` (predefinita `eng`). Se l'OCR non è
   configurato, è possibile inserire o correggere manualmente il certificato.

5. Avvia il server:

   ```bash
   npm start
   ```

## Endpoint principali

### Utenti

- `GET /api/users` — Elenco utenti
- `GET /api/users/:id` — Dettaglio utente
- `POST /api/users` — Crea un nuovo utente
- `PATCH /api/users/:id` — Aggiorna un utente
- `DELETE /api/users/:id` — Elimina un utente

### Carte / prodotti

- `GET /api/products` — Elenco carte
- `GET /api/products/:id` — Dettaglio carta
- `POST /api/products` — Aggiunge una nuova carta
- `PATCH /api/products/:id` — Aggiorna una carta
- `DELETE /api/products/:id` — Elimina una carta

### Intake slab

- `GET /api/slabs?owner_id=...&status=...` — Elenca le bozze dell'utente; gli stati sono `to_photograph`, `awaiting_confirmation`, `ready` e `published`.
- `POST /api/slabs` — Crea una bozza con `owner_id`, `title`, `grading_company`, `grade` e `set_name` facoltativo.
- `POST /api/slabs/:id/photo` — Carica un campo multipart `photo` (JPEG, PNG o WebP, massimo 5 MB) e `owner_id`. L'OCR può restituire candidati, ma non conferma automaticamente il certificato.
- `PATCH /api/slabs/:id/confirm` — Conferma o corregge `cert_number` con `owner_id`.
- `GET /api/slabs/:id/estimate?owner_id=...` — Restituisce media, range, fonte e modalità della stima. Senza dati sufficienti i valori sono `null`.
- `POST /api/slabs/:id/publish` — Promuove una bozza `ready` in `products`; invia `owner_id`, `status` (`in_collection` o `available`) e, facoltativamente, `estimated_value` per indicare un prezzo scelto.

### Ordini di scambio (`/api/swaps`, alias `/api/swap`)

- `GET /api/swaps` — Restituisce tutti gli ordini di scambio. Parametri query opzionali:
  - `product_id`: filtra gli scambi contenenti una specifica carta
  - `date`: filtra per data di creazione (`YYYY-MM-DD`)
  - `from` / `to`: filtra per intervallo di date (`YYYY-MM-DD`)
- `GET /api/swaps/:id` — Restituisce il dettaglio di un singolo scambio con `offered_products` e `requested_products`
- `POST /api/swaps` — Crea una nuova proposta di scambio
- `PATCH /api/swaps/:id` — Accetta (`accepted`) o rifiuta (`rejected`) una proposta `pending`
- `DELETE /api/swaps/:id` — Elimina una proposta `pending` e ripristina ad `available` le carte non coinvolte in altre offerte attive

#### Esempio di payload per `POST /api/swaps`

```json
{
  "proposer_id": 1,
  "offered_product_ids": [10],
  "requested_product_ids": [15, 18],
  "cash_adjustment": 15.5,
  "message": "Proposta di scambio con conguaglio"
}
```

## Esecuzione dei test

```bash
npm test
```

## Struttura del progetto

```text
├── migrations.sql             # Schema database, chiavi esterne e indici
├── package.json
├── src/
│   ├── app.js                  # Configurazione Express e mounting delle rotte
│   ├── db.js                   # Pool di connessione MySQL
│   ├── controllers/
│   │   ├── slabController.js   # Logica intake, certificati e stime slab
│   │   └── swapController.js   # Logica di lettura, filtraggio e cancellazione scambi
│   ├── routes/
│       ├── slabs.js            # Endpoint intake slab e upload foto
│       ├── users.js            # Endpoint utenti
│       ├── products.js         # Endpoint carte/prodotti
│       └── swap.js             # Endpoint creazione, aggiornamento e routing scambi
│   └── services/
│       ├── priceEstimationService.js
│       └── slabRecognitionService.js
└── test/
    ├── slab.test.js            # Test servizi e controller slab
    └── swap.test.js            # Test unitari con node:test e Sinon.js
```
