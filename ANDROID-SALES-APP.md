# NEMR Sales — Android app

The Sales module as an installable Android app. The screens are the same ones the web app uses, so
there is no second codebase to keep in step: the app is a build of the existing frontend that ships
only the Sales module, wrapped by Capacitor.

- **App ID** `com.nemr.erp.sales` — this is permanent once published to Play. Change it before the
  first upload if you want a different one.
- **App name** NEMR Sales
- **What it talks to** your existing backend. The app ships no database and no server.

---

## What you need on your Mac (once)

1. **Android Studio** — <https://developer.android.com/studio>. On first launch let it install the
   Android SDK, an SDK platform and the build tools.
2. **Java 17 or newer** — Android Studio bundles a JDK, so this is usually already satisfied.
3. **Node 20+** — you already have it for the web app.

> The APK cannot be built in the Claude sandbox: the Android SDK is only distributed from
> `dl.google.com`, which that environment blocks. Everything else is done and committed.

---

## Build it

```bash
cd frontend
npm install                 # first time only, picks up Capacitor
npm run android:sync        # builds the Sales-only web bundle and copies it into the app
npm run android:open        # opens the project in Android Studio
```

Then in Android Studio: **Build → Build Bundle(s) / APK(s) → Build APK(s)**.

Or entirely from the terminal:

```bash
npm run android:apk         # a release APK  -> frontend/android/app/build/outputs/apk/release/
npm run android:bundle      # an .aab for Play -> frontend/android/app/build/outputs/bundle/release/
```

Play Store uploads want the **.aab**. Sideloading onto a phone or an MDM wants the **.apk**.

---

## Signing (do this before the first release)

Play only accepts an update if it is signed with the same key as the first upload. **Create the
keystore once, back it up, and never lose it** — losing it means you can never update the app under
that listing again.

```bash
keytool -genkeypair -v \
  -keystore ~/nemr-sales.keystore \
  -alias nemr-sales -keyalg RSA -keysize 2048 -validity 10000
```

Then create `frontend/android/keystore.properties`:

```properties
storeFile=/Users/you/nemr-sales.keystore
storePassword=…
keyAlias=nemr-sales
keyPassword=…
```

That file and any `*.keystore` / `*.jks` are gitignored — they must never reach the repository.
Without it the project still builds a **debug** APK, so a demo build needs no secrets at all.

---

## Two settings on the server, or the app will not sign in

**1. The API address is baked in at build time.** Inside an APK the web files are local, so a
relative `/api` would point at the phone. It is set in `frontend/.env.sales`:

```
VITE_API_BASE_URL=https://erp-qhwk.onrender.com/api
```

Change it there if the backend moves, then `npm run android:sync` again.

**2. CORS must allow the app's origin.** The app runs on `https://sales.nemr.app` — a local name
Capacitor serves the bundled files from, set in `frontend/capacitor.config.json`. Nothing is
fetched from that address; it only has to match what the server allows. On Render add it to
`CLIENT_ORIGIN`:

```
CLIENT_ORIGIN=https://aure-xi.vercel.app,https://sales.nemr.app
```

> It is deliberately **not** `https://localhost`, which is Capacitor's default. The server refuses
> to start in production when `CLIENT_ORIGIN` contains `localhost`, and that check is worth keeping.

---

## What "Sales only" means here

`VITE_APP_SCOPE=sales` (in `.env.sales`) makes the build ship one module:

- the module list is filtered to **Sales**, so the navigation and the module switcher offer nothing
  else;
- signing in lands on **Sales orders** instead of the all-module dashboard.

Screens in the app: Leads · Order inquiries · Quotations · Sales orders · Document exchange ·
Quotation terms · Costing requests · Orders at the Sales stage · Receipts & advances ·
Payment follow-up · Follow-up calendar · Customers.

Two honest limits:

- **It is a build, not a security boundary.** Permissions still decide everything: the server
  refuses anything the signed-in role may not do, exactly as on the web. A Sales login could not
  reach Production data from this app or any other.
- **Other modules' code is still in the bundle.** The routes are unreachable from the interface,
  but their JavaScript ships, so the APK is not meaningfully smaller than the full app. Splitting
  it out is possible later if the download size matters.

---

## Updating the app

The UI lives inside the APK, so a UI change needs a new build and a new release:

```bash
cd frontend && npm run android:sync && npm run android:bundle
```

Bump `versionCode` (an integer, must increase every upload) and `versionName` in
`frontend/android/app/build.gradle` before each Play release.

Backend changes need no new APK.
