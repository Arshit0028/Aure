import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/*
 * Is this build allowed to ask Firebase for a push token?
 *
 * It must not ask when there is no google-services.json, and not asking has to
 * be decided here rather than at runtime. Capacitor's bridge does not turn a
 * throwing plugin method into a rejected promise — Bridge.callPluginMethod
 * catches the exception, logs "Serious error executing plugin" and rethrows it
 * as a RuntimeException on the task thread, which takes the whole app down.
 * FirebaseMessaging.getInstance() throws exactly that when Firebase was never
 * configured, so a try/catch in JavaScript around PushNotifications.register()
 * catches nothing and the app dies on sign-in.
 *
 * The file is what the Gradle build keys off too (app/build.gradle applies the
 * google-services plugin only when it is there), so one check matches the other
 * and the web build, which has no android directory, is simply false.
 */
const PUSH_CONFIGURED = existsSync(
  fileURLToPath(new URL("./android/app/google-services.json", import.meta.url)),
);

// Keep the public form and shared controls independent of the full module
// icon collection. Shared Lucide helpers stay in the small base chunk.
const entryIcons = new Set([
  "activity", "alert-triangle", "arrow-right", "arrow-up-right", "boxes",
  "check", "check-circle-2", "circle-check-big", "factory", "inbox", "info",
  "lock-keyhole", "mail", "search", "shield-check", "triangle-alert", "x",
]);

export default defineConfig(({ mode }) => {
  /*
   * An APK with a relative API address is a broken APK, and it fails silently.
   *
   * Inside the app the web files are served from the device, so "/api" resolves
   * against Capacitor's own local origin and there is no server behind it. The
   * only symptom is "Could not reach the server" on the sign-in screen, which
   * looks like a network or a CORS problem and is neither. It happened for real:
   * .env.sales is matched by `.env.*` in frontend/.gitignore, so the file existed
   * on the machine it was written on and in nobody else's clone. Every build
   * elsewhere quietly fell back to "/api" and shipped.
   *
   * A build that cannot work is better stopped here than installed on a phone.
   */
  if (mode === "sales") {
    const apiBase = loadEnv(mode, process.cwd(), "VITE_").VITE_API_BASE_URL || "";
    if (!/^https?:\/\//.test(apiBase)) {
      throw new Error(
        "\n\n  The sales build needs an absolute VITE_API_BASE_URL and found " +
        (apiBase ? `"${apiBase}"` : "nothing") + ".\n" +
        "  Inside an APK a relative /api points at the phone, not at your server,\n" +
        "  and the app will only ever say \"Could not reach the server\".\n\n" +
        "  Set it in frontend/.env.sales, e.g.\n" +
        "      VITE_API_BASE_URL=https://erp-qhwk.onrender.com/api\n",
      );
    }
  }

  return {
  define: { __PUSH_CONFIGURED__: JSON.stringify(PUSH_CONFIGURED) },
  /*
   * Licence banners once per file, at its end (round 103). lucide-react puts its five-line
   * "@license … ISC" comment on every icon module, and the minifier kept each one in place: of the
   * icons bundle's 84 kB, most was the same banner a few hundred times — downloaded, parsed and
   * flagged by Lighthouse as unminified code. "eof" keeps each distinct licence notice, once.
   */
  esbuild: { legalComments: "eof" },
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      // Keeps the browser on one origin in development; no CORS juggling.
      "/api": {
        target: process.env.VITE_API_TARGET || "http://localhost:4000",
        changeOrigin: true,
      },
      // Live updates (Socket.IO), same origin as the API.
      "/socket.io": {
        target: process.env.VITE_API_TARGET || "http://localhost:4000",
        changeOrigin: true,
        ws: true,
      },
      "/files/local": {
        target: process.env.VITE_API_TARGET || "http://localhost:4000",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    // Compress the production web chunks at build time. Bound parallelism
    // on CI and preserve the existing minifier for packaged sales builds.
    minify: mode === "sales" ? "esbuild" : "terser",
    terserOptions: { maxWorkers: 2, format: { comments: "some" } },
    sourcemap: false,
    /*
     * Vendor code in its own bundles, separated from ours.
     *
     * Everything used to land in a single file of about a megabyte: React, the router, the
     * animation library, the icons, the live channel and the whole app, all of which had to
     * arrive, parse and run before the first screen could draw. Two things were wrong with that.
     * It is a lot of work on the main thread of a mid-range phone before anything appears, and
     * because one file carries everything, changing one line of our own code changes its hash
     * and every returning user downloads the megabyte again.
     *
     * Split this way, React and the rest keep their names and their caches across a deploy, so a
     * release costs a returning user only the part that actually changed. The browser also
     * fetches them in parallel.
     *
     * This decides by the file on disk rather than by the name a package is imported under,
     * which the previous list-of-names form could not do, and it got React badly wrong: an app
     * entered through `react-dom/client` does not match the name "react-dom", so the 540 kB
     * renderer stayed in the application bundle — rewritten, and re-downloaded by everyone, on
     * every single release — while React core was pulled into the animation bundle behind it.
     * React, the renderer, its scheduler and the router belong together in one file: they are a
     * single runtime, and two copies of React in one page is a class of bug all of its own.
     */
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          const pkg = id.split("node_modules/").pop();
          if (/^@tanstack\/(react-query|query-core)\//.test(pkg)) return "queries";
          if (/^@tanstack\/(react-virtual|virtual-core)\//.test(pkg)) return "virtual";
          if (pkg.startsWith("fflate/")) return "docx";
          if (/^(react|react-dom|scheduler|react-router|react-router-dom|use-sync-external-store)\//.test(pkg)) return "react";
          if (/^(framer-motion|motion-dom|motion-utils)\//.test(pkg)) return "motion";
          if (pkg.startsWith("lucide-react/")) {
            const name = pkg.match(/\/icons\/([^/]+)\.js$/)?.[1];
            return name && !entryIcons.has(name) ? "workspace-icons" : "icons";
          }
          if (/^axios\//.test(pkg)) return "net";
          /* The live channel is imported on demand after sign-in (api/realtime.js), so it gets a
             chunk of its own instead of riding in one every page loads first. */
          if (/^(socket\.io-client|socket\.io-parser|engine\.io-client|engine\.io-parser|@socket\.io\/)/.test(pkg)) return "live";
          /* Everything else third-party — tailwind-merge, date helpers and the rest. It changes
             only when a dependency is upgraded, so it stays cached across ordinary releases. */
          return "vendor";
        },
      },
    },
  },
  };
});
