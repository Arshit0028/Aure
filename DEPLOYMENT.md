# Deploying Aure — MongoDB Atlas + Render + Cloudinary (+ Claude)

This runbook moves the ERP from the office machine to hosted services. **No screen,
approval rule or document flow changes**; only where the ERP runs changes. The switch
happens after the last shift, and it can be undone until people start working on the
new system.

---

## 1. What you are setting up

**Recommended (Option A): one Render service.**

```
 Browsers (office, shop floor, phones)
        │  https://erp.yourcompany.com
        ▼
 Render web service "aure-erp" (Singapore, always on)
        │  web app + API + live updates, same address
        ├──► MongoDB Atlas (AWS Singapore, ap-southeast-1)   all ERP data
        ├──► Cloudinary                                      drawings, photos, attachments
        └──► Claude API (Anthropic)                          copilot answers (optional)
```

Why one service:
- Every call, PDF, upload and live update goes to the same address. There is no proxy
  in between to cap upload size or drop live updates.
- It is the cheapest option.
- It is tested: the build and start commands in `render.yaml` were run from a clean copy
  with `NODE_ENV=production`. Sign-in, work orders, MRO, sales, reports, the MRO slip
  PDF and live updates all worked, with no content-security errors in the browser.

The API and the database sit in the same region (Singapore). Every screen makes several
database calls, so keeping them together matters more than being near the users.
Singapore is also Render's closest region to India.

**Option B (only if you prefer Vercel for the web app):** see section 10. It costs
more and adds a proxy hop, so check it with a large drawing upload before go-live.

---

## 2. Monthly cost

Prices are in USD from public pricing pages and reviews (October 2026). Rupees use
₹96.5 per US$ (mid-market, October 2026); a card charge in dollars lands a little higher
after the bank's forex markup. Confirm prices on each vendor's page before buying.

| Item | Lean | Recommended for a factory |
|---|---|---|
| Render web service | Standard, $25 ≈ ₹2,400 (1 vCPU / 2 GB, always on) | Standard, $25 ≈ ₹2,400 |
| Render workspace | Hobby, $0 | Pro, $25 ≈ ₹2,400 per member. Gives you dedicated outbound IPs (section 4) and team access |
| MongoDB Atlas | Flex, about $8–30 ≈ ₹800–2,900 (shared, daily snapshots) | M10, about $57+ ≈ ₹5,500+ (dedicated, continuous backups, database auditing) |
| Cloudinary | Free plan, 25 credits a month | Free plan; Plus, about $89–99 ≈ ₹8,600–9,600, only if you outgrow it |
| Claude API (copilot) | Pay per question (see below) | Pay per question, with a monthly spend limit |
| **Total before AI** | **about $35–55 ≈ ₹3,400–5,300 a month** | **about $110–135 ≈ ₹10,600–13,000 a month** |

Option B (Vercel) adds $20 ≈ ₹1,900 per member a month.

**GST:** these are foreign services, so add 18 %. With your GSTIN it is normally paid
under reverse charge and claimed back as input tax credit; confirm with your CA.

Do not use Render "Starter" (512 MB). PDFs, Excel imports and the copilot need the 2 GB.
Do not use the free Atlas M0 for real data: it has no backups.

**Claude cost per copilot question.** One question takes 1–3 calls to Claude:
- Input: roughly 3,000–24,000 tokens. That is the instructions, the tool list, the last
  few turns of the conversation and the records the tools fetch.
- Output: 500–5,000 tokens. The model's reasoning is billed as output too.

Using the published per-million-token prices, at 50 questions a day for 26 days:

| `ANTHROPIC_MODEL` | Price in / out per million tokens | Per question (typical; range) | 1,300 questions a month (typical) |
|---|---|---|---|
| `claude-opus-5-5` (default) | $4 / $20 | about $0.06 ≈ ₹6; $0.02–0.20 | about $78 ≈ ₹7,500 |
| `claude-sonnet-5-5` | $2 / $10 | about $0.03 ≈ ₹3; $0.01–0.10 | about $39 ≈ ₹3,800 |
| `claude-haiku-5-5` | $0.10 / $0.50 | well under ₹1 | about $2–3 ≈ ₹250 |

