import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig keeps jsx "preserve" for Next.js; Vite 8 (oxc) must compile JSX itself.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    // tools/ holds local, git-ignored checkouts (e.g. the REA reverse-engineering
    // tool in tools/rea) with their own test suites: never run them here.
    // .zod-diff/ is the zod differential harness's copy of an older tree.
    exclude: [...configDefaults.exclude, "tools/**", ".zod-diff/**"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./src/test/server-only.ts", import.meta.url)),
    },
  },
});
