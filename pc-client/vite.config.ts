import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const includeOutfits = process.env.VITE_ENABLE_OUTFITS === "true";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: includeOutfits
      ? {}
      : {
          "./paperDollAssetUrls": fileURLToPath(
            new URL("./src/renderer/paperDollAssetUrls.stub.ts", import.meta.url),
          ),
        },
  },
  clearScreen: false,
  envPrefix: ["VITE_", "TAURI_ENV_"],
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: "es2022",
    sourcemap: true,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
