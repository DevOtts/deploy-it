#!/usr/bin/env node
// deploy-it leg runner. Zero dependencies. Core is target-agnostic: every target lives in the adapter.
//
//   node deploy-it.mjs validate [--adapter F]
//   node deploy-it.mjs run      [--adapter F] [--after-rollback] [--result]
//
// Adapter (deploy-it-adapter/1): { schema, lock?, legs: [{name, command, verify, rollback, risk, lock?, needs?, target?}] }
// LEG line (one JSON line per leg on stdout): {leg, state, evidence, sha256}
// Exit codes: DEPLOYED_VERIFIED 0, DEPLOYED_UNVERIFIED 0, HELD 3, FAILED 1, NEEDS_HUMAN 2. Run ESCALATED exits 2.
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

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
export function runDeploy(adapter, env = {}, { afterRollback = false } = {}) {
  const errors = validateAdapter(adapter);
  if (errors.length) return { status: 'INVALID', errors, results: [], trail: [], exit: 1 };
  const base = afterRollback ? ['ROLLED_BACK'] : [];
  if (adapter.lock && existsSync(adapter.lock)) {
    const results = adapter.legs.map((l) => held(l, adapter.lock));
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
export function resolveDoItHome({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.DO_IT_HOME) return env.DO_IT_HOME;
  const common = resolve(cwd, execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim());
  return resolve(dirname(common), '.do-it');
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

export function writeItResult(result, home) {
  const dir = join(home, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `deploy-${result.run_id}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
  renameSync(tmp, file); // atomic: temp in same dir, then rename. This stage never writes state.json.
  return file;
}

// ---------- CLI ----------
function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const adapterPath = resolve(opt('--adapter') ?? '.deploy-it/adapter.json');
  if (!['validate', 'run'].includes(cmd)) { console.error('usage: deploy-it.mjs validate|run [--adapter F] [--after-rollback] [--result]'); return 64; }
  let adapter;
  try { adapter = JSON.parse(readFileSync(adapterPath, 'utf8')); } catch (e) { console.error(`cannot read adapter ${adapterPath}: ${e.message}`); return 1; }
  const errors = validateAdapter(adapter);
  if (errors.length) { for (const e of errors) console.error(`invalid: ${e}`); return 1; }
  if (cmd === 'validate') { console.log(JSON.stringify({ ok: true, legs: adapter.legs.length })); return 0; }
  const stateFile = join(dirname(adapterPath), 'last-run.json');
  const after = rest.includes('--after-rollback');
  if (after) {
    let prev = null; try { prev = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* none */ }
    if (prev?.status !== 'ROLLED_BACK') { console.error(`--after-rollback requires last run ROLLED_BACK, found ${prev?.status ?? 'none'}`); return 1; }
  }
  const out = runDeploy(adapter, {}, { afterRollback: after });
  for (const r of out.results) console.log(JSON.stringify(r.line));
  console.log(JSON.stringify({ run: out.status, trail: out.trail, rolled_back: out.rolled ?? [] }));
  try { writeFileSync(stateFile, JSON.stringify({ status: out.status, trail: out.trail }) + '\n'); } catch { /* best effort */ }
  if (rest.includes('--result') || process.env.DO_IT_HOME) {
    let sha = null; try { sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a repo */ }
    try { console.log(JSON.stringify({ it_result: writeItResult(buildItResult(out, { headSha: sha }), resolveDoItHome()) })); } catch (e) { console.error(`it-result not written: ${e.message}`); }
  }
  return out.exit;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