Changing the model is one environment variable on Render, with no code change. Always
set a monthly spend limit in the Claude Console (section 6). The spend limit is also a
hard ceiling on the bill.

**All together, per month, before GST:**

| Setup | ₹ a month |
|---|---|
| Lean hosting + Claude Haiku | about ₹3,700–5,600 |
| Recommended hosting + Claude Sonnet | about ₹14,400–16,800 |
| Recommended hosting + Claude Opus (default) | about ₹18,100–20,500 |

---

## 3. Before you start (one evening, nothing changes for users)

1. **Domain.** Pick the address, e.g. `erp.yourcompany.com`. You need access to its DNS.
2. **Accounts.** Create the Render, MongoDB Atlas, Claude Console and GitHub accounts
   (Cloudinary is already connected). **Turn on two-factor sign-in on every one of
   them**, and on the domain registrar.
3. **Copy these values from the current server's `backend/.env`** into a password
   manager:
   - `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `SALES_EMAIL_SECRET`, `OTP_SECRET`, `HR_DATA_KEY`
   - `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`
   - `SMTP_*`

   Copy them exactly; a value that is empty stays empty.
   - Quotation links already e-mailed to customers are signed with these secrets.
   - Employee bank numbers are encrypted with `HR_DATA_KEY`. Keep an offline copy of it:
     without it they cannot be read.

   If the old `.env` still has a placeholder JWT secret such as `change-me-access`,
   production will refuse it. Make a new one with `openssl rand -base64 48`. Everyone
   then signs in once more, and old quotation links stop opening.
4. **Files kept on the office machine's disk.** On the current server run:
   ```bash
   cd backend && npm run check:local-files
   ```
   This is read-only.
   - If it reports "nothing to move", you are ready.
   - If it lists files, some uploads predate Cloudinary and live only on that disk. Do
     not switch until they are moved; ask for the one-time Cloudinary mover first. It
     changes file records, so it needs your approval.

---

## 4. MongoDB Atlas

1. Create a project named "Aure ERP" and a cluster:
   - **AWS, Singapore (ap-southeast-1)**
   - Tier **M10** (or Flex on a lean budget)
   - Backups **on**
2. **Database Access → Add user** `erp_app`:
   - Password authentication with a long generated password.
   - Under specific privileges, give **`readWrite` on `factory_erp` only**. Do not make
     it an Atlas admin.
3. **Network Access:**
   - In Render, open the service → **Connect → Outbound**. Add each outbound address
     there to Atlas. With the Render Pro workspace, use the **dedicated IPs** instead,
     which only your workspace uses.
   - Add the office's public IP **temporarily** for the data copy, and remove it
     afterwards.
   - **Never add `0.0.0.0/0`.**
4. **Alerts:** e-mail yourself on these:
   - host down
   - disk above 80 %
   - connections above 80 % of the limit
   - backup failed
5. **Connection string** (Connect → Drivers):
   `mongodb+srv://erp_app:<password>@<cluster>.mongodb.net/factory_erp?retryWrites=true&w=majority`

   Atlas is a replica set, so the ERP's transactions (stock, postings, approvals) work as
   they do today.

---

## 5. Render

1. Push this repository to GitHub (already there).
2. In Render choose **New → Blueprint** and pick the repository. Render reads `render.yaml`
   and creates the `aure-erp` service in Singapore on the Standard plan.
3. Fill in each value marked "sync: false":

   | Variable | Value |
   |---|---|
   | `MONGO_URI` | the Atlas string from section 4 (for the rehearsal: `…/factory_erp_rehearsal?…`) |
   | `CLIENT_ORIGIN` | `https://erp.yourcompany.com,https://aure-erp.onrender.com` |
   | `PUBLIC_BASE_URL`, `APP_BASE_URL` | `https://erp.yourcompany.com` |
   | `JWT_*`, `SALES_EMAIL_SECRET`, `OTP_SECRET`, `HR_DATA_KEY` | copied in section 3 |
   | `SEED_ADMIN_PASSWORD` | a long new password (it is only used to create the first admin) |
   | `CLOUDINARY_*`, `SMTP_*` | copied in section 3 |
   | `ANTHROPIC_API_KEY` | section 6 (leave empty to keep the copilot offline) |

