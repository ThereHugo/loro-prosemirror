import { defineConfig } from "@playwright/test";

// Two people on one document, each in a browser page of their own, driven by
// the keyboard and the mouse. Run with `pnpm test:browser`, in three engines;
// `--project=chromium` (or `firefox`, `webkit`) for one.
//
// PLAYWRIGHT_CHROMIUM_PATH, PLAYWRIGHT_FIREFOX_PATH, PLAYWRIGHT_WEBKIT_PATH:
// an engine to use instead of the one that `pnpm exec playwright install`
// downloads (another Playwright's build of it, say).
const port = Number(process.env.BROWSER_TEST_PORT ?? 5199);
const launch = (path: string | undefined) => ({
  launchOptions: path ? { executablePath: path } : {},
});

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
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
        ...launch(process.env.PLAYWRIGHT_CHROMIUM_PATH),
      },
    },
    {
      name: "firefox",
      use: {
        browserName: "firefox",
        ...launch(process.env.PLAYWRIGHT_FIREFOX_PATH),
      },
    },
    {
      name: "webkit",
      use: {
        browserName: "webkit",
        ...launch(process.env.PLAYWRIGHT_WEBKIT_PATH),
      },
    },
  ],
  webServer: {
    command: `pnpm exec vite --config tests/browser/page/vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: "../..",
    url: `http://127.0.0.1:${port}`,
    // Never a server that is already there: it may serve other sources.
    reuseExistingServer: false,
  },
});
