import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validateAdapter, runLeg, runDeploy, buildItResult, writeItResult, resolveDoItHome, EXIT, STATES } from '../plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs';

const SCRIPT = new URL('../plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs', import.meta.url).pathname;
const EXAMPLE = new URL('../plugins/deploy-it/skills/deploy-it/examples/web-app-adapter.example.json', import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), 'deploy-it-'));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const leg = (name, o = {}) => ({ name, command: 'true', verify: 'echo ok', rollback: 'true', risk: 'low', ...o });
const ad = (...legs) => ({ schema: 'deploy-it-adapter/1', legs });

// a fake leg that "deploys" by writing a file and claiming its digest; verify re-reads the file
function fileLeg(dir, name, content, o = {}) {
  const f = join(dir, name);
  return leg(name, {
    command: `printf %s '${content}' > ${f}; echo '{"target":"${f}","sha256":"${sha(content)}"}'`,
    verify: `node -e "const c=require('crypto'),fs=require('fs');process.stdout.write(c.createHash('sha256').update(fs.readFileSync('${f}')).digest('hex'))"`,
    ...o,
  });
}
const log = (dir, name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');

test('adapter validation', async (t) => {
  await t.test('valid and example adapter pass', () => {
    assert.deepEqual(validateAdapter(ad(leg('a'))), []);
    assert.deepEqual(validateAdapter(JSON.parse(readFileSync(EXAMPLE, 'utf8'))), []);
  });
  await t.test('rejects bad schema, empty legs, missing fields, bad risk, dup names', () => {
    assert.ok(validateAdapter({ schema: 'x', legs: [leg('a')] }).some((e) => /schema/.test(e)));
    assert.ok(validateAdapter({ schema: 'deploy-it-adapter/1', legs: [] }).length);
    assert.ok(validateAdapter(ad({ name: 'a', command: 'true', risk: 'low' })).some((e) => /verify is required/.test(e)));
    assert.ok(validateAdapter(ad(leg('a', { risk: 'huge' }))).some((e) => /risk/.test(e)));
    assert.ok(validateAdapter(ad(leg('a'), leg('a'))).some((e) => /duplicated/.test(e)));
    assert.ok(validateAdapter(null).length);
  });
  await t.test('null verify and rollback are allowed', () => {
    assert.deepEqual(validateAdapter(ad(leg('a', { verify: null, rollback: null }))), []);
  });
  await t.test('canary first: lowest-risk leg must lead', () => {
    assert.ok(validateAdapter(ad(leg('p', { risk: 'high' }), leg('c', { risk: 'low' }))).some((e) => /canary first/.test(e)));
    assert.deepEqual(validateAdapter(ad(leg('c', { risk: 'low' }), leg('p', { risk: 'high' }))), []);
  });
});

test('result states and exit codes', async (t) => {
  assert.deepEqual(STATES, ['DEPLOYED_VERIFIED', 'DEPLOYED_UNVERIFIED', 'HELD', 'FAILED', 'NEEDS_HUMAN']);
  assert.deepEqual(EXIT, { DEPLOYED_VERIFIED: 0, DEPLOYED_UNVERIFIED: 0, HELD: 3, FAILED: 1, NEEDS_HUMAN: 2 });
  await t.test('DEPLOYED_VERIFIED', () => {
    const dir = tmp(); const r = runLeg(fileLeg(dir, 'a', 'v1'));
    assert.equal(r.line.state, 'DEPLOYED_VERIFIED'); assert.equal(r.exit, 0); assert.equal(r.line.sha256, sha('v1'));
    assert.deepEqual(Object.keys(r.line), ['leg', 'state', 'evidence', 'sha256']);
  });
  await t.test('DEPLOYED_UNVERIFIED when no verify', () => {
    const r = runLeg(leg('a', { verify: null })); assert.equal(r.line.state, 'DEPLOYED_UNVERIFIED'); assert.equal(r.exit, 0);
  });
  await t.test('HELD by leg lock', () => {
    const dir = tmp(); writeFileSync(join(dir, 'l'), '');
    const r = runLeg(leg('a', { lock: join(dir, 'l'), command: `touch ${join(dir, 'ran')}` }));
    assert.equal(r.line.state, 'HELD'); assert.equal(r.exit, 3); assert.equal(existsSync(join(dir, 'ran')), false);
  });
  await t.test('FAILED on command failure', () => {
    const r = runLeg(leg('a', { command: 'echo boom >&2; exit 7' }));
    assert.equal(r.line.state, 'FAILED'); assert.equal(r.exit, 1); assert.match(r.line.evidence, /exit 7.*boom/);
  });
  await t.test('FAILED on verify failure', () => {
    const r = runLeg(leg('a', { verify: 'exit 1' })); assert.equal(r.line.state, 'FAILED'); assert.match(r.line.evidence, /verify exit 1/);
  });
  await t.test('NEEDS_HUMAN on missing credential, satisfied when provided, command not run', () => {
    const dir = tmp(); const l = leg('a', { needs: ['DEPLOY_IT_FAKE_CRED'], command: `touch ${join(dir, 'ran')}` });
    const r = runLeg(l); assert.equal(r.line.state, 'NEEDS_HUMAN'); assert.equal(r.exit, 2); assert.equal(existsSync(join(dir, 'ran')), false);
    assert.equal(runLeg(l, { DEPLOY_IT_FAKE_CRED: 'x' }).line.state, 'DEPLOYED_VERIFIED');
  });
});

test('adversarial re-read verify', async (t) => {
  await t.test('digest mismatch is FAILED with expected A found B, never VERIFIED', () => {
    const dir = tmp(); const f = join(dir, 'f');
    // command claims digest of "good" but writes "evil"; verify re-reads the target fresh
    const l = leg('a', {
      command: `printf evil > ${f}; echo '{"target":"${f}","sha256":"${sha('good')}"}'`,
      verify: `node -e "const c=require('crypto'),fs=require('fs');process.stdout.write(c.createHash('sha256').update(fs.readFileSync('$LEG_TARGET')).digest('hex'))"`,
    });
    const r = runLeg(l);
    assert.equal(r.line.state, 'FAILED'); assert.equal(r.exit, 1);
    assert.equal(r.line.evidence, `expected ${sha('good')} found ${sha('evil')}`);
  });
  await t.test('verify sees LEG_TARGET and LEG_CLAIM_SHA256 from the claim', () => {
    const dir = tmp();
    const r = runLeg(leg('a', { command: `echo '{"target":"T1","sha256":"abc"}'`, verify: `printf %s "$LEG_CLAIM_SHA256"; [ "$LEG_TARGET" = T1 ]` }));
    assert.equal(r.line.state, 'DEPLOYED_VERIFIED'); assert.match(r.line.evidence, /re-read T1/);
  });
  await t.test('verify runs in a new process (no shared state with the command)', () => {
    const r = runLeg(leg('a', { command: `export CACHED=1; echo '{"target":"t","sha256":"x"}'`, verify: `printf %s "\${CACHED:-}x"` }));
    assert.equal(r.line.state, 'DEPLOYED_VERIFIED');
  });
});

test('runDeploy: lock, order, cascade', async (t) => {
  await t.test('all legs pass in order -> DEPLOYING exit 0', () => {
    const dir = tmp();
    const o = runDeploy(ad(leg('a', { command: `echo a >> ${dir}/o` }), leg('b', { risk: 'high', command: `echo b >> ${dir}/o` })));
    assert.equal(o.status, 'DEPLOYING'); assert.equal(o.exit, 0); assert.equal(log(dir, 'o'), 'a\nb\n'); assert.deepEqual(o.trail, ['DEPLOYING']);
  });
  await t.test('router lock first: held lock runs nothing, exit 3', () => {
    const dir = tmp(); writeFileSync(join(dir, 'router.lock'), '');
    const o = runDeploy({ ...ad(leg('a', { command: `touch ${dir}/ran` })), lock: join(dir, 'router.lock') });
    assert.equal(o.status, 'HELD'); assert.equal(o.exit, 3); assert.equal(existsSync(join(dir, 'ran')), false);
    assert.ok(o.results.every((r) => r.line.state === 'HELD'));
  });
  await t.test('invalid adapter runs nothing, exit 1', () => {
    const o = runDeploy({ schema: 'nope', legs: [] }); assert.equal(o.status, 'INVALID'); assert.equal(o.exit, 1);
  });
  await t.test('first leg fails: FAILED, nothing to roll back, later legs never run', () => {
    const dir = tmp();
    const o = runDeploy(ad(leg('a', { command: 'exit 1', rollback: `echo a >> ${dir}/rb` }), leg('b', { risk: 'high', command: `touch ${dir}/ran` })));
    assert.equal(o.status, 'FAILED'); assert.equal(o.exit, 1); assert.equal(existsSync(join(dir, 'ran')), false); assert.equal(log(dir, 'rb'), '');
  });
  await t.test('first leg NEEDS_HUMAN -> run NEEDS_HUMAN exit 2', () => {
    const o = runDeploy(ad(leg('a', { needs: ['DEPLOY_IT_FAKE_CRED'] }))); assert.equal(o.status, 'NEEDS_HUMAN'); assert.equal(o.exit, 2);
  });
  await t.test('cascade: pass,pass,fail -> rollback in REVERSE order -> ROLLED_BACK', () => {
    const dir = tmp(); const rb = (n) => `echo ${n} >> ${dir}/rb`;
    const o = runDeploy(ad(
      leg('a', { rollback: rb('a') }), leg('b', { risk: 'medium', rollback: rb('b') }),
      leg('c', { risk: 'high', command: 'exit 1', rollback: rb('c') }),
    ));
    assert.equal(o.status, 'ROLLED_BACK'); assert.equal(o.exit, 1);
    assert.deepEqual(o.trail, ['DEPLOYING', 'PARTIAL_FAILURE', 'ROLLED_BACK']);
    assert.equal(log(dir, 'rb'), 'b\na\n'); assert.deepEqual(o.rolled, ['b', 'a']);
  });
  await t.test('cascade triggered by an adversarial mismatch too', () => {
    const dir = tmp();
    const bad = leg('b', { risk: 'high', command: `echo '{"target":"t","sha256":"A"}'`, verify: 'printf B' });
    const o = runDeploy(ad(leg('a', { rollback: `echo a >> ${dir}/rb` }), bad));
    assert.equal(o.status, 'ROLLED_BACK'); assert.equal(log(dir, 'rb'), 'a\n');
  });
  await t.test('legs with null rollback are skipped during compensation', () => {
    const dir = tmp();
    const o = runDeploy(ad(leg('a', { rollback: null }), leg('b', { risk: 'medium', rollback: `echo b >> ${dir}/rb` }), leg('c', { risk: 'high', command: 'exit 1' })));
    assert.equal(o.status, 'ROLLED_BACK'); assert.equal(log(dir, 'rb'), 'b\n');
  });
  await t.test('failing rollback -> ESCALATED exit 2, remaining rollbacks stop', () => {
    const dir = tmp();
    const o = runDeploy(ad(leg('a', { rollback: `echo a >> ${dir}/rb` }), leg('b', { risk: 'medium', rollback: 'exit 1' }), leg('c', { risk: 'high', command: 'exit 1' })));
    assert.equal(o.status, 'ESCALATED'); assert.equal(o.exit, 2);
    assert.deepEqual(o.trail, ['DEPLOYING', 'PARTIAL_FAILURE', 'ROLLED_BACK', 'ESCALATED']); assert.equal(log(dir, 'rb'), '');
  });
  await t.test('HELD mid-run (leg lock) triggers cascade, exit 3 preserved', () => {
    const dir = tmp(); writeFileSync(join(dir, 'l'), '');
    const o = runDeploy(ad(leg('a', { rollback: `echo a >> ${dir}/rb` }), leg('b', { risk: 'high', lock: join(dir, 'l') })));
    assert.equal(o.status, 'ROLLED_BACK'); assert.equal(o.exit, 3); assert.equal(log(dir, 'rb'), 'a\n');
  });
  await t.test('recovery: afterRollback records ROLLED_BACK -> DEPLOYING and re-verifies every leg', () => {
    const dir = tmp();
    const o = runDeploy(ad(fileLeg(dir, 'a', 'v2'), fileLeg(dir, 'b', 'v2', { risk: 'high' })), {}, { afterRollback: true });
    assert.equal(o.status, 'DEPLOYING'); assert.deepEqual(o.trail, ['ROLLED_BACK', 'DEPLOYING']);
    assert.deepEqual(o.results.map((r) => r.line.state), ['DEPLOYED_VERIFIED', 'DEPLOYED_VERIFIED']);
  });
  await t.test('recovery that fails again cascades again', () => {
    const o = runDeploy(ad(leg('a'), leg('b', { risk: 'high', command: 'exit 1' })), {}, { afterRollback: true });
    assert.deepEqual(o.trail, ['ROLLED_BACK', 'DEPLOYING', 'PARTIAL_FAILURE', 'ROLLED_BACK']);
  });
});

test('it-result/1', async (t) => {
  const FIELDS = ['schema', 'stage', 'run_id', 'slice_id', 'version', 'head_sha', 'status', 'exit_code', 'verdicts', 'run_verdict', 'next', 'pending_human', 'artifacts', 'resume', 'tokens'];
  await t.test('ok / verified', () => {
    const r = buildItResult(runDeploy(ad(leg('a'))));
    assert.deepEqual(Object.keys(r), FIELDS); assert.equal(r.schema, 'it-result/1');
    assert.equal(r.status, 'ok'); assert.equal(r.exit_code, 0); assert.equal(r.run_verdict, 'DONE_ALL_VERIFIED'); assert.equal(r.verdicts[0].verdict, 'VERIFIED');
  });
  await t.test('unverified leg -> DONE_WITH_RESIDUALS', () => {
    const r = buildItResult(runDeploy(ad(leg('a', { verify: null }))));
    assert.equal(r.run_verdict, 'DONE_WITH_RESIDUALS'); assert.equal(r.verdicts[0].verdict, 'IMPLEMENTED-NOT-VERIFIED');
  });
  await t.test('failed / needs_human / blocked / escalated mappings', () => {
    assert.deepEqual([buildItResult(runDeploy(ad(leg('a', { command: 'exit 1' })))).status, buildItResult(runDeploy(ad(leg('a', { command: 'exit 1' })))).exit_code], ['failed', 1]);
    const nh = buildItResult(runDeploy(ad(leg('a', { needs: ['DEPLOY_IT_FAKE_CRED'] }))));
    assert.equal(nh.status, 'needs_human'); assert.equal(nh.exit_code, 2); assert.equal(nh.pending_human.length, 1);
    const d = tmp(); writeFileSync(join(d, 'l'), '');
    const bl = buildItResult(runDeploy({ ...ad(leg('a')), lock: join(d, 'l') }));
    assert.equal(bl.status, 'blocked'); assert.equal(bl.exit_code, 3); assert.equal(bl.run_verdict, 'BLOCKED');
    const es = buildItResult(runDeploy(ad(leg('a', { rollback: 'exit 1' }), leg('b', { risk: 'high', command: 'exit 1' }))));
    assert.equal(es.status, 'needs_human'); assert.equal(es.exit_code, 2); assert.deepEqual(es.resume.trail.at(-1), 'ESCALATED');
  });
  await t.test('atomic write: final file only, no temp left, valid JSON', () => {
    const home = tmp(); const r = buildItResult(runDeploy(ad(leg('a'))), { runId: 'r1' });
    const f = writeItResult(r, home);
    assert.equal(f, join(home, 'results', 'deploy-r1.json')); assert.deepEqual(readdirSync(join(home, 'results')), ['deploy-r1.json']);
    assert.equal(JSON.parse(readFileSync(f, 'utf8')).run_id, 'r1');
  });
  await t.test('DO_IT_HOME resolution', () => {
    assert.equal(resolveDoItHome({ cwd: '/', env: { DO_IT_HOME: '/x/y' } }), '/x/y');
    const repo = tmp(); spawnSync('git', ['init', '-q'], { cwd: repo });
    assert.match(resolveDoItHome({ cwd: repo, env: {} }), /\.do-it$/);
  });
});

test('CLI exit codes and stdout', async (t) => {
  const run = (adapter, args = [], env = {}) => {
    const dir = tmp(); writeFileSync(join(dir, 'adapter.json'), JSON.stringify(adapter));
    const p = spawnSync('node', [SCRIPT, ...args, '--adapter', join(dir, 'adapter.json')], { encoding: 'utf8', env: { ...process.env, DO_IT_HOME: '', ...env } });
    return { ...p, dir };
  };
  await t.test('validate ok 0 / invalid 1 / usage 64', () => {
    assert.equal(run(ad(leg('a')), ['validate']).status, 0);
    assert.equal(run({ schema: 'x' }, ['validate']).status, 1);
    assert.equal(spawnSync('node', [SCRIPT, 'bogus']).status, 64);
  });
  await t.test('run emits one LEG JSON line per leg and exits with the state code', () => {
    const p = run(ad(leg('a'), leg('b', { risk: 'high', verify: null })), ['run']);
    const lines = p.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.slice(0, 2).map((l) => l.state), ['DEPLOYED_VERIFIED', 'DEPLOYED_UNVERIFIED']); assert.equal(p.status, 0);
  });
  await t.test('exit 1 FAILED, 2 NEEDS_HUMAN, 3 HELD', () => {
    assert.equal(run(ad(leg('a', { command: 'exit 1' })), ['run']).status, 1);
    assert.equal(run(ad(leg('a', { needs: ['DEPLOY_IT_FAKE_CRED'] })), ['run']).status, 2);
    const d = tmp(); writeFileSync(join(d, 'l'), '');
    assert.equal(run({ ...ad(leg('a')), lock: join(d, 'l') }, ['run']).status, 3);
  });
  await t.test('--result writes it-result/1 under DO_IT_HOME', () => {
    const home = tmp(); const p = run(ad(leg('a')), ['run', '--result'], { DO_IT_HOME: home });
    assert.equal(p.status, 0); const files = readdirSync(join(home, 'results'));
    assert.equal(files.length, 1); assert.equal(JSON.parse(readFileSync(join(home, 'results', files[0]), 'utf8')).schema, 'it-result/1');
  });
  await t.test('--after-rollback needs a prior ROLLED_BACK; full cascade across runs', () => {
    const dir = tmp(); const A = join(dir, 'adapter.json'); const flag = join(dir, 'fixed');
    writeFileSync(A, JSON.stringify(ad(leg('a', { rollback: `echo a >> ${dir}/rb` }), leg('b', { risk: 'high', command: `test -e ${flag}` }))));
    const go = (...a) => spawnSync('node', [SCRIPT, 'run', '--adapter', A, ...a], { encoding: 'utf8', env: { ...process.env, DO_IT_HOME: '' } });
    assert.equal(go('--after-rollback').status, 1); // no prior run
    assert.equal(go().status, 1); // fails, rolled back
    assert.match(readFileSync(join(dir, 'last-run.json'), 'utf8'), /ROLLED_BACK/);
    writeFileSync(flag, ''); const r = go('--after-rollback');
    assert.equal(r.status, 0); assert.match(r.stdout, /"trail":\["ROLLED_BACK","DEPLOYING"\]/);
  });
});
