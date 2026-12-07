import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // tools/ holds local, git-ignored checkouts (e.g. the REA reverse-engineering
    // tool in tools/rea) with their own test suites: never run them here.
    exclude: [...configDefaults.exclude, "tools/**"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./src/test/server-only.ts", import.meta.url)),
    },
  },
});
