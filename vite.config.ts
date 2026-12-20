import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["icon.svg"],
      manifest: {
        name: "Scalper Bot",
        short_name: "Scalper",
        description: "Automated BTC / ETH / XAU scalping on Bybit",
        theme_color: "#0a0714",
        background_color: "#0a0714",
        display: "standalone",
        orientation: "any",
        start_url: "/",
        scope: "/",
        icons: [
          { src: "icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png" },
          { src: "icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // never serve API calls from the cache
        navigateFallbackDenylist: [/^\/api\//, /^\/\.netlify\//],
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
      },
    }),
  ],
  server: { proxy: { "/api": "http://localhost:8888/.netlify/functions" } },
});
