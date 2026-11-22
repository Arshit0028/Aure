# NEMR Sales — Android app, build and Play Store release

The Sales module as an installable Android app. The screens are the same ones the web app uses, so
there is no second codebase to keep in step: the app is a build of the existing frontend that ships
only the Sales module, wrapped by Capacitor.

- **App ID** `com.nemr.erp.sales` — permanent once published to Play. Change it before the first
  upload if you want a different one.
- **App name** NEMR Sales
- **What it talks to** your existing backend. The app ships no database and no server.
- **Target API** 36 (Android 16) — this is what Play requires of new uploads since 31 August 2026.
- **Minimum Android** 6.0 (API 23).

Everything in this document except the two Play Console steps marked **(you)** has been built and
verified in this repository.

---

## Before anything else: two server settings

Without these the app installs and opens, then fails at sign-in. Neither needs a new build of the
app, so do them first.

### 1. CORS must allow the app's origin — *currently it does not*

A Capacitor app serves its files from a local name, `https://sales.nemr.app`, set in
`frontend/capacitor.config.json`. Nothing is fetched from that address; it only has to match what
your server allows. On Render, add it to `CLIENT_ORIGIN`:

```
CLIENT_ORIGIN=https://aure-xi.vercel.app,https://sales.nemr.app
```

Checked against the live API on 21 Nov 2026 — the web origin is allowed, the app's is not:

```
$ curl -i -X OPTIONS https://erp-qhwk.onrender.com/api/auth/login \
    -H 'Origin: https://aure-xi.vercel.app' -H 'Access-Control-Request-Method: POST'
HTTP/2 204
access-control-allow-origin: https://aure-xi.vercel.app

$ curl -i -X OPTIONS https://erp-qhwk.onrender.com/api/auth/login \
    -H 'Origin: https://sales.nemr.app'   -H 'Access-Control-Request-Method: POST'
HTTP/2 200
(no access-control-allow-origin header at all)
```

> It is deliberately **not** `https://localhost`, which is Capacitor's default. The server refuses
> to start in production when `CLIENT_ORIGIN` contains `localhost`, and that check is worth keeping.

### 2. The API address is baked in at build time

Inside an APK the web files are local, so a relative `/api` would point at the phone. It is set in
`frontend/.env.sales`:

```
VITE_API_BASE_URL=https://erp-qhwk.onrender.com/api
```

Change it there if the backend moves, then rebuild.

---

## What you need on your machine (once)

1. **Android Studio** — <https://developer.android.com/studio>. On first launch let it install the
   Android SDK, SDK Platform 36 and the build tools.
2. **Java 17 or newer, on your PATH.** Android Studio bundles one, but installing Android Studio
   does not make it your default `java` — macOS ships Java 8 and keeps it. Check with
   `java -version`; if it says 1.8, point `JAVA_HOME` at the bundled JDK:

   ```bash
   export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
   echo 'export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"' >> ~/.zshrc
   ```

   With no Android Studio: `brew install --cask temurin@21`. Gradle's own error here is
   misleading — it says "at least JVM runtime version 11", which is what the dependency metadata
   asks for, but AGP 8.7 itself needs 17.
3. **Node 20+** — you already have it for the web app.

Without Android Studio, the command-line SDK is enough:

```bash
# the SDK, no IDE
mkdir -p ~/android-sdk/cmdline-tools && cd ~/android-sdk/cmdline-tools
curl -O https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip
unzip commandlinetools-linux-16111833_latest.zip && mv cmdline-tools latest
export ANDROID_HOME=~/android-sdk
export PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$PATH
yes | sdkmanager --licenses
sdkmanager "platform-tools" "platforms;android-36" "build-tools;36.0.0"
echo "sdk.dir=$ANDROID_HOME" > /path/to/Aure/frontend/android/local.properties
```

(The macOS download is `commandlinetools-mac_x86_64-16111833_latest.zip` — Google renamed the
macOS archive and `commandlinetools-mac-…` now 404s. Despite the name it is the JVM tooling and
runs on Apple Silicon.)

---

## Build it

```bash
cd frontend
npm install                 # not just the first time — re-run it after every git pull,
                            # or `cap: command not found` when the CLI is newer than
                            # your node_modules
npm run android:sync        # builds the Sales-only web bundle and copies it into the app
npm run android:open        # opens the project in Android Studio
```

Then in Android Studio: **Build → Build Bundle(s) / APK(s) → Build APK(s)**.

Or entirely from the terminal:

```bash
npm run android:debug       # an installable APK -> android/app/build/outputs/apk/debug/
npm run android:apk         # a release APK      -> android/app/build/outputs/apk/release/
npm run android:bundle      # an .aab for Play   -> android/app/build/outputs/bundle/release/
```

