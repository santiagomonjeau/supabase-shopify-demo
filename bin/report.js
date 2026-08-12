#!/usr/bin/env node
// Must come first: switches to a supported runtime before supabase-js loads.
import '../src/require-node-22.js';

/**
 * The daily store report.
 *
 *   node bin/report.js                      today
 *   node bin/report.js --range=yesterday    the usual morning run
 *   node bin/report.js --from=2026-08-01 --to=2026-08-07
 *   node bin/report.js --json               same figures, machine-readable
 *   node bin/report.js --save               also write reports/<date>.md
 *   node bin/report.js --html               also write reports/<date>.html
 *   node bin/report.js --pdf                also write reports/<date>.pdf
 *
 * Thin wrapper: argument parsing and output. The report itself is built in
 * src/report.js, where it can be tested without a database.
 *
 * The report always goes to stdout, saved or not, so nothing downstream has to
 * care which flags were passed. Saved paths go to stderr to keep stdout a clean
 * report for piping — `--json | jq` still works with `--save`.
 */

import { ConfigError, reportConfig } from '../src/config.js';
import { gather, render, toJson } from '../src/report.js';
import { DEFAULT_REPORTS_DIR, saveReport } from '../src/report-file.js';

function parseArgs(argv) {
  const options = {};
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unexpected argument "${arg}". Try --range=yesterday or --json.`);
    options[match[1].replace(/-/g, '_')] = match[2] ?? true;
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { timezone, currency } = reportConfig();

  const rangeArgs =
    options.from || options.to
      ? { from: options.from, to: options.to }
      : { range: options.range ?? 'today' };

  const data = await gather(rangeArgs);

  const markdown = render(data, { timezone, currency });
  console.log(options.json ? JSON.stringify(toJson(data, { timezone, currency }), null, 2) : markdown);

  // --pdf and --html both imply --save: either one alone would leave the
  // archive holding only a format that is hard to diff and grep. Markdown is
  // the artefact that is always written, because it is the one with no
  // dependencies at all.
  if (!options.save && !options.pdf && !options.html) return;

  const saved = saveReport(markdown, data.revenue.range, {
    dir: options.out_dir ?? DEFAULT_REPORTS_DIR,
    pdf: Boolean(options.pdf),
    html: Boolean(options.html),
  });

  console.error(`Saved ${saved.markdown}`);
  if (saved.html) console.error(`Saved ${saved.html}`);
  if (saved.pdf) console.error(`Saved ${saved.pdf}`);
  // Not fatal, and deliberately not silent: the report succeeded, the PDF did
  // not, and only saying the first half would be the quiet kind of wrong.
  if (saved.pdfError) console.error(`PDF not written: ${saved.pdfError}`);
}

main().catch((error) => {
  const isConfig = error instanceof ConfigError;
  console.error(
    isConfig
      ? `${error.message}\n\nThe report was not generated. Do not report figures from memory.`
      : `The report could not be generated: ${error.message}\n\n` +
          `No figures were produced. Report the failure rather than estimating.`
  );
  process.exitCode = 1;
});
