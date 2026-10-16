# Factory ERP

A manufacturing ERP on the MERN stack: Express + MongoDB API, React 19 client,
approval engine, immutable stock ledger and double-entry accounting.

> **Read `STATUS.md` first.** The API and client both build and unit tests pass,
> but nothing has yet been run against a live database.

## Requirements

- Node.js 20 or newer (built and tested on Node 22)
- MongoDB 7 **running as a replica set** — multi-document transactions are used
  for stock and ledger posting. `docker-compose.yml` sets this up for you.

## Quick start

```bash
# 1. Database (single-node replica set, initialised automatically)
docker compose up -d

# 2. Install both projects (they are independent — no workspaces)
npm run install:all      # or: cd backend && npm install; cd ../frontend && npm install

# 3. Configure
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env

# 4. Seed demo data — plant, users, chart of accounts, items, a BOM, a work order
npm run seed

# 5. Run API (:4000) and client (:5173) together
npm run dev
```

## Layout

```
backend/
  src/config/      env, logger, database connection and transaction helper
  src/models/      ~45 Mongoose schemas across 14 domain files
  src/services/    approval engine, stock, ledger, numbering, files, AI, audit
  src/middleware/  auth, permissions, validation, rate limits, idempotency
  src/modules/     one router per domain, mounted under /api
  src/seed/        seed.js
  test/            node:test unit tests
frontend/
  src/components/  shell, data table, approval timeline, file upload, primitives
  src/pages/       login, dashboard, approvals, detail screens, list config
```

## Commands

`backend/` and `frontend/` are **independent npm projects**. Each installs, runs
and deploys on its own; the root `package.json` only forwards to them so you can
drive both from one terminal.

### From the repository root

| Command                                        | What it does                                                  |
| ---------------------------------------------- | ------------------------------------------------------------- |
| `npm run install:all`                          | Install both projects                                         |
| `npm run dev`                                  | API and client together                                       |
| `npm run dev:backend` / `npm run dev:frontend` | Run just one side                                             |
| `npm run build`                                | Production build of the client                                |
| `npm run seed`                                 | Load demo data (idempotent — safe to re-run)                  |
| `npm test`                                     | Unit tests for ledger, totals, permissions and posting guards |
| `docker compose up -d`                         | MongoDB replica set on :27017                                 |

### Inside `backend/`

| Command        | What it does                    |
| -------------- | ------------------------------- |
| `npm run dev`  | API with file watching on :4000 |
| `npm start`    | API without watching            |
| `npm run seed` | Load demo data                  |
| `npm test`     | Unit tests                      |

### Inside `frontend/`

| Command           | What it does                                       |
| ----------------- | -------------------------------------------------- |
| `npm run dev`     | Vite dev server on :5173, proxying `/api` to :4000 |
| `npm run build`   | Production bundle into `dist/`                     |
| `npm run preview` | Serve the built bundle                             |

The frontend talks to the API through the Vite dev proxy, so the two can live on
different machines: set `VITE_API_BASE_URL` (or `VITE_API_TARGET`) in
`frontend/.env` and `CLIENT_ORIGIN` in `backend/.env`.

## Design decisions worth knowing

- **The stock ledger is append-only.** Corrections are new entries, never edits.
  Valuation is moving average, recalculated on every receipt.
- **Journals will not post unless debits equal credits**, and posted entries are
  reversed rather than mutated.
- **Approvals are enforced server-side.** Policies match on module, document
  type, value band, department and role; the UI only reflects the decision.
- **Work order release is gated** on work-order approval, BOM approval, design
  approval (when required) and material availability. Blockers come back as a
  list, not a single opaque error.
- **Integrations degrade honestly.** Without Cloudinary credentials, uploads go
  to local disk. Without an OpenAI key, AI endpoints answer from database
  context in a deterministic offline mode. Neither is faked.

## Environment

See `backend/.env.example` for the full list. Notable flags:

- `ALLOW_NEGATIVE_STOCK` — defaults to `false`; issuing beyond free stock fails.
- `CLOUDINARY_*` — blank falls back to the local file driver.
- `OPENAI_API_KEY` — blank puts AI endpoints in offline mode.
