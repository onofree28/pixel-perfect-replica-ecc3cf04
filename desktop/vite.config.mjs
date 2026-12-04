import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  // Electron production runs this page with loadFile(), so all built assets
  // must resolve relative to ui-dist/index.html rather than the filesystem root.
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(here, "../src") } },
  server: { strictPort: true },
  build: { outDir: path.join(here, "ui-dist"), emptyOutDir: true },
});
