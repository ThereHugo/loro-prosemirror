// Writes what the two people saw in every test to one text file, in the order
// of the test files: `test-results/browser-transcript.txt`.
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";

type Entry = {
  file: string;
  /** The place of the test among all of them, as they are written. */
  order: number;
  title: string;
  status: string;
  expected: string;
  body: string;
  errors: string[];
};

const here = dirname(fileURLToPath(import.meta.url));
/** The folder of the repository: left out of what is written. */
const root = resolve(here, "../..");

export default class TranscriptReporter implements Reporter {
  private readonly entries: Entry[] = [];
  private readonly order = new Map<string, number>();

  onBegin(_config: FullConfig, suite: Suite): void {
    for (const [index, test] of suite.allTests().entries()) {
      this.order.set(test.id, index);
    }
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const attached = result.attachments.find(
      (attachment) => attachment.name === "transcript",
    );
    this.entries.push({
      file: basename(test.titlePath()[2] ?? test.location.file),
      order: this.order.get(test.id) ?? 0,
      // The engine first: each test runs in three.
      title: [test.titlePath()[1], ...test.titlePath().slice(3)]
        .filter(Boolean)
        .join(" › "),
      status: result.status,
      expected: test.expectedStatus,
      body: attached?.body?.toString("utf8") ?? "",
      errors: result.errors.map((error) =>
        stripVTControlCharacters(error.message ?? String(error.value))
          .split(root)
          .join("."),
      ),
    });
  }

  onEnd(result: FullResult): void {
    const entries = [...this.entries].sort(
      (a, b) => a.file.localeCompare(b.file) || a.order - b.order,
    );
    const count = (status: string) =>
      entries.filter((entry) => entry.status === status).length;
    const out: string[] = [
      `# loro-prosemirror, browser tests: what each person saw`,
      `# ${entries.length} tests: ${count("passed")} passed, ${count("failed") + count("timedOut")} failed, ${count("skipped")} skipped. Run: ${result.status}.`,
      `# Notation: one line per textblock. "- " starts a list item. <b:text> bold, <i:text> italic, <a:text> link.`,
      `# | the person's own caret, [ ] their selection, {Name} the cursor of someone else as drawn in this editor.`,
      "",
    ];
    let file = "";
    for (const entry of entries) {
      if (entry.file !== file) {
        file = entry.file;
        out.push(`${"=".repeat(78)}`, `${file}`, `${"=".repeat(78)}`, "");
      }
      const outcome =
        entry.status === entry.expected
          ? entry.status
          : `${entry.status} (expected ${entry.expected})`;
      out.push(`## ${entry.title}`, `   ${outcome}`);
      if (entry.body) {
        out.push(entry.body.trimEnd());
      }
      for (const error of entry.errors) {
        out.push("   FAILURE:", ...error.split("\n").map((l) => `     ${l}`));
      }
      out.push("");
    }
    const target = resolve(
      root,
      "test-results",
      process.env.BROWSER_TRANSCRIPT ?? "browser-transcript.txt",
    );
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, out.join("\n"));
  }
}
