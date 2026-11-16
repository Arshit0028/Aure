import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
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
          if (/^(react|react-dom|scheduler|react-router|react-router-dom|use-sync-external-store)\//.test(pkg)) return "react";
          if (/^(framer-motion|motion-dom|motion-utils)\//.test(pkg)) return "motion";
          if (/^lucide-react\//.test(pkg)) return "icons";
          if (/^(axios|socket\.io-client|socket\.io-parser|engine\.io-client|engine\.io-parser)\//.test(pkg)) return "net";
          /* Everything else third-party — tailwind-merge, date helpers and the rest. It changes
             only when a dependency is upgraded, so it stays cached across ordinary releases. */
          return "vendor";
        },
      },
    },
  },
});
