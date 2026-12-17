#!/usr/bin/env node
// deploy-it leg runner. Zero dependencies. Core is target-agnostic: every target lives in the adapter.
//
//   node deploy-it.mjs status   [--adapter F]                       what the skill should do next (setup | run | reconfigure)
//   node deploy-it.mjs discover [--root DIR] [--json]               read-only scan for deploy evidence (file:line)
//   node deploy-it.mjs init     --from SETUP.json [--force] [--verified-by ACTOR]   write adapter.json + profile.md (OKF concept)
//   node deploy-it.mjs validate [--adapter F]
//   node deploy-it.mjs run      [--adapter F] [--after-rollback] [--result]
//   node deploy-it.mjs run      [--adapter F] --verify-only          runs ONLY each leg's verify; deploys nothing, writes nothing
//
// Deploy home: $DO_IT_HOME/deploy, else {repo}/.do-it/deploy (main checkout in a linked worktree), holding
// adapter.json, profile.md, last-run.json, router.lock. Decided by lib/do-it-paths.mjs (one-home CONTRACT 5):
// a project whose .do-it/deploy/ is empty and that still has .deploy-it/ reads AND writes .deploy-it/, with a notice.
//
// Adapter (deploy-it-adapter/1): { schema, lock?, legs: [{name, command, verify, rollback, risk, lock?, needs?, target?}] }
// LEG line (one JSON line per leg on stdout): {leg, state, evidence, sha256}
// Exit codes: DEPLOYED_VERIFIED 0, DEPLOYED_UNVERIFIED 0, HELD 3, FAILED 1, NEEDS_HUMAN 2. Run ESCALATED exits 2.
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve, join, relative, basename, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { doItHome, stageDirActive, stageNotice, heldLock } from './lib/do-it-paths.mjs';

export const SCHEMA = 'deploy-it-adapter/1';
export const STATES = ['DEPLOYED_VERIFIED', 'DEPLOYED_UNVERIFIED', 'HELD', 'FAILED', 'NEEDS_HUMAN'];
export const EXIT = { DEPLOYED_VERIFIED: 0, DEPLOYED_UNVERIFIED: 0, HELD: 3, FAILED: 1, NEEDS_HUMAN: 2 };
export const RUN_EXIT = { ...EXIT, ESCALATED: 2 };
const RISK = { low: 0, medium: 1, high: 2 };
const OK = new Set(['DEPLOYED_VERIFIED', 'DEPLOYED_UNVERIFIED']);

// ---------- adapter validation (schema + canary-first) ----------
export function validateAdapter(a) {
  const errors = [];
  if (!a || typeof a !== 'object') return ['adapter must be an object'];
  if (a.schema !== SCHEMA) errors.push(`schema must be "${SCHEMA}"`);
  if (!Array.isArray(a.legs) || a.legs.length < 1) { errors.push('legs must be a non-empty array'); return errors; }
  const seen = new Set();
  a.legs.forEach((l, i) => {
    const p = `legs[${i}]`;
    if (!l || typeof l !== 'object') return errors.push(`${p} must be an object`);
    for (const k of ['name', 'command']) if (typeof l[k] !== 'string' || !l[k]) errors.push(`${p}.${k} must be a non-empty string`);
    for (const k of ['verify', 'rollback']) {
      if (!(k in l)) errors.push(`${p}.${k} is required (string or null)`);
      else if (l[k] !== null && typeof l[k] !== 'string') errors.push(`${p}.${k} must be a string or null`);
    }
    if (!(l.risk in RISK)) errors.push(`${p}.risk must be low|medium|high`);
    if (l.name) { if (seen.has(l.name)) errors.push(`${p}.name "${l.name}" is duplicated`); seen.add(l.name); }
  });
  if (!errors.length) {
    const min = Math.min(...a.legs.map((l) => RISK[l.risk]));
    if (RISK[a.legs[0].risk] !== min) errors.push(`canary first: legs[0] "${a.legs[0].name}" is ${a.legs[0].risk} but a lower-risk leg exists; put the lowest-risk target first`);
  }
  return errors;
}

// ---------- leg execution ----------
const sh = (cmd, env) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8', env: { ...process.env, ...env } });
const done = (leg, state, evidence, sha256 = null) => ({ leg, line: { leg: leg.name, state, evidence, sha256 }, exit: EXIT[state] });
const held = (leg, lock) => done(leg, 'HELD', `router lock held: ${lock}`);

function lastJson(text) {
  for (const l of (text || '').trim().split('\n').reverse()) { try { const v = JSON.parse(l); if (v && typeof v === 'object') return v; } catch { /* next */ } }
  return null;
}

export function runLeg(leg, env = {}) {
  if (leg.lock && existsSync(leg.lock)) return held(leg, leg.lock);
  const missing = (leg.needs ?? []).filter((n) => !(n in env) && !process.env[n]);
  if (missing.length) return done(leg, 'NEEDS_HUMAN', `credential missing: ${missing.join(', ')}`);
  const run = sh(leg.command, env);
  if (run.status !== 0) return done(leg, 'FAILED', `command exit ${run.status}: ${(run.stderr || '').trim().slice(0, 200)}`);
  const claim = lastJson(run.stdout);
  if (!leg.verify) return done(leg, 'DEPLOYED_UNVERIFIED', 'no verify command declared', claim?.sha256 ?? null);
  // adversarial verify: re-read the target from scratch in a NEW process (no cached handle), compare to the claim
  const v = sh(leg.verify, { ...env, LEG_TARGET: claim?.target ?? leg.target ?? '', LEG_CLAIM_SHA256: claim?.sha256 ?? '' });
  if (v.status !== 0) return done(leg, 'FAILED', `verify exit ${v.status}`, claim?.sha256 ?? null);
  const found = v.stdout.trim();
  if (claim?.sha256 && found !== claim.sha256) return done(leg, 'FAILED', `expected ${claim.sha256} found ${found}`, found);
  return done(leg, 'DEPLOYED_VERIFIED', claim ? `re-read ${claim.target ?? leg.target ?? 'target'} matches claim` : 'verify passed', claim?.sha256 ?? null);
}