4. **Settings → Custom Domains:** add `erp.yourcompany.com` and create the CNAME record at
   your DNS. Render issues the HTTPS certificate itself.
5. **Settings → Health Check Path** is `/health`. Render moves users to a new release
   only after it answers, so a deploy does not cut anyone off.
6. **Auto-Deploy is off.** Release with **Manual Deploy**, after the shift.
   - A tab that was open during a release reloads itself onto the new version the next
     time it opens a screen.

The server refuses to start in production when:
- a secret is weak;
- `CLIENT_ORIGIN` is missing, `*` or localhost;
- Cloudinary is not configured.

The Render log says which one.

---

## 6. Claude API for the copilot

1. In the Claude Console, create a workspace "Aure ERP" and an **API key** in it.
2. **Limits:** set a monthly **spend limit** (e.g. $50 to start). Raise it once you know
   the real usage.
3. Paste the key into `ANTHROPIC_API_KEY` on Render only. It is never sent to a browser,
   and the web app never sees it.
4. Choose `ANTHROPIC_MODEL` (section 2). `ANTHROPIC_EFFORT=medium` is the balance between
   answer quality and cost.
5. Check it: the Copilot page header shows "Claude · claude-opus-5-5", and `/health` shows `claude: configured`.

How the copilot reaches company data:
- Claude never connects to Atlas. The API runs a fixed set of **read-only** look-ups
  (documents, reports, people) as the signed-in user, with that user's own permissions
  and plant scope, and passes only those results to Claude. It cannot change anything.
- What Anthropic receives is the question and those look-up results.
- Without a key, the copilot keeps answering in offline mode.

---

## 7. Cloudinary

It is already connected; reuse the same three values. In the Cloudinary console:
- **Settings → Security:**
  - keep unsigned uploading disabled (the ERP signs every upload);
  - enable "Strict transformations".
- **Two-factor sign-in on**, and a second admin user for the company.

---

## 8. Rehearsal, then the switch (no interruption)

### Rehearsal (any evening; the plant keeps working on the old server)

1. On the office machine (`brew install mongodb-database-tools` once):
   ```bash
   cd backend
   export SOURCE_URI='mongodb://127.0.0.1:27017'
   export TARGET_URI='mongodb+srv://erp_app:<password>@<cluster>.mongodb.net'
   TARGET_DB=factory_erp_rehearsal bash scripts/migrate-to-atlas.sh
   ```
   - The script only reads the office database.
   - It refuses a target that already holds data, so it never overwrites or duplicates.
   - It keeps the snapshot in `backend/backups/`.
   - It ends by comparing every collection's record count.
   - The script was tested this way: 107 collections, every count and all 673 indexes
     (88 unique) matched, a second run refused, and the ERP signed in and showed the
     same work orders from the copy.
2. Point Render's `MONGO_URI` at `factory_erp_rehearsal` and deploy. **Leave `SMTP_HOST`
   empty for the rehearsal**, so test approvals and quotations e-mail nobody. Set it at
   the switch.
3. Next day, 2–3 people open `https://erp.yourcompany.com` and run the smoke test below.
   **Anything entered in the rehearsal is thrown away; real work stays on the old
   server.**

### The switch (after the last shift; about 45 minutes)

1. Tell everyone to save and sign out. **Stop the old backend** (Ctrl+C in its terminal,
   or `pm2 stop`), so nothing more is written to the office database.
2. Run a last local backup: `bash scripts/backup-db.sh`.
3. Copy the data for real (`factory_erp` must be empty on Atlas):
   ```bash
   bash scripts/migrate-to-atlas.sh
   ```
   It must end with **"✔ every collection matches"**. If it does not, stop and keep the
   old server.
4. On Render, set `MONGO_URI` to `…/factory_erp?…` and fill in `SMTP_*`. Then **Manual Deploy**.
5. Run the smoke test, signed in as yourself, then as a store user and an accounts user:
   - The dashboard loads; open a work order and its drawing.
   - Print a PO and an MRO slip.
   - Open an uploaded drawing; it should come from Cloudinary.
   - Raise a test requisition. Approve it from another user; the approver's bell rings
     at once.
   - Check the stock-on-hand total and the receivables total against the old server's
     figures from step 1.
   - Ask the copilot one question.
