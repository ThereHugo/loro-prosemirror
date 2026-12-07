import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The browser tests run under Playwright: `pnpm test:browser`.
    exclude: [...configDefaults.exclude, "tests/browser/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});
