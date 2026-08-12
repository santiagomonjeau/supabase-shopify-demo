import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { markdownToHtml, reportStem, saveReport, escapeHtml, findBrowser, htmlToPdf } from '../src/report-file.js';

const singleDay = { from_local_date: '2026-08-11', to_local_date_exclusive: '2026-08-12' };
const span = { from_local_date: '2026-08-01', to_local_date_exclusive: '2026-08-08' };

function scratch() {
  return mkdtempSync(path.join(tmpdir(), 'report-file-test-'));
}

// --------------------------------------------------------------- file naming --

test('a one-day report is named for the day it covers', () => {
  assert.equal(reportStem(singleDay), '2026-08-11');
});

test('a multi-day report names the inclusive last day, not the exclusive bound', () => {
  // The range ends 2026-08-08 exclusive, so the report covers through the 7th.
  // Naming it ..._2026-08-08 would claim a day that is not in the figures.
  assert.equal(reportStem(span), '2026-08-01_2026-08-07');
});

test('the name comes from the period, not from today', () => {
  // Same range, called twice, days apart: the same file. This is what makes
  // re-running a report overwrite rather than accumulate.
  assert.equal(reportStem(singleDay), reportStem({ ...singleDay }));
});

test('a month boundary does not roll the name back a month', () => {
  assert.equal(reportStem({ from_local_date: '2026-07-01', to_local_date_exclusive: '2026-08-01' }), '2026-07-01_2026-07-31');
});

// ------------------------------------------------------------------- escaping --

test('Shopify data cannot inject markup into the PDF', () => {
  const html = markdownToHtml('| Product | Units |\n|---|---|\n| <script>alert(1)</script> | 2 |');
  assert.ok(!html.includes('<script>'), 'a script tag in a product title reached the page as markup');
  assert.ok(html.includes('&lt;script&gt;'));
});

test('ampersands in product titles survive as text', () => {
  assert.equal(escapeHtml('Salt & Pepper'), 'Salt &amp; Pepper');
});

test('escaping happens before markup, so data cannot forge bold', () => {
  const html = markdownToHtml('A title with <strong>fake bold</strong> in it');
  assert.ok(html.includes('&lt;strong&gt;'));
  assert.ok(!/<strong>fake bold<\/strong>/.test(html));
});

// ------------------------------------------------------------------ structure --

test('headings, tables, bullets, quotes and rules all convert', () => {
  const html = markdownToHtml(
    [
      '# Store report — Tuesday',
      '',
      '> **Heads up.** The data is old.',
      '',
      '## What sold',
      '',
      '| Product | Units |',
      '|---|---|',
      '| Ski Wax | 3 |',
      '',
      '- **The Out of Stock Snowboard**: 0',
      '',
      '---',
      '',
      '_Revenue is gross._',
    ].join('\n')
  );

  assert.ok(html.includes('<h1>Store report — Tuesday</h1>'));
  assert.ok(html.includes('<blockquote><strong>Heads up.</strong> The data is old.</blockquote>'));
  assert.ok(html.includes('<h2>What sold</h2>'));
  assert.ok(html.includes('<th>Product</th>'));
  assert.ok(html.includes('<td>Ski Wax</td>'));
  assert.ok(html.includes('<li><strong>The Out of Stock Snowboard</strong>: 0</li>'));
  assert.ok(html.includes('<hr>'));
  assert.ok(html.includes('<em>Revenue is gross.</em>'));
});

test('a table row is not swallowed when the section ends', () => {
  const html = markdownToHtml('| A |\n|---|\n| one |\n| two |\n\nAfter.');
  assert.ok(html.includes('<td>one</td>'));
  assert.ok(html.includes('<td>two</td>'));
  assert.ok(html.includes('<p>After.</p>'), 'text after a table was absorbed into it');
});