// ---------- whole deploy ----------
// Router lock first (nothing runs while held). Legs in order, stop at first non-success.
// Some pass + some fail => PARTIAL_FAILURE; compensation runs passed legs' rollback in reverse => ROLLED_BACK;
// a failing rollback => ESCALATED. afterRollback records ROLLED_BACK -> DEPLOYING and re-verifies every leg.
export function runDeploy(adapter, env = {}, { afterRollback = false, locks = [] } = {}) {
  const errors = validateAdapter(adapter);
  if (errors.length) return { status: 'INVALID', errors, results: [], trail: [], exit: 1 };
  const base = afterRollback ? ['ROLLED_BACK'] : [];
  const heldLock = [adapter.lock, ...locks].find((l) => l && existsSync(l));
  if (heldLock) {
    const results = adapter.legs.map((l) => held(l, heldLock));
    return { status: 'HELD', results, trail: [], exit: 3 };
  }
  const results = [];
  for (const leg of adapter.legs) {
    const r = runLeg(leg, env);
    results.push(r);
    if (!OK.has(r.line.state)) break;
  }
  const ok = results.filter((r) => OK.has(r.line.state));
  const bad = results.find((r) => !OK.has(r.line.state));
  if (!bad) return { status: 'DEPLOYING', results, trail: [...base, 'DEPLOYING'], exit: 0 };
  if (!ok.length) return { status: bad.line.state, results, trail: [...base, 'DEPLOYING'], exit: bad.exit };
  const trail = [...base, 'DEPLOYING', 'PARTIAL_FAILURE'];
  const rolled = [];
  for (const r of [...ok].reverse()) {
    if (!r.leg.rollback) continue;
    rolled.push(r.leg.name);
    if (sh(r.leg.rollback, env).status !== 0) {
      return { status: 'ESCALATED', results, rolled, trail: [...trail, 'ROLLED_BACK', 'ESCALATED'], exit: RUN_EXIT.ESCALATED };
    }
  }
  return { status: 'ROLLED_BACK', results, rolled, trail: [...trail, 'ROLLED_BACK'], exit: bad.exit };
}

// ---------- it-result/1 ----------
// The do-it home (results/ lives here). Anchor rules (DO_IT_PROJECT_DIR, DO_IT_HOME, worktrees) are the resolver's.
export function resolveDoItHome({ cwd = process.cwd(), env = process.env, project } = {}) {
  return doItHome({ cwd, env, project });
}

export function buildItResult(outcome, { runId = randomUUID(), headSha = null } = {}) {
  const st = outcome.status;
  const status = st === 'DEPLOYING' ? 'ok' : st === 'HELD' ? 'blocked' : (st === 'NEEDS_HUMAN' || st === 'ESCALATED') ? 'needs_human' : 'failed';
  const exit_code = { ok: 0, failed: 1, needs_human: 2, blocked: 3 }[status];
  const verdictOf = (s) => (s === 'DEPLOYED_VERIFIED' ? 'VERIFIED' : s === 'DEPLOYED_UNVERIFIED' ? 'IMPLEMENTED-NOT-VERIFIED' : 'BLOCKED');
  const verdicts = outcome.results.map((r) => ({ id: r.line.leg, verdict: verdictOf(r.line.state), evidence: r.line.evidence }));
  const allOk = status === 'ok';
  const run_verdict = allOk ? (verdicts.every((v) => v.verdict === 'VERIFIED') ? 'DONE_ALL_VERIFIED' : 'DONE_WITH_RESIDUALS') : 'BLOCKED';
  const pending_human = status === 'needs_human' ? outcome.results.filter((r) => ['NEEDS_HUMAN'].includes(r.line.state)).map((r) => r.line.evidence).concat(st === 'ESCALATED' ? ['rollback failed; manual compensation required'] : []) : [];
  return {
    schema: 'it-result/1', stage: 'deploy', run_id: runId, slice_id: null, version: 1, head_sha: headSha,
    status, exit_code, verdicts, run_verdict, next: allOk ? 'review' : 'resolve', pending_human,
    artifacts: [], resume: { trail: outcome.trail, rolled_back: outcome.rolled ?? [] }, tokens: null,
  };
}

export const SETUP_REQUIRED = 'deploy-it setup interview required';
export function setupRequiredResult({ runId = randomUUID(), headSha = null } = {}) {
  const r = buildItResult({ status: 'NEEDS_HUMAN', results: [], trail: [] }, { runId, headSha });
  r.pending_human = [SETUP_REQUIRED];
  return r;
}

