/**
 * Saving the report to disk, as Markdown and optionally as PDF.
 *
 * Two things are deliberately NOT here.
 *
 * There is no second layout. The PDF is the same Markdown `render()` already
 * produced, converted to HTML — not a report rebuilt from the same data by a
 * different path. Two renderers would be two places for a figure to differ, and
 * a PDF that disagreed with the Markdown by one row would be the exact failure
 * this project is built against. So `markdownToHtml` handles the constructs
 * `src/report.js` actually emits and nothing else, and a test asserts a real
 * report leaves no Markdown behind.
 *
 * There is no PDF library. Rendering PDF properly is a large dependency, and
 * this needs one page of text. Every Windows machine already has a Chromium
 * that will print a file to PDF, so that is what it uses — and if it cannot
 * find one, the Markdown is still written and the report still succeeds. The
 * PDF is a convenience; losing it must never cost you the report.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_REPORTS_DIR = 'reports';

/**
 * The filename stem for a report, from the period it covers.
 *
 * Named for the period, never for the day it was generated. A report for
 * 11 August is `2026-08-11.md` whether it was built that evening or a week
 * later, so re-running it overwrites the same file instead of scattering copies
 * — the same "run it again, update rather than duplicate" rule the sync follows.
 */
export function reportStem(range) {
  const from = range.from_local_date;
  const lastDay = new Date(new Date(`${range.to_local_date_exclusive}T00:00:00Z`).getTime() - 86_400_000)
    .toISOString()
    .slice(0, 10);
  return from === lastDay ? from : `${from}_${lastDay}`;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/**
 * Escape before any markup is added, never after.
 *
 * Product titles and order names come from Shopify and are data, not markup. A
 * title containing "<b>" or "&" must reach the page as those characters. This
 * is the same rule the agent follows for text in the database — content is
 * never instructions — applied to a different output format.
 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ESCAPES[c]);
}

/** Inline markup, applied after escaping so Shopify data cannot inject tags. */
function inline(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_]+)_(?=$|[\s.,)])/g, '$1<em>$2</em>');
}

const STYLE = `
  :root { color-scheme: light; }
  body { font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         font-size: 11pt; line-height: 1.5; color: #1a1a1a; margin: 0; }
  h1 { font-size: 20pt; margin: 0 0 0.2em; }
  h2 { font-size: 13pt; margin: 1.4em 0 0.4em; padding-bottom: 0.2em;
       border-bottom: 1px solid #d8d8d8; }
  table { border-collapse: collapse; width: 100%; margin: 0.6em 0; font-size: 10pt; }
  th, td { border: 1px solid #d0d0d0; padding: 5px 9px; text-align: left; }
  th { background: #f4f4f4; font-weight: 600; }
  blockquote { margin: 0.8em 0; padding: 0.6em 0.9em; border-left: 4px solid #c99a06;
               background: #fdf6e3; }
  ul { margin: 0.5em 0; padding-left: 1.3em; }
  hr { border: 0; border-top: 1px solid #d8d8d8; margin: 1.6em 0 0.9em; }
  em { color: #555; }
  code { font-family: Consolas, monospace; font-size: 0.92em; background: #f2f2f2;
         padding: 0.1em 0.3em; border-radius: 3px; }
  @page { size: A4; margin: 16mm 15mm; }
`;

function tableRow(line, cell = 'td') {
  const cells = line.replace(/^\||\|$/g, '').split('|');
  return `<tr>${cells.map((c) => `<${cell}>${inline(c.trim())}</${cell}>`).join('')}</tr>`;
}

const isTableRow = (line) => /^\|.*\|$/.test(line);
const isTableDivider = (line) => /^\|[\s:|-]+\|$/.test(line);

/**
 * Convert the report's Markdown to HTML.
 *
 * Scoped on purpose to what `src/report.js` emits: h1, h2, a blockquote for the
 * staleness warning, pipe tables, bullet lists, `---`, and inline bold / italic
 * / code. It is not a general Markdown parser and should not become one — if
 * the report grows a construct, add it here and add a case to the test.
 */