6. Give everyone the new address. **Do not start the old backend again.** Two servers
   writing to two databases would split the books.
7. After go-live:
   - **Finance → Chart of accounts → Standard accounts:** tick "fix bank accounts",
     then Apply.
   - **WO/2026/00015 → Move to Rev R02.**
   - **Setup → Access:** assign plants to every user. `PLANT_SCOPE_STRICT=true` is already
     on.

**Undoing the switch** (before people start working on the new system): start the old
backend again. Its database has not been touched since step 1, so nothing is lost. If
people have already worked on Atlas, copy Atlas back the same way, with the two
addresses swapped, into an empty local database.

---

### If the server will not start: "Cannot reach MongoDB" / `ECONNREFUSED 127.0.0.1:27017`

The server is still looking for MongoDB on this computer, and none is running there.
- **Data still on the office machine:** start MongoDB with `brew services start mongodb-community`.
- **Moving to Atlas:**
  1. Copy the data first (section 8, the switch). The script reads the office database, so local MongoDB must be running while it copies.
  2. Then set `MONGO_URI` in `backend/.env` to the Atlas string, e.g. `MONGO_URI=mongodb+srv://erp_app:<password>@<cluster>.mongodb.net/factory_erp?retryWrites=true&w=majority`.
  3. Restart with `npm run dev`. The log must say `mongo connected … db: "factory_erp"`.

Common causes when the server cannot reach Atlas:
- Network Access does not list this computer's IP.
- The password has `@ : / ? #` characters not URL-encoded (e.g. `@` → `%40`).
- The cluster is paused.

A string copied from Atlas without a database name now opens `factory_erp`, never an empty `test` database.

## 9. Security checklist

- [ ] Two-factor sign-in on Render, Atlas, Cloudinary, the Claude Console, GitHub and the domain registrar.
- [ ] Secrets live only in Render's environment, never in git (`.env` is ignored) or chat.
- [ ] Atlas user `erp_app` has `readWrite` on `factory_erp` only; the IP access list has only Render's addresses.
- [ ] `CLIENT_ORIGIN` lists exactly the ERP address(es).
- [ ] Every person has their own login: no shared accounts, and at least two admins.
- [ ] Change the admin password after go-live.
- [ ] Plants assigned to every user (`PLANT_SCOPE_STRICT=true`).
- [ ] `HR_DATA_KEY` stored offline.
- [ ] Atlas backups on. Once a month, restore one snapshot into a scratch cluster to prove it works.
- [ ] Claude spend limit set.
- [ ] Releases only through Manual Deploy, after the shift.

Already in place in the code:
- HTTPS everywhere.
- A strict content-security policy for the web page.
- Rate limits on sign-in and writes.
- NoSQL-injection scrubbing.
- Audit trail.
- The production start-up refusals (section 5).

---

## 10. Option B — Vercel for the web app, Render for the API

Use this only if you want Vercel specifically. It needs the Vercel **Pro** plan ($20 per
member; Hobby is non-commercial only).

1. **Render.** Same service with three changes:
   - delete `WEB_DIST_DIR`
   - set `buildCommand: cd backend && npm ci --omit=dev`
   - leave `TRUST_PROXY` at `1`. With `2` the server would believe the address in a header
     that anyone calling the Render address directly can write, and the sign-in limits
     could be dodged. The price: the audit log shows Vercel's address, not the person's.
   Give it the domain `api.yourcompany.com`, and set `CLIENT_ORIGIN=https://erp.yourcompany.com`.
2. **Vercel.** Import the repository with root directory `frontend`.
   - `frontend/vercel.json` forwards `/api` to the API. **Replace `api.yourcompany.com`
     in it with your API domain.**
   - Set `VITE_REALTIME_URL=https://api.yourcompany.com`. Vercel does not carry live
     updates, so they go straight to the API.
