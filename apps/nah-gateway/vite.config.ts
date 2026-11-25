import { defineConfig } from "vite";
import dts from "vite-plugin-dts";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [
    dts({
      insertTypesEntry: true,
      tsconfigPath: "./tsconfig.json",
    }),
  ],
  build: {
    lib: {
      entry: resolve(__dirname, "src/cli.ts"),
      name: "NahGateway",
      fileName: "cli",
      formats: ["es"],
    },
    outDir: "dist",
    emptyOutDir: false,
    target: "node22",
    minify: false,
    rollupOptions: {
      external: ["node:util", "node:path", "node:os", "node:sqlite", "node:crypto", "node:fs", "node:http", "node:url"],
    },
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
});