test('consecutive bullets make one list, and the list closes', () => {
  const html = markdownToHtml('- one\n- two\n\nAfter.');
  assert.equal(html.match(/<ul>/g).length, 1);
  assert.equal(html.match(/<\/ul>/g).length, 1);
  assert.ok(html.indexOf('</ul>') < html.indexOf('<p>After.</p>'));
});

/**
 * The guard that matters most: the converter is scoped to what the report
 * emits, so the thing to catch is the report growing a construct the converter
 * does not know. Anything left looking like Markdown in the body is that.
 */
test('a full report leaves no unconverted Markdown behind', () => {
  const report = [
    '# Store report — Tuesday, 11 August 2026',
    '',
    '## The headline',
    '',
    '**2 orders, 1,859.80 USD.** Average order 929.90 USD.',
    '',
    '_Revenue is gross — refunds are not synced._',
    '',
    '## New orders',
    '',
    '| Order | Total |',
    '|---|---|',
    '| #1006 | 1,774.95 USD |',
    '',
    '## Running low',
    '',
    '- **Gift Card** — $10: 0',
    '',
    '---',
    '',
    'Period 2026-08-11 to 2026-08-12 (exclusive), America/Argentina/Buenos_Aires.',
  ].join('\n');

  const body = markdownToHtml(report).split('<body>')[1];

  assert.ok(!/^#{1,3}\s/m.test(body), 'an unconverted heading survived');
  assert.ok(!/\*\*/.test(body), 'unconverted bold markers survived');
  assert.ok(!/^\|/m.test(body), 'an unconverted table row survived');
  assert.ok(!/^-\s/m.test(body), 'an unconverted bullet survived');
  assert.ok(!/^>/m.test(body), 'an unconverted blockquote survived');
});

test('a dollar amount is not mistaken for italics', () => {
  // "$10: 0" and "_Revenue_" live in the same document; underscores only pair
  // at word boundaries, so prices and SKUs pass through untouched.
  const html = markdownToHtml('- **Gift Card** — $10: 0');
  assert.ok(html.includes('$10: 0'));
  assert.ok(!html.includes('<em>'));
});

test('an SKU with underscores is not turned into italics', () => {
  const html = markdownToHtml('| SKU |\n|---|\n| sku_untracked_1 |');
  assert.ok(html.includes('sku_untracked_1'), 'an underscored SKU was mangled into markup');
});

// --------------------------------------------------------------------- saving --

test('saveReport writes Markdown named for the period', () => {
  const dir = scratch();
  try {
    const saved = saveReport('# Report\n\nBody.', singleDay, { dir });
    assert.equal(path.basename(saved.markdown), '2026-08-11.md');
    assert.equal(readFileSync(saved.markdown, 'utf8'), '# Report\n\nBody.\n');
    assert.equal(saved.pdf, null);
    assert.equal(saved.pdfError, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('re-running the same period overwrites rather than duplicating', () => {
  const dir = scratch();
  try {
    saveReport('# First', singleDay, { dir });
    const second = saveReport('# Second', singleDay, { dir });
    assert.equal(readFileSync(second.markdown, 'utf8'), '# Second\n');
    assert.equal(existsSync(path.join(dir, '2026-08-11.md')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the reports directory is created if it does not exist', () => {
  const dir = path.join(scratch(), 'nested', 'reports');
  try {
    const saved = saveReport('# Report', singleDay, { dir });
    assert.ok(existsSync(saved.markdown));
  } finally {
    rmSync(path.dirname(path.dirname(dir)), { recursive: true, force: true });
  }
});

test('--html writes a standalone page with no browser involved', () => {
  const dir = scratch();
  try {
    const saved = saveReport('# Store report\n\n- one', singleDay, { dir, html: true });
    assert.equal(path.basename(saved.html), '2026-08-11.html');
    const page = readFileSync(saved.html, 'utf8');
    assert.ok(page.startsWith('<!doctype html>'), 'the HTML is not a standalone document');
    assert.ok(page.includes('<style>'), 'styling is not inlined, so the file cannot travel alone');
    assert.ok(page.includes('<li>one</li>'));
    // No browser was needed, so nothing can have failed for want of one.
    assert.equal(saved.pdfError, null);
    assert.equal(saved.pdf, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the saved HTML is the same page the PDF is printed from', () => {
  const dir = scratch();
  try {
    // If these two ever diverge, the file you keep stops being evidence of what
    // the PDF contains — which is the whole reason there is only one converter.
    const saved = saveReport('# Store report\n\n**Bold.**', singleDay, { dir, html: true, pdf: true });
    assert.equal(readFileSync(saved.html, 'utf8'), markdownToHtml('# Store report\n\n**Bold.**', { title: 'Store report 2026-08-11' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown is still written when only --html is asked for', () => {
  const dir = scratch();
  try {
    const saved = saveReport('# Report', singleDay, { dir, html: true });
    assert.ok(existsSync(saved.markdown), 'the dependency-free artefact was skipped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing browser costs the PDF, never the report', () => {
  const dir = scratch();
  try {
    const result = htmlToPdf('<html><body>x</body></html>', path.join(dir, 'x.pdf'), { browser: null });
    assert.equal(result.ok, false);
    assert.match(result.reason, /REPORT_PDF_BROWSER/);
    assert.match(result.reason, /Markdown report was still written/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty file is not accepted as a PDF', () => {
  const dir = scratch();
  try {
    // A browser that exits cleanly having written nothing must not pass. The
    // artefact is the assertion, not the exit code.
    const result = htmlToPdf('<html></html>', path.join(dir, 'never-written.pdf'), {
      browser: process.execPath, // node, which ignores every flag and writes no PDF
      timeout: 20_000,
    });
    assert.equal(result.ok, false);
    assert.equal(existsSync(path.join(dir, 'never-written.pdf')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a PDF left over from an earlier run is not mistaken for this run's output", () => {
  const dir = scratch();
  try {
    const pdfPath = path.join(dir, 'stale.pdf');
    // A real-looking PDF from a previous run. This is the case every other PDF
    // test misses, because they all start from an empty directory: the print
    // failed, the leftover file still began with %PDF-, and the report
    // announced a save that had not happened.
    writeFileSync(pdfPath, '%PDF-1.4\nleft over from an earlier run\n');

    const result = htmlToPdf('<html></html>', pdfPath, {
      browser: process.execPath, // node, which ignores every flag and writes no PDF
      timeout: 20_000,
    });

    assert.equal(result.ok, false, 'a failed print must not report success');
    assert.equal(existsSync(pdfPath), false, "the earlier run's PDF must not survive as this one's");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a PDF that cannot be replaced is reported rather than announced as saved', () => {
  const dir = scratch();
  try {
    // Stands in for the real case — a PDF open in a viewer, which on Windows
    // holds an exclusive handle. A directory is the portable way to get a path
    // that exists and cannot be unlinked.
    const pdfPath = path.join(dir, 'locked.pdf');
    mkdirSync(pdfPath);

    const result = htmlToPdf('<html></html>', pdfPath, { browser: process.execPath, timeout: 20_000 });

    assert.equal(result.ok, false);
    assert.match(result.reason, /could not be replaced/);
    assert.match(result.reason, /open in another program/);
    assert.match(result.reason, /Markdown report was still written/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real conversion needs a browser, which not every machine has. Skipped
// rather than failed there — but when one exists, this is the check that the
// whole PDF path actually produces a PDF.
test('a real PDF is produced when a browser is available', { skip: findBrowser() ? false : 'no Chromium found' }, () => {
  const dir = scratch();
  try {
    const saved = saveReport('# Store report\n\n| A |\n|---|\n| one |', singleDay, { dir, pdf: true });
    assert.equal(saved.pdfError, null);
    assert.equal(path.basename(saved.pdf), '2026-08-11.pdf');
    assert.equal(readFileSync(saved.pdf).subarray(0, 5).toString('ascii'), '%PDF-');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