3. Check before go-live:
   - Upload a 10 MB drawing (it passes through Vercel's proxy).
   - Open `https://<render address>/health`: `database.state` must say `connected`.

### Slow? Check these, in this order

1. **Render's Free instance.** It has a tenth of a CPU, and it goes to sleep after 15 minutes
   without visitors. The first person after that waits about a minute. Every screen is slow on
   it, whatever the code does. Use **Starter** (0.5 CPU) at the least, or **Standard**
   (1 CPU, 2 GB) for a whole plant with PDFs and Excel imports.
2. **Distance to the database.** Open `https://<render address>/health` a few times and read
   `database.pingMs`. Every screen asks the database several times, so this delay counts
   many times over.
   - Under 5 ms: same region, good.
   - 50–70 ms: Render Singapore with Atlas in Mumbai; acceptable.
   - Over 150 ms: different continents (e.g. Render's default Oregon); every screen pays it
     several times over.

   A Render service cannot change region after it is created. Make a new one in
   **Singapore** (the closest Render region to India) and point Vercel's rewrites at it.
3. **Live updates.** Without `VITE_REALTIME_URL` they fall back to repeated requests through
   Vercel. Set it on Vercel to the Render address, and redeploy the web app (it is read at
   build time). `CLIENT_ORIGIN` on Render must include the Vercel address.
4. **Release.** The speed work (per-person limits, cached sign-in checks, parallel dashboard
   figures, steady screens) is only live once this branch is merged and both sides are
   redeployed.

---

## 11. Running it day to day

- **Release:** merge, then Render → Manual Deploy after the shift. Render health-checks
  it before switching over.
- **Watch:**
  - Render → Metrics (memory below 1.5 GB, no restarts)
  - `/health` (shows cloudinary, mail and claude)
  - Atlas alerts
- **Monthly:**
  - Look at the bills.
  - Look at Claude usage and set the limit.
  - Spot-check that the backups restore.
- **Scaling:** keep **one** Render instance. Live updates are held in that server's memory,
  so a second instance first needs a shared adapter (ask before scaling out).
  Upgrade to the next instance size instead.

Sources for the prices above:
- Render: [makerkit.dev](https://makerkit.dev/pricing-calculator/render), [render.com](https://render.com/articles/how-much-does-cloud-application-hosting-cost-for-small-businesses), [livemy.app](https://livemy.app/blog/render-pricing), [dedicated IPs](https://render.com/docs/dedicated-ips.md), [outbound IPs](https://render.com/docs/static-outbound-ip-addresses)
- Atlas: [oneuptime.com](https://oneuptime.com/blog/post/2026-03-31-mongodb-atlas-flex-cluster-pricing-model/view), [airbyte.com](https://airbyte.com/data-engineering-resources/mongodb-pricing), [amnic.com](https://amnic.com/blogs/mongodb-atlas-pricing-tiers-real-costs-and-how-to-control-them)
- Vercel: [vercel.com/docs/plans/hobby](https://vercel.com/docs/plans/hobby), [schematichq.com](https://schematichq.com/blog/vercel-pricing), [CDN origin timeout](https://vercel.com/changelog/cdn-origin-timeout-increased-to-two-minutes)
- Cloudinary: [billing docs](https://cloudinary.com/documentation/billing_and_plans), [costbench.com](https://costbench.com/software/digital-asset-management/cloudinary/)
- Exchange rate: [pluang.com USD/INR](https://pluang.com/en/tools/currency-converter/usd-inr)

---

## 12. Round 72 — deploying it

The ZIP holds **only the files that changed or are new**, at their repo paths. Unzip it over your
checkout and the paths land where they belong.

`nemr-erp-round72.zip` — 51 files: 20 backend source files (2 new), 16 backend unit-test files,
14 frontend source files (2 new), and `render.yaml`.

---

### 1. One setting you must change by hand — this is the big one

**Render › your API service › Environment › `COMPRESSION` → `on`** (it is `off` today).

`render.yaml` in the ZIP already says `on`, but that file only applies if the service was created
from a Blueprint. If you made it in the dashboard, the dashboard's value wins and you must change
it there.

Why it matters, measured on a loaded copy of your data:

| | sent | over the wire |
|---|---|---|
| Receivables desk | 616 kB | **39 kB** |
| Control tower | 266 kB | **6 kB** |

Compressing costs **2.6 ms of processor time** per large response and saves **577 kB** of transfer
— roughly half a second on a 10 Mbit line, more on mobile data. Left off, every big screen pays its
full size. If you change nothing else from this round, change this.

### 2. The backend

1. Unzip over your checkout, or pull the branch `claude/erp-audit-hardening-fizhkp`.
2. No new packages — `package.json` is untouched, so no `npm install` is needed.
3. **Render › Manual Deploy › Deploy latest commit.**
4. Watch the start-up log for `performance indexes ready`. Twenty-nine indexes are created in the
   background on first start; MongoDB keeps answering while they build, so there is no downtime.
   On a large database this can take a few minutes and costs nothing while it runs.

**Nothing to migrate.** No schema changed in a way that needs a script, no data is rewritten, and no
existing record is touched. The new files only add: an index list, and a read-only party ledger.

### 3. The web app

Vercel deploys itself from the branch push — nothing to do. If you build it yourself:
`cd frontend && npm run build` and publish `frontend/dist`.

`frontend/package.json` and `frontend/src/api/client.js` are **deliberately not in the ZIP** — your
copies are kept. The session cache is a new file (`frontend/src/api/sessionCache.js`) precisely so
your client was not touched.

### 4. What your people will notice

| Where | What changed |
|---|---|
| **Store › Shortages** and the work order's material check | Two buttons: *Save as draft* or **Raise and send to purchase**. A draft now says so, with a button to send it. |
| **Purchase › Requisitions** | Tab counts, a banner for anything raised but never sent, and a **Send these N to purchase** button. |
| **Sales › Payment follow-up** | The invoice list reads fifty at a time, with *"Showing 50 of 1,000"* and a **Show 50 more** button. The tiles and the customer list are unchanged — they still count every open invoice. |
| **Production › Shop-floor work orders** | The same: a screenful at a time, with the floor tabs still counting every work order. |
| **Finance › Party ledger** (new) | One customer's or one supplier's account: opening balance, every entry with a running balance, closing balance, their open documents, and whether it ties out. Open to Accounts; Sales can see a customer's, Purchase a supplier's. |
| **Every page, after the first** | A reload asks for 2–3 things instead of 7–8. Measured at Indian latency: 1,750 ms → 795 ms. |
| **Production dashboard** | Opens in about a quarter of a second instead of two seconds. |

**One thing worth knowing:** the dashboards' *"short of material"* figure is now answered from the
last material check while a new one runs behind it — so it can be up to ten minutes old on a quiet
plant, and is refreshed constantly on a busy one. The figure itself is unchanged; each work order's
own material check still produces it. This is what took the production dashboard from 1.9 s to
0.245 s.

### 5. If you want to undo it

Everything is one branch. `git revert` the merge, redeploy, and set `COMPRESSION` back to `off`.
No data was changed, so there is nothing to restore.

### 6. Still open — four things waiting on your decision

These are in the audit report in full, with the measured figures. None of them was changed, because
each is an accounting or role decision rather than a defect to fix quietly.

1. **Goods returned to a supplier never reach the books.** Stock goes out; the supplier is still
   shown as owed the full bill, the ledger still carries the stock, and the input GST on the
   returned goods stays claimed. Four places in the system tell you to use a debit note, and there
   is no purchase debit note to raise. *(The significant one.)*
2. **Round-off and accepted price differences are absorbed into Inventory**, so the ledger's
   Inventory will not tie to the stock ledger — ₹2.40 over 12 bills on the test data, about 20
   paise a bill, permanent and growing. The three-way match screen also names *Purchase price
   variance* while the posting uses *Inventory*.
3. **An accountant cannot accept a supplier's price difference** — it needs `accounts.approve` or
   `purchase.approve`, and the seeded Accountant role holds neither. Only Management or an
   administrator can.
4. **There is no opening balance for a customer or a supplier.** A journal puts one in the control
   account and the new party ledger shows it, but `outstanding` on the master is computed from
   documents, so the master and the ageing report exclude what was owed before the ERP.

Say which of these you want done and I will do them.
