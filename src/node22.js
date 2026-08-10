/**
 * Finding a Node 22+ runtime, wherever this happens to be running.
 *
 * Two things in this project hard-require Node 22:
 *
 *   - `@supabase/supabase-js` builds a realtime client inside `createClient()`,
 *     which needs a native `WebSocket`. Node gained one in 22. On Node 20 the
 *     failure reads "native WebSocket not found", several layers from the cause.
 *   - `node --test` only learned to expand glob patterns in Node 21, so the
 *     unit-test hook silently cannot find `test/*.test.js` on Node 20.
 *
 * The repo pins the version in `.node-version` and declares it in
 * `package.json` engines, but neither of those switches the Node that a shell
 * has already resolved — and the analyst agent's only tool is a bare
 * `node bin/query.js` in whatever shell it is handed.
 *
 * So: if we are already on 22+, everything here is a no-op. If not, we look for
 * a version manager that can supply one. If none can, callers report that
 * clearly rather than guessing.
 *
 * This module deliberately imports nothing but node:child_process, so it is
 * safe to load on the old runtime we are trying to escape.
 */

import { spawnSync } from 'node:child_process';

export const REQUIRED_MAJOR = 22;

export function currentMajor() {
  return Number.parseInt(process.versions.node.split('.')[0], 10);
}

export function isSupported() {
  return currentMajor() >= REQUIRED_MAJOR;
}

/**
 * Ways to reach a modern Node, most explicit first. `NODE22` is the escape
 * hatch for anyone whose setup none of these cover.
 */
function candidates() {
  return [
    process.env.NODE22 && { command: process.env.NODE22, args: [] },
    { command: 'fnm', args: ['exec', `--using=${REQUIRED_MAJOR}`, '--', 'node'] },
    { command: 'nvm', args: ['exec', String(REQUIRED_MAJOR), 'node'] },
    { command: 'volta', args: ['run', '--node', String(REQUIRED_MAJOR), 'node'] },
  ].filter(Boolean);
}

/**
 * Quote an argument for a Windows shell.
 *
 * `spawnSync` with `shell: true` concatenates argv into one command string
 * without quoting it, so any path containing a space — "…/Proyectos 2026/…",
 * say — arrives as two arguments. Node's own escaping only applies when it
 * spawns the executable directly.
 */
export function quoteForShell(arg) {
  const value = String(arg);
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
}

/**
 * Run `node <args>` on a supported runtime, synchronously.
 *
 * If this process already qualifies we just use it. Otherwise each candidate is
 * tried in turn; a missing version manager (ENOENT) moves on to the next.
 *
 * Returns the child's result, or null if no supported runtime was reachable.
 */
export function spawnOnNode22(args, options = {}) {
  const spawnOptions = { stdio: 'inherit', ...options };

  if (isSupported()) {
    return spawnSync(process.execPath, args, spawnOptions);
  }

  // Version managers are shell shims on Windows, so they need a shell — which
  // means we have to do the quoting ourselves.
  const useShell = process.platform === 'win32';

  for (const { command, args: prefix } of candidates()) {
    const argv = [...prefix, ...args];
    const result = spawnSync(
      useShell ? quoteForShell(command) : command,
      useShell ? argv.map(quoteForShell) : argv,
      { ...spawnOptions, shell: useShell }
    );
    if (result.error) continue;
    return result;
  }

  return null;
}

/** The message to show when no supported runtime could be found. */
export function unsupportedRuntimeMessage() {
  return (
    `This project needs Node ${REQUIRED_MAJOR}+, but this shell resolves Node ${process.versions.node} ` +
    `and no version manager (fnm, nvm, volta) could supply one. ` +
    `Switch Node — the repo pins it in .node-version — or set NODE22 to a Node ${REQUIRED_MAJOR}+ binary.`
  );
}
