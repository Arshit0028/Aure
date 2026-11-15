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
     * Four vendor bundles instead of one.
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
     */
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom", "react-router-dom"],
          motion: ["framer-motion"],
          icons: ["lucide-react"],
          net: ["axios", "socket.io-client"],
        },
      },
    },
  },
});
