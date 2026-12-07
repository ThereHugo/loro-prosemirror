import { defineConfig } from "@playwright/test";

// Two people on one document, each in a browser page of their own, driven by
// the keyboard and the mouse. Run with `pnpm test:browser`.
//
// PLAYWRIGHT_CHROMIUM_PATH: a Chromium to use instead of the one that
// `pnpm exec playwright install chromium` downloads.
const port = Number(process.env.BROWSER_TEST_PORT ?? 5199);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../../test-results/browser",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"], ["./transcript-reporter.ts"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "chromium",
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: {
    command: `pnpm exec vite --config tests/browser/page/vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: "../..",
    url: `http://127.0.0.1:${port}`,
    // Never a server that is already there: it may serve other sources.
    reuseExistingServer: false,
  },
});