export function markdownToHtml(markdown, { title = 'Store report' } = {}) {
  const lines = String(markdown).split('\n');
  const out = [];
  let list = null;

  const closeList = () => {
    if (list) {
      out.push('</ul>');
      list = null;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '') {
      closeList();
      continue;
    }

    if (isTableRow(trimmed) && isTableDivider(lines[i + 1]?.trim() ?? '')) {
      closeList();
      const body = [];
      const header = tableRow(trimmed, 'th');
      i += 2;
      while (i < lines.length && isTableRow(lines[i].trim())) {
        body.push(tableRow(lines[i].trim()));
        i += 1;
      }
      i -= 1;
      out.push(`<table><thead>${header}</thead><tbody>${body.join('')}</tbody></table>`);
      continue;
    }

    if (trimmed === '---') {
      closeList();
      out.push('<hr>');
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(trimmed);
    if (quote) {
      closeList();
      out.push(`<blockquote>${inline(quote[1])}</blockquote>`);
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    if (bullet) {
      if (!list) {
        out.push('<ul>');
        list = true;
      }
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${inline(trimmed)}</p>`);
  }

  closeList();

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head>
<body>
${out.join('\n')}
</body></html>`;
}

const BROWSER_CANDIDATES = [
  process.env.REPORT_PDF_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

/** The first Chromium we can find, or null. Null is a normal outcome. */
export function findBrowser(candidates = BROWSER_CANDIDATES) {
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

/** A file is only a PDF if it starts with %PDF- — an empty file is a failure. */
function looksLikePdf(file) {
  if (!existsSync(file)) return false;
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(5);
    return readSync(fd, buffer, 0, 5, 0) === 5 && buffer.toString('ascii') === '%PDF-';
  } finally {
    closeSync(fd);
  }
}

/**
 * Print HTML to PDF with a headless Chromium.
 *
 * Returns `{ ok: false, reason }` rather than throwing. The caller has already
 * written the Markdown by this point, and a missing browser is not a reason to
 * fail a report that was produced correctly.
 */
export function htmlToPdf(html, pdfPath, { browser = findBrowser(), timeout = 60_000 } = {}) {
  if (!browser) {
    return {
      ok: false,
      reason:
        'No Chromium-based browser found to print with. Install Edge or Chrome, or set ' +
        'REPORT_PDF_BROWSER to its full path. The Markdown report was still written.',
    };
  }

  // Clear any PDF left by an earlier run before printing. `looksLikePdf` below
  // asks whether a PDF is at this path — not whether THIS run put it there — so
  // a leftover file satisfies it even when Chromium wrote nothing at all. That
  // is what happens when the PDF is open in a viewer: the write fails silently,
  // the stale file passes the check, and the report prints "Saved" beside an
  // artefact that no longer matches the Markdown next to it. Removing it first
  // is what makes the check mean what its comment claims.
  if (existsSync(pdfPath)) {
    try {
      unlinkSync(pdfPath);
    } catch (error) {
      return {
        ok: false,
        reason:
          `${path.basename(pdfPath)} could not be replaced (${error.code}) — it is probably ` +
          `open in another program. Close it and run again. The Markdown report was still written.`,
      };
    }
  }

  const htmlPath = path.join(tmpdir(), `store-report-${process.pid}-${Date.now()}.html`);
  writeFileSync(htmlPath, html, 'utf8');

  try {
    const result = spawnSync(
      browser,
      [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--no-pdf-header-footer',
        `--print-to-pdf=${path.resolve(pdfPath)}`,
        pathToFileURL(htmlPath).href,
      ],
      { timeout, windowsHide: true, encoding: 'utf8' }
    );

    // Chromium logs GPU and enclave warnings to stderr on a healthy run and its
    // exit code is not reliable across builds, so the artefact is the assertion.
    if (!looksLikePdf(pdfPath)) {
      const detail = (result.stderr || result.error?.message || '').trim().split('\n').slice(-1)[0];
      return {
        ok: false,
        reason: `${path.basename(browser)} did not produce a PDF${detail ? ` (${detail})` : ''}. The Markdown report was still written.`,
      };
    }
    return { ok: true, browser };
  } finally {
    try {
      unlinkSync(htmlPath);
    } catch {
      // A leftover temp file is not worth failing a report over.
    }
  }
}

/**
 * Write the report, and the PDF if asked for.
 *
 * Always returns the Markdown path. `pdf` is null when it was not requested or
 * could not be produced, and `pdfError` says which.
 */
export function saveReport(markdown, range, { dir = DEFAULT_REPORTS_DIR, pdf = false, html = false, title } = {}) {
  const stem = reportStem(range);
  mkdirSync(dir, { recursive: true });

  const markdownPath = path.join(dir, `${stem}.md`);
  writeFileSync(markdownPath, markdown.endsWith('\n') ? markdown : `${markdown}\n`, 'utf8');

  const saved = { markdown: markdownPath, html: null, pdf: null, pdfError: null };
  if (!pdf && !html) return saved;

  // Built once and shared. The HTML you can keep is byte-identical to the HTML
  // that gets printed, so the file on disk is the thing the PDF came from
  // rather than a near-copy of it.
  const page = markdownToHtml(markdown, { title: title ?? `Store report ${stem}` });

  if (html) {
    saved.html = path.join(dir, `${stem}.html`);
    writeFileSync(saved.html, page, 'utf8');
  }

  if (pdf) {
    const pdfPath = path.join(dir, `${stem}.pdf`);
    const result = htmlToPdf(page, pdfPath);
    saved.pdf = result.ok ? pdfPath : null;
    saved.pdfError = result.ok ? null : result.reason;
  }

  return saved;
}

export { escapeHtml };