export function writeItResult(result, home) {
  const dir = join(home, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `deploy-${result.run_id}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
  renameSync(tmp, file); // atomic: temp in same dir, then rename. This stage never writes state.json.
  return file;
}


// ---------- deploy home (one home: .do-it/deploy) ----------
export const VERSION = '1.3.0';

function gitTop(cwd) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

// The ONE deploy folder readers and writers use (CONTRACT 5): .do-it/deploy, or the legacy .deploy-it while the new
// folder holds nothing. `project` is only for a repo the caller named explicitly; never forward the host's project dir.
export function deployActive({ cwd = process.cwd(), env = process.env, project } = {}) {
  return stageDirActive('deploy', { cwd, env, project });
}
export function resolveDeployDir(opts = {}) {
  return deployActive(opts).dir;
}

// A router.lock in the new OR the legacy folder holds the deploy.
export function heldRouterLock({ cwd = process.cwd(), env = process.env, project } = {}) {
  return heldLock('deploy', 'router.lock', { cwd, env, project });
}

// --adapter wins; else the active deploy folder. stateDir is where last-run.json goes: next to an explicit adapter,
// otherwise the active deploy folder (so a project still on .deploy-it/ keeps all of its files there).
export function resolveAdapter({ adapter, cwd = process.cwd(), env = process.env, project } = {}) {
  const active = deployActive({ cwd, env, project });
  const deployDir = active.dir;
  const notice = stageNotice(active) ?? undefined;
  if (adapter) {
    const path = resolve(cwd, adapter);
    const legacyName = basename(dirname(path)) === '.deploy-it' && dirname(path) !== deployDir;
    return { path, source: 'flag', deployDir, stateDir: legacyName ? deployDir : dirname(path) };
  }
  const path = join(deployDir, 'adapter.json');
  if (existsSync(path)) return { path, source: active.legacy ? 'legacy' : 'home', deployDir, stateDir: deployDir, ...(notice ? { notice } : {}) };
  return { path, source: 'missing', deployDir, stateDir: deployDir, ...(notice ? { notice } : {}) };
}

// ---------- secrets guard ----------
// Credentials are recorded by NAME only. A value that looks like a live secret is refused before anything is written.
const SECRET_RE = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.)/;
export const looksSecret = (s) => SECRET_RE.test(String(s));
export const redact = (s) => (s == null ? s : String(s).replace(new RegExp(SECRET_RE.source, 'g'), '[REDACTED]'));
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

// ---------- discovery (read-only, deterministic) ----------
const SKIP_DIRS = new Set(['.git', 'node_modules', '.do-it', 'dist', 'build', '.next', 'vendor', 'coverage', '.venv', '__pycache__', '.terraform']);
// Real env/secret files are never opened, not even to hash them. Example env files hold names only and are read.
const SECRET_FILE = (n) => (/^\.env(\..*)?$/.test(n) && !/^\.env\.(example|sample|template|dist)$/.test(n)) || /\.(pem|key|p12|pfx|tfstate(\.backup)?|tfvars)$/.test(n);
const DEPLOY_WORD = /\b(deploy|release|publish|ship|rollout|rollback|promote|smoke|health|verify)\b/i;
const SCRIPT_WORD = /(deploy|release|publish|ship|rollout|rollback|promote|smoke|health|verify|start|build|preview)/i;
const CI_CMD = /(vercel|netlify|flyctl|fly deploy|railway|kubectl|helm |terraform (apply|plan)|docker (push|build)|docker compose|gcloud|aws (ecs|s3|lambda|cloudformation)|wrangler|firebase deploy|heroku|ssh |rsync|npm run (deploy|release)|make deploy)/i;
const SKILL_DEPLOY = /deploy|release|ship/i;

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const lines = (p) => readFileSync(p, 'utf8').split('\n');
const rel = (root, p) => relative(root, p).split(sep).join('/');
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };

// Directory digest: sorted "relpath sha256" of every file below (bounded), so a changed manifest dir is detectable.
function hashPath(root, p, limit = 500) {
  if (isFile(p)) return sha256File(p);
  const out = []; const walk = (d) => { for (const n of ls(d)) { if (out.length >= limit || SKIP_DIRS.has(n) || SECRET_FILE(n)) continue; const f = join(d, n); if (isDir(f)) walk(f); else if (isFile(f)) out.push(`${rel(root, f)} ${sha256File(f)}`); } };
  walk(p); return createHash('sha256').update(out.join('\n')).digest('hex');
}

// Package dirs scanned: the root plus one level of the usual monorepo folders.
function packageDirs(root) {
  const dirs = [root];
  for (const g of ['apps', 'services', 'packages', 'infra', 'deploy']) for (const n of ls(join(root, g))) if (isDir(join(root, g, n)) && !SKIP_DIRS.has(n)) dirs.push(join(root, g, n));
  return dirs;
}

export function discover(root) {
  root = resolve(root);
  const platforms = new Set(); const candidates = []; const env_names = new Map(); const inputs = new Set(); const skills = [];
  const add = (c) => { for (const k of ['name', 'command', 'detail']) if (c[k] != null) c[k] = redact(c[k]); candidates.push(c); inputs.add(c.evidence.split(':')[0]); };
  const envName = (n, ev) => { if (ENV_NAME.test(n) && !env_names.has(n)) env_names.set(n, ev); };
  const grepFile = (f, re, fn) => lines(f).forEach((l, i) => { const m = l.match(re); if (m) fn(l, i + 1, m); });

  for (const dir of packageDirs(root)) {
    const f = (n) => join(dir, n);
    // package.json scripts (line numbers found by scanning the raw text)
    if (isFile(f('package.json'))) {
      let pkg = null; try { pkg = JSON.parse(readFileSync(f('package.json'), 'utf8')); } catch { /* unparsable: skip */ }
      const ls_ = lines(f('package.json')); const at = (needle) => ls_.findIndex((l) => l.includes(needle)) + 1;
      const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
      if (deps.next) { platforms.add('nextjs'); add({ kind: 'framework', platform: 'nextjs', name: 'next', evidence: `${rel(root, f('package.json'))}:${at('"next"')}` }); }
      for (const [name, cmd] of Object.entries(pkg?.scripts ?? {})) {
        if (!SCRIPT_WORD.test(name)) continue;
        const runner = isFile(f('pnpm-lock.yaml')) ? 'pnpm' : isFile(f('yarn.lock')) ? 'yarn' : 'npm';
        const prefix = dir === root ? '' : `cd ${rel(root, dir)} && `;
        add({ kind: 'script', platform: null, name, command: `${prefix}${runner} run ${name}`, detail: cmd, evidence: `${rel(root, f('package.json'))}:${at(`"${name}"`)}` });
      }
    }
    // Container and platform manifests
    for (const n of ls(dir).filter((n) => /^Dockerfile(\..+)?$/.test(n))) {
      platforms.add('docker'); add({ kind: 'manifest', platform: 'docker', name: rel(root, f(n)), evidence: `${rel(root, f(n))}:1` });
      grepFile(f(n), /^\s*(HEALTHCHECK|EXPOSE)\b/i, (l, i) => add({ kind: 'hint', platform: 'docker', name: l.trim(), evidence: `${rel(root, f(n))}:${i}` }));
    }
    for (const n of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
      if (!isFile(f(n))) continue;
      platforms.add('compose'); const file = rel(root, f(n)); let inServices = false;
      grepFile(f(n), /.*/, (l, i) => {
        if (/^services:\s*$/.test(l)) { inServices = true; return; }
        if (/^\S/.test(l)) inServices = false;
        const m = inServices && l.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
        if (m) add({ kind: 'service', platform: 'compose', name: m[1], command: `docker compose -f ${file} up -d ${m[1]}`, inferred: true, evidence: `${file}:${i}` });
        if (/^\s+healthcheck:/.test(l)) add({ kind: 'hint', platform: 'compose', name: 'healthcheck', evidence: `${file}:${i}` });
      });
    }
    const platformFiles = [
      ['vercel.json', 'vercel', 'vercel deploy --prod'], ['netlify.toml', 'netlify', 'netlify deploy --prod'], ['fly.toml', 'fly', 'fly deploy'],
      ['railway.toml', 'railway', 'railway up'], ['railway.json', 'railway', 'railway up'], ['render.yaml', 'render', null],
      ['app.yaml', 'appengine', 'gcloud app deploy'], ['Procfile', 'procfile', null], ['serverless.yml', 'serverless', 'serverless deploy'],
      ['wrangler.toml', 'cloudflare', 'wrangler deploy'], ['firebase.json', 'firebase', 'firebase deploy'], ['amplify.yml', 'amplify', null],
    ];
    for (const [n, platform, cmd] of platformFiles) {
      if (!isFile(f(n))) continue;
      platforms.add(platform); const file = rel(root, f(n));
      add({ kind: 'manifest', platform, name: file, ...(cmd ? { command: dir === root ? cmd : `cd ${rel(root, dir)} && ${cmd}`, inferred: true } : {}), evidence: `${file}:1` });
      grepFile(f(n), /(health[_-]?check[_-]?path|healthcheckPath|\[\[?http_service|\[\[?services?\]|internal_port|^\s*app\s*=|^web:|^release:)/i, (l, i) => add({ kind: 'hint', platform, name: l.trim(), evidence: `${file}:${i}` }));
    }
    if (isDir(f('.vercel'))) platforms.add('vercel');
    // Makefile targets
    if (isFile(f('Makefile'))) grepFile(f('Makefile'), /^([A-Za-z0-9_.-]+):(?!=)/, (l, i, m) => {
      if (DEPLOY_WORD.test(m[1].replace(/[-_.]/g, ' '))) add({ kind: 'make', platform: null, name: m[1], command: `${dir === root ? '' : `cd ${rel(root, dir)} && `}make ${m[1]}`, evidence: `${rel(root, f('Makefile'))}:${i}` });
    });
    // Env var NAMES from example env files only. Real .env files are never opened.
    for (const n of ['.env.example', '.env.sample', '.env.template', '.env.dist']) {
      if (isFile(f(n))) grepFile(f(n), /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/, (l, i, m) => envName(m[1], `${rel(root, f(n))}:${i}`));
    }
  }
  // Infra directories
  for (const [d, platform] of [['k8s', 'kubernetes'], ['kubernetes', 'kubernetes'], ['helm', 'helm'], ['charts', 'helm'], ['terraform', 'terraform'], ['infra', 'infra'], ['deploy', 'deploy-dir'], ['ops', 'ops']]) {
    if (isDir(join(root, d))) { platforms.add(platform); add({ kind: 'infra', platform, name: `${d}/`, evidence: `${d}/:0` }); }
  }
  if (ls(root).some((n) => n.endsWith('.tf'))) { platforms.add('terraform'); add({ kind: 'infra', platform: 'terraform', name: '*.tf', evidence: `${ls(root).find((n) => n.endsWith('.tf'))}:1` }); }
  // Deploy-ish scripts in ops/, scripts/, bin/, deploy/
  for (const d of ['ops', 'scripts', 'bin', 'deploy']) for (const n of ls(join(root, d))) {
    const p = join(root, d, n);
    if (isFile(p) && DEPLOY_WORD.test(n.replace(/[-_.]/g, ' '))) add({ kind: 'script-file', platform: null, name: `${d}/${n}`, command: `./${d}/${n}`, evidence: `${d}/${n}:1` });
  }
  // CI workflows: deploy-shaped run lines, and secret NAMES (secrets.X)
  for (const n of ls(join(root, '.github', 'workflows')).filter((n) => /\.ya?ml$/.test(n))) {
    const p = join(root, '.github', 'workflows', n); const file = rel(root, p);
    grepFile(p, /.*/, (l, i) => {
      if (CI_CMD.test(l) || /^\s*(name|environment):.*\b(deploy|release|production|prod)\b/i.test(l)) add({ kind: 'ci', platform: 'github-actions', name: l.trim().slice(0, 160), evidence: `${file}:${i}` });
      for (const m of l.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)) if (m[1] !== 'GITHUB_TOKEN') envName(m[1], `${file}:${i}`);
    });
  }
  // Existing project deploy skills: name + description only
  for (const n of ls(join(root, '.claude', 'skills')).filter((n) => SKILL_DEPLOY.test(n))) {
    const p = join(root, '.claude', 'skills', n, 'SKILL.md'); if (!isFile(p)) continue;
    const fm = parseFrontmatter(readFileSync(p, 'utf8'));
    skills.push({ name: fm.data?.name ?? n, description: String(fm.data?.description ?? '').slice(0, 300), evidence: `${rel(root, p)}:1` });
    inputs.add(rel(root, p));
  }
  for (const [, ev] of env_names) inputs.add(ev.split(':')[0]);
  const sortedInputs = [...inputs].map((p) => p.replace(/\/$/, '')).filter((p) => p && existsSync(join(root, p))).sort()
    .map((p) => ({ path: p, sha256: hashPath(root, join(root, p)) }));
  return {
    schema: 'deploy-it-discovery/1', root,
    platforms: [...platforms].sort(),
    candidates,
    skills,
    env_names: [...env_names].map(([name, evidence]) => ({ name, evidence })).sort((a, b) => a.name.localeCompare(b.name)),
    inputs: sortedInputs,
  };
}

// ---------- OKF frontmatter (tiny YAML subset) ----------
// Reads `key: value` at the top level, where value is a JSON/flow value or a plain scalar, plus block lists
// (`- item`) and one level of nested `key: value`. deploy-it writes only JSON-compatible flow values, which every
// YAML parser accepts too.
function scalar(v) {
  v = v.trim(); if (v === '') return null;
  try { return JSON.parse(v); } catch { /* not JSON */ }
  const flow = v.match(/^\{(.*)\}$/) || v.match(/^\[(.*)\]$/);
  if (flow) {
    const parts = flow[1].split(',').map((x) => x.trim()).filter(Boolean);
    if (v.startsWith('[')) return parts.map(scalar);
    return Object.fromEntries(parts.map((p) => { const k = p.indexOf(':'); return [p.slice(0, k).trim().replace(/^["']|["']$/g, ''), scalar(p.slice(k + 1))]; }));
  }
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  if (v === 'true' || v === 'false') return v === 'true';
  if (v === 'null' || v === '~') return null;
  return v;
}

export function parseFrontmatter(text) {
  const all = String(text).split('\n');
  if (all[0].trim() !== '---') return { ok: false, error: 'frontmatter must start at line 1 with ---', data: null, body: text };
  const end = all.indexOf('---', 1) > 0 ? all.indexOf('---', 1) : all.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { ok: false, error: 'frontmatter is not closed with ---', data: null, body: text };
  const data = {}; let key = null;
  for (const l of all.slice(1, end)) {
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const top = l.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (top) { key = top[1]; data[key] = top[2].trim() === '' ? null : scalar(top[2]); continue; }
    const item = l.match(/^\s+-\s*(.*)$/);
    if (item && key) {
      if (!Array.isArray(data[key])) data[key] = [];
      const kv = item[1].match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      data[key].push(kv && !item[1].startsWith('{') ? { [kv[1]]: scalar(kv[2]) } : scalar(item[1]));
      continue;
    }
    const nested = l.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
    if (nested && key) {
      const cur = data[key];
      if (Array.isArray(cur) && cur.length && typeof cur.at(-1) === 'object') cur.at(-1)[nested[1]] = scalar(nested[2]);
      else { data[key] = cur && typeof cur === 'object' ? cur : {}; data[key][nested[1]] = scalar(nested[2]); }
    }
  }
  return { ok: true, data, body: all.slice(end + 1).join('\n') };
}

const OKF_KEYS = new Set(['type', 'title', 'description', 'resource', 'tags', 'sources', 'generated', 'verified', 'status', 'superseded_by', 'stale_after']);
export function validateProfile(text) {
  const fm = parseFrontmatter(text);
  if (!fm.ok) return { errors: [fm.error], warnings: [], data: null };
  const d = fm.data; const errors = []; const warnings = [];
  if (typeof d.type !== 'string' || !d.type.trim()) errors.push('type is required and must be a non-empty string');
  for (const k of Object.keys(d)) if (!OKF_KEYS.has(k) && !k.startsWith('x-deploy-it-')) warnings.push(`key "${k}" is not an OKF key and not x-deploy-it-*`);
  if (d.generated && (typeof d.generated !== 'object' || !d.generated.by)) errors.push('generated must be { by, at }');
  if (d.verified != null) for (const v of [].concat(d.verified)) if (!v || typeof v !== 'object' || !v.by || !v.at) errors.push('verified must be { by, at } (or a list of them)');
  if (d.sources != null && (!Array.isArray(d.sources) || d.sources.some((s) => !s || !s.resource))) errors.push('sources must be a list of { id, resource }');
  const ids = new Set((d.sources ?? []).map((s) => s?.id).filter(Boolean));
  for (const m of fm.body.matchAll(/\[\^([^\]]+)\]/g)) if (!ids.has(m[1])) errors.push(`footnote [^${m[1]}] has no sources entry with that id`);
  return { errors: [...new Set(errors)], warnings, data: d };
}

// ---------- staleness ----------
// The profile records x-deploy-it-inputs [{path, sha256}] (repo-relative). A changed or missing input, or a new
// deploy-relevant file that discovery now finds, means the profile may be stale: suggest --reconfigure.
export function checkStale(profileData, root) {
  const inputs = Array.isArray(profileData?.['x-deploy-it-inputs']) ? profileData['x-deploy-it-inputs'] : [];
  const changed = [];
  for (const { path, sha256 } of inputs) {
    const p = join(root, path);
    if (!existsSync(p)) changed.push({ path, why: 'missing' });
    else if (hashPath(root, p) !== sha256) changed.push({ path, why: 'changed' });
  }
  const known = new Set(inputs.map((i) => i.path));
  const added = discover(root).inputs.filter((i) => !known.has(i.path)).map((i) => i.path);
  return { stale: changed.length > 0 || added.length > 0, changed, added };
}

export function status({ adapter, cwd = process.cwd(), env = process.env, project } = {}) {
  const a = resolveAdapter({ adapter, cwd, env, project });
  const root = gitTop(cwd) ?? cwd;
  const profilePath = join(a.deployDir, 'profile.md');
  const out = { schema: 'deploy-it-status/1', version: VERSION, deploy_dir: a.deployDir, adapter: { path: a.path, source: a.source }, profile: { path: profilePath, exists: existsSync(profilePath) } };
  if (a.notice) out.notice = a.notice;
  if (a.source !== 'missing') {
    let parsed = null; try { parsed = JSON.parse(readFileSync(a.path, 'utf8')); } catch (e) { out.adapter.errors = [`cannot read: ${e.message}`]; }
    if (parsed) out.adapter.errors = validateAdapter(parsed);
  }
  if (out.profile.exists) {
    const v = validateProfile(readFileSync(profilePath, 'utf8'));
    out.profile.errors = v.errors; out.profile.warnings = v.warnings;
    if (v.data) out.profile.stale = checkStale(v.data, root);
  }
  out.next = a.source === 'missing' ? 'setup'
    : out.adapter.errors?.length ? 'fix-adapter'
    : out.profile.stale?.stale ? 'reconfigure-suggested' : 'run';
  return out;
}

// ---------- verify-only dry run ----------
// Runs ONLY each leg's verify in a fresh process. Never runs command or rollback; ignores locks
// (verify is read-only); writes no last-run.json and no it-result. Lines are marked mode: "verify-only".
export function verifyOnly(adapter, env = {}) {
  const results = adapter.legs.map((leg) => {
    const base = { leg: leg.name, mode: 'verify-only' };
    const missing = (leg.needs ?? []).filter((n) => !(n in env) && !process.env[n]);
    const note = missing.length ? `; credentials not set for the deploy: ${missing.join(', ')}` : '';
    if (!leg.verify) return { ...base, state: 'VERIFY_MISSING', evidence: `no verify declared; a deploy of this leg can only be DEPLOYED_UNVERIFIED${note}`, observed: null };
    const v = sh(leg.verify, { ...env, LEG_TARGET: leg.target ?? '', LEG_CLAIM_SHA256: '' });
    const observed = (v.stdout || '').trim().split('\n').at(-1)?.slice(0, 200) || null;
    return v.status === 0
      ? { ...base, state: 'VERIFY_PASSED', evidence: `verify exit 0${note}`, observed }
      : { ...base, state: 'VERIFY_FAILED', evidence: `verify exit ${v.status}: ${(v.stderr || '').trim().slice(0, 200)}${note}`, observed };
  });
  return { results, exit: results.some((r) => r.state === 'VERIFY_FAILED') ? 1 : 0 };
}

// ---------- init: write adapter.json + profile.md from a setup file ----------
// SETUP (deploy-it-setup/1): { adapter, profile: { title, description, tags?, body }, sources: [{ id, resource }] }
// resource is a repo-relative path; it is written as "/path" (OKF: a leading / resolves from the bundle root,
// which is the repo root). The CLI stamps type, generated and x-deploy-it-inputs so the model never hand-computes them.
const yq = (v) => JSON.stringify(v);
export function renderProfile(setup, { root, now = new Date().toISOString(), verifiedBy = null } = {}) {
  const p = setup.profile ?? {};
  const sources = (setup.sources ?? []).map((s) => ({ id: s.id, resource: '/' + String(s.resource).replace(/^\/+/, '') }));
  // Inputs = the cited sources plus everything discovery sees now, so a fresh profile is never reported stale.
  const paths = new Set([...(setup.sources ?? []).map((s) => String(s.resource).replace(/^\/+/, '').replace(/\/$/, '')), ...discover(root).inputs.map((i) => i.path)]);
  const inputs = [...paths].filter((r) => r && existsSync(join(root, r))).sort().map((path) => ({ path, sha256: hashPath(root, join(root, path)) }));
  const tags = p.tags ?? ['deploy', 'deploy-it'];
  let body = String(p.body ?? '').trim();
  const defined = new Set([...body.matchAll(/^\[\^([^\]]+)\]:/gm)].map((m) => m[1]));
  const cited = [...new Set([...body.matchAll(/\[\^([^\]]+)\](?!:)/g)].map((m) => m[1]))];
  const missingDefs = cited.filter((id) => !defined.has(id));
  if (missingDefs.length) {
    const byId = Object.fromEntries(sources.map((s) => [s.id, s.resource]));
    body += '\n\n' + missingDefs.map((id) => `[^${id}]: ${byId[id] ?? id}`).join('\n');
  }
  const fm = [
    '---',
    `type: ${yq('Deploy Profile')}`,
    `title: ${yq(p.title ?? 'Deploy profile')}`,
    `description: ${yq(p.description ?? 'How this project deploys, as deploy-it legs, and why.')}`,
    `tags: ${yq(tags)}`,
    `generated: { "by": ${yq(`deploy-it/${VERSION}`)}, "at": ${yq(now)} }`,
    'sources:',
    ...sources.map((s) => `  - { "id": ${yq(s.id)}, "resource": ${yq(s.resource)} }`),
    'x-deploy-it-inputs:',
    ...inputs.map((i) => `  - { "path": ${yq(i.path)}, "sha256": ${yq(i.sha256)} }`),
    ...(verifiedBy ? [`verified: { "by": ${yq(verifiedBy)}, "at": ${yq(now)} }`] : []),
    '---',
  ];
  if (!sources.length) fm.splice(fm.indexOf('sources:'), 1, 'sources: []');
  if (!inputs.length) fm.splice(fm.indexOf('x-deploy-it-inputs:'), 1, 'x-deploy-it-inputs: []');
  return `${fm.join('\n')}\n\n${body}\n`;
}

export function validateSetup(setup, root) {
  const errors = [];
  if (!setup || typeof setup !== 'object') return ['setup must be an object'];
  errors.push(...validateAdapter(setup.adapter).map((e) => `adapter: ${e}`));
  if (looksSecret(JSON.stringify(setup))) errors.push('setup contains what looks like a secret value; record credentials by NAME in needs[] only');
  for (const l of setup.adapter?.legs ?? []) for (const n of l?.needs ?? []) if (!ENV_NAME.test(n)) errors.push(`legs "${l.name}": needs entry "${n}" must be an env var NAME (A-Z, 0-9, _)`);
  const ids = new Set();
  for (const s of setup.sources ?? []) {
    if (!s?.id || !s?.resource) { errors.push('sources entries need id and resource'); continue; }
    if (ids.has(s.id)) errors.push(`sources id "${s.id}" is duplicated`); ids.add(s.id);
    if (!existsSync(join(root, String(s.resource).replace(/^\/+/, '')))) errors.push(`sources "${s.id}": ${s.resource} does not exist in the repo`);
  }
  return errors;
}

// verifiedBy: an OKF actor (e.g. "human:<handle>") passed ONLY when the user explicitly confirmed the profile.
export function init(setup, { cwd = process.cwd(), env = process.env, project, force = false, now, verifiedBy = null } = {}) {
  const root = gitTop(cwd) ?? cwd;
  const errors = validateSetup(setup, root);
  if (verifiedBy != null && (typeof verifiedBy !== 'string' || !/^\S+$/.test(verifiedBy) || looksSecret(verifiedBy))) errors.push('--verified-by must be a single actor token such as human:<handle>');
  if (errors.length) return { ok: false, errors };
  const active = deployActive({ cwd, env, project });
  const dir = active.dir; // a project still on .deploy-it/ gets its profile there
  const adapterPath = join(dir, 'adapter.json'); const profilePath = join(dir, 'profile.md');
  if (!force && (existsSync(adapterPath) || existsSync(profilePath))) return { ok: false, errors: [`${dir} already has a profile; pass --force (reconfigure) to replace it`] };
  const profile = renderProfile(setup, { root, now, verifiedBy });
  const pv = validateProfile(profile);
  if (pv.errors.length) return { ok: false, errors: pv.errors.map((e) => `profile: ${e}`) };
  mkdirSync(dir, { recursive: true });
  const put = (f, s) => { const t = `${f}.tmp-${process.pid}`; writeFileSync(t, s); renameSync(t, f); };
  put(adapterPath, JSON.stringify(setup.adapter, null, 2) + '\n');
  put(profilePath, profile);
  return { ok: true, adapter: adapterPath, profile: profilePath, warnings: pv.warnings, ...(stageNotice(active) ? { notice: stageNotice(active) } : {}) };
}

// ---------- CLI ----------
const USAGE = 'usage: deploy-it.mjs status|discover|init|validate|run [--adapter F] [--root DIR] [--json] [--from SETUP.json] [--force] [--verified-by ACTOR] [--verify-only] [--after-rollback] [--result]';

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const flag = (n) => rest.includes(n);
  if (!['status', 'discover', 'init', 'validate', 'run'].includes(cmd)) { console.error(USAGE); return 64; }

  if (cmd === 'discover') {
    const root = resolve(opt('--root') ?? gitTop(process.cwd()) ?? process.cwd());
    const d = discover(root);
    if (flag('--json')) { console.log(JSON.stringify(d, null, 2)); return 0; }
    console.log(`deploy-it discover: ${root}`);
    console.log(`platforms: ${d.platforms.join(', ') || 'none found'}`);
    for (const c of d.candidates) console.log(`  [${c.kind}${c.platform ? `/${c.platform}` : ''}] ${c.name}${c.command ? `  ->  ${c.command}${c.inferred ? ' (inferred)' : ''}` : ''}  (${c.evidence})`);
    for (const s of d.skills) console.log(`  [skill] ${s.name}: ${s.description}  (${s.evidence})`);
    if (d.env_names.length) console.log(`credential names: ${d.env_names.map((e) => `${e.name} (${e.evidence})`).join(', ')}`);
    return 0;
  }

  if (cmd === 'status') {
    const s = status({ adapter: opt('--adapter') });
    if (s.notice) console.error(`deploy-it: ${s.notice}`);
    if (s.next === 'reconfigure-suggested') console.error('deploy-it: deploy inputs changed since the profile was generated; consider /deploy-it --reconfigure');
    console.log(JSON.stringify(s, null, 2));
    return 0;
  }

  if (cmd === 'init') {
    const from = opt('--from');
    if (!from) { console.error('init needs --from SETUP.json'); return 64; }
    let setup; try { setup = JSON.parse(readFileSync(resolve(from), 'utf8')); } catch (e) { console.error(`cannot read setup ${from}: ${e.message}`); return 1; }
    const vb = opt('--verified-by');
    if (flag('--verified-by') && (!vb || vb.startsWith('--'))) { console.error('--verified-by needs an actor, e.g. human:<handle>'); return 64; }
    const r = init(setup, { force: flag('--force'), verifiedBy: vb ?? null });
    if (!r.ok) { for (const e of r.errors) console.error(`invalid: ${e}`); return 1; }
    if (r.notice) console.error(`deploy-it: ${r.notice}`);
    for (const w of r.warnings) console.error(`warning: ${w}`);
    console.log(JSON.stringify({ ok: true, adapter: r.adapter, profile: r.profile }));
    return 0;
  }

  const a = resolveAdapter({ adapter: opt('--adapter') });
  if (a.notice) console.error(`deploy-it: ${a.notice}`);
  if (a.source === 'missing') {
    console.error(`deploy-it: no adapter at ${a.path}. Run the first-run setup (/deploy-it) to create one; nothing was deployed.`);
    // As the do-it stage (DO_IT_HOME set or --result): leave a needs_human it-result so the conductor asks the owner.
    if (cmd === 'run' && !flag('--verify-only') && (flag('--result') || process.env.DO_IT_HOME)) {
      try { console.log(JSON.stringify({ it_result: writeItResult(setupRequiredResult(), resolveDoItHome()) })); } catch (e) { console.error(`it-result not written: ${e.message}`); }
    }
    return 2; // needs a human: the setup interview
  }
  let adapter;
  try { adapter = JSON.parse(readFileSync(a.path, 'utf8')); } catch (e) { console.error(`cannot read adapter ${a.path}: ${e.message}`); return 1; }
  const errors = validateAdapter(adapter);
  if (errors.length) { for (const e of errors) console.error(`invalid: ${e}`); return 1; }
  if (cmd === 'validate') {
    const out = { ok: true, legs: adapter.legs.length, adapter: a.path, source: a.source };
    const profilePath = join(a.source === 'flag' ? dirname(a.path) : a.deployDir, 'profile.md');
    if (existsSync(profilePath)) {
      const v = validateProfile(readFileSync(profilePath, 'utf8'));
      out.profile = { path: profilePath, ok: !v.errors.length };
      for (const e of v.errors) console.error(`profile: ${e}`);
      for (const w of v.warnings) console.error(`profile warning: ${w}`);
    }
    console.log(JSON.stringify(out));
    return 0;
  }
  if (flag('--verify-only')) {
    const v = verifyOnly(adapter);
    for (const r of v.results) console.log(JSON.stringify(r));
    console.log(JSON.stringify({ run: 'VERIFY_ONLY', deployed: false, passed: v.results.filter((r) => r.state === 'VERIFY_PASSED').length, failed: v.results.filter((r) => r.state === 'VERIFY_FAILED').length, missing: v.results.filter((r) => r.state === 'VERIFY_MISSING').length }));
    return v.exit; // nothing written: no last-run.json, no it-result
  }
  const stateFile = join(a.stateDir, 'last-run.json');
  const after = flag('--after-rollback');
  if (after) {
    let prev = null;
    for (const f of [stateFile]) { try { prev = JSON.parse(readFileSync(f, 'utf8')); break; } catch { /* next */ } }
    if (prev?.status !== 'ROLLED_BACK') { console.error(`--after-rollback requires last run ROLLED_BACK, found ${prev?.status ?? 'none'}`); return 1; }
  }
  // A router.lock in the new or the legacy folder is always honored for home/legacy adapters, and a relative
  // ".do-it/deploy/..." (or ".deploy-it/...") lock resolves into the deploy folder, so worktrees and DO_IT_HOME share one lock.
  const locks = [];
  if (a.source !== 'flag') locks.push(heldRouterLock() ?? join(a.deployDir, 'router.lock'));
  const rel = typeof adapter.lock === 'string' ? adapter.lock.match(/^\.(?:do-it\/deploy|deploy-it)\/(.+)$/) : null;
  if (rel) locks.push(heldLock('deploy', rel[1], {}) ?? join(a.deployDir, rel[1]));
  const out = runDeploy(adapter, {}, { afterRollback: after, locks });
  for (const r of out.results) console.log(JSON.stringify(r.line));
  console.log(JSON.stringify({ run: out.status, trail: out.trail, rolled_back: out.rolled ?? [] }));
  try { mkdirSync(a.stateDir, { recursive: true }); writeFileSync(stateFile, JSON.stringify({ status: out.status, trail: out.trail }) + '\n'); } catch { /* best effort */ }
  if (flag('--result') || process.env.DO_IT_HOME) {
    let sha = null; try { sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a repo */ }
    try { console.log(JSON.stringify({ it_result: writeItResult(buildItResult(out, { headSha: sha }), resolveDoItHome()) })); } catch (e) { console.error(`it-result not written: ${e.message}`); }
  }
  return out.exit;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
