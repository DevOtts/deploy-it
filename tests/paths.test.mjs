// one-home CONTRACT 4: the vendored resolver is byte-identical to the canonical one and passes the golden vectors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { test } from 'node:test';
import * as js from '../plugins/deploy-it/skills/deploy-it/scripts/lib/do-it-paths.mjs';
import { runVectors } from './paths/vectors-runner.mjs';

const sha = (u) => createHash('sha256').update(readFileSync(u)).digest('hex');
// Pins of the canonical files (do-it core/paths, resolver 1.3.0). Never edit the vendored copies: re-copy and re-pin.
const PINS = {
  '../plugins/deploy-it/skills/deploy-it/scripts/lib/do-it-paths.mjs': '19b59ace87649825bae9c3605b3657008b4973cb9b9d1002fac43427baf6553d',
  './paths/vectors.json': '1fdbb13a9f0343fb439489475fa866c11998bdeb380e12f5fd0d98b2262f1ffd',
  './paths/vectors-runner.mjs': '973811ae08f0748e84341b032611657843d8345017867db09c337253b7535517',
};

test('vendored do-it-paths files match their pinned sha256', () => {
  for (const [rel, pin] of Object.entries(PINS)) assert.equal(sha(new URL(rel, import.meta.url)), pin, rel);
  assert.equal(js.DO_IT_PATHS_VERSION, '1.3.0');
});

test('do-it-paths vectors', (t) => {
  const r = runVectors({ vectorsFile: new URL('./paths/vectors.json', import.meta.url).pathname, js, pyDir: null, tmp: realpathSync(process.env.TMPDIR || '/tmp') });
  assert.ok(r.cases >= 20, 'cases: ' + r.cases);
  assert.deepEqual(r.failures, []);
  if (r.python === 'missing') t.diagnostic('IMPLEMENTED-NOT-VERIFIED: python3 missing');
});

// Grep gate: the old prefix may appear only in the vendored resolver, tests, the changelog and prose that explains the
// fallback. The runner must never build a path to it by itself: every location comes from the resolver.
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
test('no script hard-codes a path into the legacy .deploy-it folder', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { if (['.git', 'node_modules', 'tests', 'lib'].includes(n)) continue; const p = join(d, n); statSync(p).isDirectory() ? walk(p) : /\.(mjs|js|json|sh)$/.test(n) && files.push(p); } };
  walk(join(root, 'plugins'));
  const hits = [];
  for (const f of files) readFileSync(f, 'utf8').split('\n').forEach((l, i) => {
    if (!/\.deploy-it/.test(l) || /^\s*\/\//.test(l)) return;
    // Allowed: matching a legacy name (never building a write path to it) and the lock-prefix rewrite.
    if (/join\([^)]*['"`]\.deploy-it/.test(l) || /writeFileSync|mkdirSync|renameSync/.test(l)) hits.push(`${relative(root, f)}:${i + 1}: ${l.trim()}`);
  });
  assert.deepEqual(hits, []);
});
