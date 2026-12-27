import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL(".", import.meta.url)),
        fileURLToPath(new URL("../../shared", import.meta.url)),
      ],
    },
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: ["es2022", "safari16"],
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/re2js/") && !id.includes("?raw")) return "re2";
        },
      },
    },
  },
});
