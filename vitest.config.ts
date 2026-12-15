import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The browser tests run under Playwright: `pnpm test:browser`.
    exclude: [...configDefaults.exclude, "tests/browser/**"],
    // LORO_BLOCKS=tree runs every test with the blocks kept in a Loro tree.
    setupFiles: ["tests/setup.ts"],
    // The random sessions run for several seconds each, without yielding.
    testTimeout: 60_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});
