/**
 * The runtime guard exists because the analyst agent's only tool is a bare
 * `node bin/query.js`, run in whatever shell it is handed. If that shell
 * resolves Node 20, supabase-js fails with "native WebSocket not found" and the
 * agent is left with no way to answer anything.
 *
 * The quoting below is not incidental: this repo lives under a path containing
 * a space ("Proyectos 2026"), and spawnSync with `shell: true` does no quoting
 * of its own, so an unquoted re-exec silently truncated the script path.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { REQUIRED_MAJOR, currentMajor, isSupported, quoteForShell } from '../src/node22.js';

test('the required major version matches what supabase-js and --test need', () => {
  assert.equal(REQUIRED_MAJOR, 22);
});

test('the suite itself runs on a supported runtime', () => {
  // If this fails, the guard did not do its job before the tests started.
  assert.ok(isSupported(), `tests are running on Node ${process.versions.node}, below ${REQUIRED_MAJOR}`);
  assert.ok(currentMajor() >= REQUIRED_MAJOR);
});

test('arguments without spaces or quotes are left alone', () => {
  assert.equal(quoteForShell('node'), 'node');
  assert.equal(quoteForShell('--range=this_week'), '--range=this_week');
  assert.equal(quoteForShell('bin/query.js'), 'bin/query.js');
});

test('a path containing a space is quoted as one argument', () => {
  // The real failure: "…/Proyectos 2026/acentecom - test/bin/query.js" arrived
  // as three arguments, and Node reported "Cannot find module …/Proyectos".
  const path = 'C:\\Users\\gusta\\Proyectos 2026\\acentecom - test\\bin\\query.js';
  assert.equal(quoteForShell(path), `"${path}"`);
});

test('embedded quotes are escaped rather than closing the argument', () => {
  assert.equal(quoteForShell('say "hi"'), '"say \\"hi\\""');
});

test('a trailing backslash cannot escape the closing quote', () => {
  // "C:\dir\" would otherwise escape the quote and swallow the next argument.
  const quoted = quoteForShell('C:\\dir with space\\');
  assert.ok(quoted.endsWith('\\\\"'), `trailing backslash left unescaped: ${quoted}`);
});

test('an order name with a hash survives quoting unchanged', () => {
  // --order-name="#1001" is the one query argument users type by hand.
  assert.equal(quoteForShell('--order-name=#1001'), '--order-name=#1001');
});