| Where it goes | What to build |
|---|---|
| A phone, right now, to try it | **`android:debug`** — needs no keystore and no secrets |
| Play Store | **`.aab`** (`android:bundle`) — Play has not accepted APKs for new apps since 2021 |
| A phone over MDM, for real use | **`.apk`** (`android:apk`), signed — see **Signing** below |

> **Release builds need the keystore.** Without `android/keystore.properties` a release build still
> prints `BUILD SUCCESSFUL`, but what it writes is `app-release-**unsigned**.apk`, which Android
> refuses to install and Play refuses to accept — the phone just says "App not installed" with no
> reason. The build now prints a warning saying so. For a quick test use `npm run android:debug`.

Measured in this repository at version 1.0: debug APK 6.2 MB, release APK 5.1 MB, release
`.aab` 4.9 MB.

---

## Signing: create the upload key once

Play only accepts an update signed with the same key as the first upload. **Create the keystore
once, back it up in two places, and never lose it** — losing it means you can never update the app
under that listing again.

```bash
keytool -genkeypair -v \
  -keystore ~/nemr-sales-upload.keystore \
  -alias nemr-sales -keyalg RSA -keysize 2048 -validity 10000
```

Then create `frontend/android/keystore.properties`:

```properties
storeFile=/Users/you/nemr-sales-upload.keystore
storePassword=…
keyAlias=nemr-sales
keyPassword=…
```

That file and any `*.keystore` / `*.jks` are gitignored — they must never reach the repository.
Without it the project still builds a **debug** APK, so a demo build needs no secrets at all.

> With **Play App Signing** (on by default for new apps) this key is only your *upload* key. Google
> holds the real app signing key and re-signs every release. If the upload key is ever lost you can
> ask Google to reset it — but only if Play App Signing was enabled, which is one more reason not
> to turn it off.

---

## Publishing to Google Play

### Step 0 — the developer account **(you)**

<https://play.google.com/console> · US$25, one-off, per account.

Choose the account type deliberately, because one of them carries a testing requirement:

| | Organisation account | Personal account |
|---|---|---|
| Who it is for | NEMR Industries Pvt. Ltd. | an individual |
| Needs | a D-U-N-S number for the company | ID verification |
| Shown as developer | "NEMR Industries Pvt. Ltd." | a person's name |
| Closed-testing gate | **no** | **yes** — see below |

**The closed-testing gate.** A *personal* account opened after 13 November 2023 cannot publish to
production until the app has run a closed test with **at least 12 testers opted in continuously for
14 days**. Production and pre-registration stay greyed out until then. An organisation account has
no such gate — for a company product, register as the organisation. Budget 2–4 weeks for the D-U-N-S
number if NEMR does not already have one.

### Step 1 — create the app

Play Console → **Create app**. App name `NEMR Sales`, default language, type **App**, **Free**.

### Step 2 — the store listing assets

All of these are built and sitting in `frontend/android/store-assets/`:

| Asset | Spec | File |
|---|---|---|
| App icon | 512×512 PNG, no transparency | `play-icon-512.png` |
| Feature graphic | 1024×500 PNG/JPEG, required to publish | `play-feature-graphic-1024x500.png` |
| Phone screenshots | ≥2, 1080×2400 here | `screenshots/1-orders.png`, `2-pipeline.png`, `3-customers.png` |

Three screenshots clear the minimum. Four to eight read better on the listing — the ones here were
taken from a near-empty demo database, so retake them against a plant with real orders in it
(`node frontend/android/store-assets/README` has the command).

Text you still have to write **(you)**:

- **Short description** — 80 characters.
- **Full description** — up to 4,000 characters.
- No "#1", "Best", award badges or price claims in the text or the images; Play rejects those.

### Step 3 — the declarations

- **Privacy policy.** Required for *every* app, even one that collects nothing. It must be a plain
  public web page (not a PDF, no login, valid TLS, reachable worldwide) and linked both in the
  listing and inside the app. Put it on the Vercel site, e.g.
  `https://aure-xi.vercel.app/privacy`.
- **Data safety.** A separate form from the privacy policy. For this app the honest answers are:
  collects name, e-mail and the business data the user enters; transmitted over TLS; not shared with
  third parties; deleted on request. The manifest requests exactly one permission — `INTERNET` — so
  there is nothing else to declare.
- **Content rating.** The IARC questionnaire. A business tool with no user-generated public content
  rates "Everyone" / 3+.
- **Target audience.** 18+ / business. Not directed at children.
- **App access — the one that fails most reviews.** The whole app is behind a sign-in, so the
  reviewer cannot see anything without credentials. Under **App content → App access**, choose
  "All or some functionality is restricted" and give a working demo login: a real user on the
  production backend with the Sales role, a throwaway password, and a one-line note such as
  *"Sign in with the account above. The app is an internal sales tool for NEMR Industries; there is
  no public sign-up."* Keep that account alive — Play re-checks it on every update.
- **Ads.** No.
- **Government apps / financial features.** No.

### Step 4 — upload and test

1. **Testing → Internal testing → Create new release.** Upload the `.aab`. Internal testing reaches
   up to 100 testers within minutes and does not count toward the 12-tester rule.
2. Install from the opt-in link on a real phone. Check sign-in works — if it does not, it is almost
   certainly the CORS setting at the top of this document.
3. If you are on a personal account: **Testing → Closed testing**, add 12+ testers, leave it running
   14 days, then **Apply for production access**.
4. **Production → Create new release**, upload the same `.aab`, roll out.

First review of a new app typically takes a few days, and can take longer for a first-time
developer account.

### Step 5 — every release after that

```bash
cd frontend && npm run android:sync && npm run android:bundle
```

Bump both in `frontend/android/app/build.gradle` first:

- `versionCode` — an integer, **must increase on every upload** (1 → 2 → 3 …)
- `versionName` — what users see ("1.0" → "1.1")

Backend changes need no new APK. UI changes do, because the UI lives inside the package.

---

## Phone notifications

Urgent and high-priority notifications ring the phone. Everything else stays in the bell, as it
always did. The app is built to work without any of this: with no `google-services.json` the push
code is removed from the bundle at build time, and with no credentials on the server the backend
logs what it would have sent instead of pretending a phone buzzed. So the feature ships inert and
turns on when you do the five steps below.

### What happens, end to end

1. A sales order is confirmed, a payment goes overdue, a dispatch is blocked.
2. The backend writes the notification as it always has — `writeNotifications()` in
   `services/notificationStore.js` is still the one place a notification is written.
3. If the row is URGENT or HIGH, the same function hands it to Firebase for every phone that
   person has registered. NORMAL and LOW are not sent; the bell already has them.
4. The phone shows it. Tapping it opens the record, because the row already carries its `link`.
5. While the app is open nothing buzzes — the bell is live over the socket, and a notification on
   top would be the same news twice.

A switch in the bell panel turns it off for that phone. Android's own per-app setting sits on top
of it; someone who turns it off there turns off everything including the urgent ones, which is why
the in-app switch exists separately.

### Setting it up

**1. Make a Firebase project** — <https://console.firebase.google.com> → Add project. Call it
`nemr-erp`. Google Analytics is not needed; turn it off.

**2. Add the Android app to it.** In the project: Add app → Android.

- Package name: **`com.nemr.erp.sales`** — it must match exactly, or every phone fails to register.
- Download **`google-services.json`** and put it at `frontend/android/app/google-services.json`.
- Skip the SDK steps Firebase shows next; the project already has them.

That file is gitignored. It is not a secret in the password sense — it ships inside every APK — but
it is per-project configuration and does not belong in the repository.

**3. Get a service-account key for the server.** Firebase Console → ⚙ Project settings → Service
accounts → **Generate new private key**. A JSON file downloads. From it, set three variables on
Render:

| Variable | Which field of the JSON |
|---|---|
| `FCM_PROJECT_ID` | `project_id` |
| `FCM_CLIENT_EMAIL` | `client_email` |
| `FCM_PRIVATE_KEY` | `private_key` — paste it whole, `\n` escapes and all |

**This one is a real secret.** Anyone holding it can send notifications as you. Never commit it.

**4. Rebuild and reinstall.**

```bash
cd frontend && npm run android:sync && npm run android:apk
```

Everyone has to install the new build. Push cannot be added to an APK that is already on a phone,
and the build without `google-services.json` has no push code in it at all.

**5. Check it.** Sign in on a phone, allow notifications when asked, then make something urgent
happen in the ERP — the simplest is an overdue payment. The phone should buzz within a second or
two. If it does not, in order: Render logs will say `[push] CONSOLE` if the three variables are not
set, or `[push] could not get an access token` if the key is wrong; `adb logcat | grep -i firebase`
on the phone will say if `google-services.json` does not match the package name.

### What it costs

Nothing. Firebase Cloud Messaging has no charge and no message limit. The service account is part
of the free tier.

### On the Play listing

A push token counts as a device identifier, so the **Data safety** form gains "Device or other IDs",
collected, not shared, used for app functionality.

## Is Play even the right channel?

For an ERP sold to one enterprise, a public listing is often the wrong shape. Two alternatives:

- **Managed Google Play, private app.** Published to NEMR's own Google Workspace organisation only.
  No public listing, no store review wait on every change, and the customer's MDM can push it to
  staff phones. Same `.aab`, different track.
- **Direct APK.** Hand them the `.apk` for sideloading or push it through whatever MDM they run. No
  Google account, no review, no fee — but no automatic updates either.

A public listing makes sense if you intend to sell NEMR ERP to more than one customer and want the
app findable. Say the word and I will write up whichever of these you pick.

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
