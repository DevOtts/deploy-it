// First-run setup: deploy home resolution, legacy read fallback, discovery, verify-only, init + OKF profile, staleness.
// Every fixture repo is built in a temp dir from inline strings (no committed fixtures, no real deploys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  resolveDeployDir, resolveAdapter, discover, verifyOnly, init, renderProfile, validateProfile, parseFrontmatter,
  checkStale, status, looksSecret, VERSION,
} from '../plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs';

const SCRIPT = new URL('../plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs', import.meta.url).pathname;
const ROOT = new URL('..', import.meta.url).pathname;
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'deploy-it-setup-')));
const put = (root, files) => { for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); } return root; };
const gitRepo = (files = {}) => { const r = tmp(); spawnSync('git', ['init', '-q'], { cwd: r }); return put(r, files); };
const NOHOME = { DO_IT_HOME: '' };
const leg = (name, o = {}) => ({ name, command: 'true', verify: 'echo ok', rollback: 'true', risk: 'low', ...o });
const ad = (...legs) => ({ schema: 'deploy-it-adapter/1', legs });
const cli = (args, cwd, env = {}) => spawnSync('node', [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DO_IT_HOME: '', DO_IT_PROJECT_DIR: '', ...env } });

// Tiny dependency-free OKF check, independent of the runner's parser: frontmatter opens on line 1,
// closes with ---, and carries a non-empty `type`.
function okfCheck(text) {
  const ls = text.split('\n');
  if (ls[0] !== '---') return 'frontmatter must start at line 1';
  const end = ls.indexOf('---', 1); if (end < 0) return 'frontmatter not closed';
  const type = ls.slice(1, end).map((l) => l.match(/^type:\s*(.+)$/)).find(Boolean);
  if (!type) return 'type missing';
  const v = type[1].trim().replace(/^["']|["']$/g, '');
  return v ? null : 'type empty';
}

const NEXT_VERCEL = {
  'package.json': JSON.stringify({ name: 'web', scripts: { dev: 'next dev', build: 'next build', deploy: 'vercel deploy --prod', 'smoke:prod': 'node smoke.js' }, dependencies: { next: '15.0.0', react: '19.0.0' } }, null, 2),
  'vercel.json': JSON.stringify({ framework: 'nextjs' }, null, 2),
  '.env.example': 'NEXT_PUBLIC_API_URL=\nVERCEL_TOKEN=\n',
  '.env': 'VERCEL_TOKEN=sentinel-value-must-never-appear\n',
  '.github/workflows/deploy.yml': 'name: deploy production\non: push\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx vercel deploy --prod --token ${{ secrets.VERCEL_TOKEN }}\n',
};
const DOCKER_COMPOSE = {
  Dockerfile: 'FROM node:22\nEXPOSE 8080\nHEALTHCHECK CMD curl -f http://localhost:8080/health\n',
  'docker-compose.yml': 'services:\n  api:\n    build: .\n    healthcheck:\n      test: ["CMD", "curl", "-f", "http://localhost:8080/health"]\n  worker:\n    build: .\n',
  Makefile: 'build:\n\tdocker build .\ndeploy:\n\tdocker compose up -d\nrollback:\n\t./ops/rollback.sh\n',
  'ops/deploy.sh': '#!/bin/sh\n', 'ops/rollback.sh': '#!/bin/sh\n',
};
const SKILL_REPO = {
  'README.md': '# app\n',
  '.claude/skills/x-deploy/SKILL.md': '---\nname: x-deploy\ndescription: "Deploys the app to the cluster and checks /health"\n---\n\n# x-deploy\n',
  '.claude/skills/notes/SKILL.md': '---\nname: notes\ndescription: unrelated\n---\n',
};

test('deploy home resolution', async (t) => {
  await t.test('DO_IT_HOME set -> $DO_IT_HOME/deploy', () => {
    assert.equal(resolveDeployDir({ cwd: '/', env: { DO_IT_HOME: '/x/home' } }), '/x/home/deploy');
  });
  await t.test('empty DO_IT_HOME counts as unset -> {repo}/.do-it/deploy', () => {
    const r = gitRepo(); assert.equal(resolveDeployDir({ cwd: r, env: NOHOME }), join(r, '.do-it', 'deploy'));
  });
  await t.test('outside a git repo -> cwd/.do-it/deploy', () => {
    const d = tmp(); assert.equal(resolveDeployDir({ cwd: d, env: NOHOME }), join(d, '.do-it', 'deploy'));
  });
  await t.test('adapter found in the new home', () => {
    const r = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('a'))) });
    const a = resolveAdapter({ cwd: r, env: NOHOME });
    assert.equal(a.source, 'home'); assert.equal(a.path, join(r, '.do-it/deploy/adapter.json')); assert.equal(a.stateDir, join(r, '.do-it/deploy'));
  });
  await t.test('DO_IT_HOME adapter wins over repo paths', () => {
    const home = tmp(); put(home, { 'deploy/adapter.json': JSON.stringify(ad(leg('a'))) });
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('b'))) });
    const a = resolveAdapter({ cwd: r, env: { DO_IT_HOME: home } });
    assert.equal(a.source, 'home'); assert.equal(a.path, join(home, 'deploy/adapter.json'));
  });
  await t.test('--adapter flag wins and keeps its own dir for state', () => {
    const r = gitRepo(); const a = resolveAdapter({ adapter: 'custom/a.json', cwd: r, env: NOHOME });
    assert.equal(a.source, 'flag'); assert.equal(a.stateDir, join(r, 'custom'));
  });
  await t.test('missing -> source missing, path is the new home', () => {
    const r = gitRepo(); const a = resolveAdapter({ cwd: r, env: NOHOME });
    assert.equal(a.source, 'missing'); assert.equal(a.path, join(r, '.do-it/deploy/adapter.json'));
  });
});

test('legacy .deploy-it is per-directory: read AND written while .do-it/deploy holds nothing', async (t) => {
  await t.test('legacy-only: adapter read from .deploy-it with a migration notice, state stays there', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))) });
    const a = resolveAdapter({ cwd: r, env: NOHOME });
    assert.equal(a.source, 'legacy'); assert.equal(a.path, join(r, '.deploy-it/adapter.json'));
    assert.equal(a.stateDir, join(r, '.deploy-it')); assert.equal(a.deployDir, join(r, '.deploy-it'));
    assert.match(a.notice, /legacy folder .*\.deploy-it in use — run do-it migrate/);
  });
  await t.test('run on legacy-only: notice on stderr, stdout stays JSON lines, last-run.json lands in .deploy-it, nothing in .do-it/deploy', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))) });
    const p = cli(['run'], r);
    assert.equal(p.status, 0); assert.match(p.stderr, /legacy folder/);
    for (const l of p.stdout.trim().split('\n')) JSON.parse(l);
    assert.deepEqual(readdirSync(join(r, '.deploy-it')).sort(), ['adapter.json', 'last-run.json']);
    assert.equal(existsSync(join(r, '.do-it/deploy')), false);
  });
  await t.test('--after-rollback reads AND rewrites the legacy last-run.json', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))), '.deploy-it/last-run.json': JSON.stringify({ status: 'ROLLED_BACK' }) });
    const p = cli(['run', '--after-rollback'], r);
    assert.equal(p.status, 0); assert.match(p.stdout, /"trail":\["ROLLED_BACK","DEPLOYING"\]/);
    assert.equal(JSON.parse(readFileSync(join(r, '.deploy-it/last-run.json'), 'utf8')).status, 'DEPLOYING');
    assert.equal(existsSync(join(r, '.do-it/deploy')), false);
  });
  await t.test('an explicit --adapter inside the active .deploy-it/ keeps state there', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))) });
    assert.equal(cli(['run', '--adapter', '.deploy-it/adapter.json'], r).status, 0);
    assert.ok(existsSync(join(r, '.deploy-it/last-run.json'))); assert.equal(existsSync(join(r, '.do-it/deploy')), false);
  });
  await t.test('explicit --adapter elsewhere keeps its own directory for state', () => {
    const r = gitRepo({ 'custom/a.json': JSON.stringify(ad(leg('a'))) });
    assert.equal(cli(['run', '--adapter', 'custom/a.json'], r).status, 0);
    assert.ok(existsSync(join(r, 'custom/last-run.json')));
  });
  await t.test('new-only: reads and writes .do-it/deploy, no notice', () => {
    const r = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('new'))) });
    const p = cli(['run'], r); assert.equal(p.status, 0); assert.doesNotMatch(p.stderr, /legacy/);
    assert.ok(existsSync(join(r, '.do-it/deploy/last-run.json')));
  });
  await t.test('both present: the new folder wins, no notice, legacy untouched', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('old'))), '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('new'))) });
    const p = cli(['run'], r); assert.match(p.stdout, /"leg":"new"/); assert.doesNotMatch(p.stderr, /legacy/);
    assert.deepEqual(readdirSync(join(r, '.deploy-it')), ['adapter.json']);
  });
  await t.test('an EMPTY .do-it/deploy does not flip a legacy project', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('old'))) }); mkdirSync(join(r, '.do-it/deploy'), { recursive: true });
    const p = cli(['run'], r); assert.match(p.stdout, /"leg":"old"/); assert.match(p.stderr, /legacy folder/);
    assert.deepEqual(readdirSync(join(r, '.do-it/deploy')), []); assert.ok(existsSync(join(r, '.deploy-it/last-run.json')));
  });
  await t.test('init on a legacy project writes the profile into .deploy-it/', () => {
    const r = gitRepo({ '.deploy-it/note.txt': 'x', 'README.md': '# app\n' });
    const res = init({ adapter: ad(leg('a')), profile: { title: 't', description: 'd', body: 'body' }, sources: [{ id: 'r', resource: 'README.md' }] }, { cwd: r, env: NOHOME });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.adapter, join(r, '.deploy-it/adapter.json')); assert.ok(existsSync(join(r, '.deploy-it/profile.md')));
    assert.equal(existsSync(join(r, '.do-it/deploy')), false); assert.match(res.notice, /legacy folder/);
  });
  await t.test('status reports the active (legacy) deploy_dir and the notice', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))) });
    const s = status({ cwd: r, env: NOHOME });
    assert.equal(s.deploy_dir, join(r, '.deploy-it')); assert.match(s.notice, /legacy folder/);
  });
  await t.test('DO_IT_PROJECT_DIR naming a non-git parent while cwd is in a repo under it: that repo is the project', () => {
    const parent = tmp(); const repo = join(parent, 'app'); mkdirSync(repo); spawnSync('git', ['init', '-q'], { cwd: repo });
    put(repo, { '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))) });
    const a = resolveAdapter({ cwd: repo, env: { DO_IT_HOME: '', DO_IT_PROJECT_DIR: parent } });
    assert.equal(a.path, join(repo, '.deploy-it/adapter.json'));
    assert.equal(resolveDeployDir({ cwd: repo, env: { DO_IT_HOME: '', DO_IT_PROJECT_DIR: parent } }), join(repo, '.deploy-it'));
    assert.equal(existsSync(join(parent, '.do-it')), false);
  });
  await t.test('DO_IT_PROJECT_DIR naming another repo does not capture cwd (A5)', () => {
    const a = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('a'))) }); const b = gitRepo();
    assert.equal(resolveDeployDir({ cwd: b, env: { DO_IT_HOME: '', DO_IT_PROJECT_DIR: a } }), join(b, '.do-it/deploy'));
  });
});

test('the deploy home router.lock is shared', async (t) => {
  await t.test('home lock under DO_IT_HOME holds a run from any cwd', () => {
    const home = tmp(); const r = gitRepo();
    put(home, { 'deploy/adapter.json': JSON.stringify(ad(leg('a', { command: `touch ${r}/ran` }))), 'deploy/router.lock': '' });
    assert.equal(cli(['run'], r, { DO_IT_HOME: home }).status, 3); assert.equal(existsSync(join(r, 'ran')), false);
  });
  await t.test('a linked worktree is held by the main checkout lock', () => {
    const main = gitRepo({ 'README.md': 'x\n' });
    spawnSync('git', ['add', '-A'], { cwd: main }); spawnSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: main });
    const wt = join(tmp(), 'wt'); spawnSync('git', ['worktree', 'add', '-q', wt], { cwd: main });
    put(main, { '.do-it/deploy/adapter.json': JSON.stringify({ ...ad(leg('a', { command: `touch ${wt}/ran` })), lock: '.do-it/deploy/router.lock' }) });
    assert.equal(cli(['run'], wt).status, 0); // not held yet: the worktree uses the main checkout's home
    put(main, { '.do-it/deploy/router.lock': '' });
    const p = cli(['run'], wt); assert.equal(p.status, 3, p.stdout + p.stderr);
  });
});

test('router.lock in either location blocks', async (t) => {
  await t.test('lock in .do-it/deploy blocks a run whose adapter is on .deploy-it', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a', { command: 'touch ran' }))) });
    put(r, { '.do-it/deploy/router.lock': '' });
    // the new folder holds only a lock, so it is "in use" and the adapter is not found there: setup, never a deploy
    assert.notEqual(cli(['run'], r).status, 0); assert.equal(existsSync(join(r, 'ran')), false);
  });
  await t.test('lock in .deploy-it blocks a legacy run', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a', { command: 'touch ran' }))), '.deploy-it/router.lock': '' });
    assert.equal(cli(['run'], r).status, 3); assert.equal(existsSync(join(r, 'ran')), false);
  });
  await t.test('lock in .deploy-it blocks a run on the new folder', () => {
    const r = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('a', { command: 'touch ran' }))), '.deploy-it/router.lock': '' });
    assert.equal(cli(['run'], r).status, 3); assert.equal(existsSync(join(r, 'ran')), false);
  });
  await t.test('lock in .do-it/deploy blocks a run on the new folder', () => {
    const r = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('a', { command: 'touch ran' }))), '.do-it/deploy/router.lock': '' });
    assert.equal(cli(['run'], r).status, 3);
  });
  await t.test('--verify-only ignores locks (read-only)', () => {
    const r = gitRepo({ '.deploy-it/adapter.json': JSON.stringify(ad(leg('a'))), '.deploy-it/router.lock': '' });
    assert.equal(cli(['run', '--verify-only'], r).status, 0);
  });
});

test('no adapter: setup, never a deploy', async (t) => {
  await t.test('run and validate exit 2 (needs the setup interview) and create nothing', () => {
    const r = gitRepo();
    for (const c of ['run', 'validate']) { const p = cli([c], r); assert.equal(p.status, 2); assert.match(p.stderr, /first-run setup/); }
    assert.equal(existsSync(join(r, '.do-it')), false);
  });
  await t.test('as the do-it stage it writes a needs_human it-result, then exits 2', () => {
    const home = tmp(); const r = gitRepo();
    const p = cli(['run'], r, { DO_IT_HOME: home });
    assert.equal(p.status, 2);
    const files = readdirSync(join(home, 'results')); assert.equal(files.length, 1);
    const res = JSON.parse(readFileSync(join(home, 'results', files[0]), 'utf8'));
    assert.equal(res.schema, 'it-result/1'); assert.equal(res.status, 'needs_human'); assert.equal(res.exit_code, 2);
    assert.deepEqual(res.pending_human, ['deploy-it setup interview required']); assert.equal(res.run_verdict, 'BLOCKED');
    assert.equal(existsSync(join(home, 'deploy')), false);
    const r2 = gitRepo(); assert.equal(cli(['run', '--result'], r2).status, 2);
    assert.equal(readdirSync(join(r2, '.do-it', 'results')).length, 1);
  });
  await t.test('standalone (no DO_IT_HOME, no --result) writes no it-result', () => {
    const r = gitRepo(); cli(['run'], r); assert.equal(existsSync(join(r, '.do-it')), false);
  });
  await t.test('status says next: setup', () => {
    const r = gitRepo(); const p = cli(['status'], r);
    assert.equal(p.status, 0); const s = JSON.parse(p.stdout);
    assert.equal(s.next, 'setup'); assert.equal(s.adapter.source, 'missing'); assert.equal(s.version, VERSION);
  });
});

test('discover', async (t) => {
  await t.test('Next.js + Vercel fixture', () => {
    const r = gitRepo(NEXT_VERCEL); const d = discover(r);
    assert.equal(d.schema, 'deploy-it-discovery/1');
    assert.ok(d.platforms.includes('nextjs') && d.platforms.includes('vercel'));
    const dep = d.candidates.find((c) => c.kind === 'script' && c.name === 'deploy');
    assert.equal(dep.command, 'npm run deploy'); assert.match(dep.evidence, /^package\.json:\d+$/);
    assert.equal(Number(dep.evidence.split(':')[1]) > 1, true);
    assert.ok(d.candidates.some((c) => c.name === 'smoke:prod'));
    assert.ok(!d.candidates.some((c) => c.name === 'dev'));
    const v = d.candidates.find((c) => c.platform === 'vercel' && c.kind === 'manifest');
    assert.equal(v.evidence, 'vercel.json:1'); assert.equal(v.inferred, true);
    assert.ok(d.candidates.some((c) => c.kind === 'ci' && /vercel deploy/.test(c.name) && /^\.github\/workflows\/deploy\.yml:\d+$/.test(c.evidence)));
    assert.deepEqual(d.env_names.map((e) => e.name), ['NEXT_PUBLIC_API_URL', 'VERCEL_TOKEN']);
    assert.deepEqual(d.inputs.map((i) => i.path), ['.env.example', '.github/workflows/deploy.yml', 'package.json', 'vercel.json']);
    assert.ok(d.inputs.every((i) => /^[0-9a-f]{64}$/.test(i.sha256)));
  });
  await t.test('never reads .env values (sentinel absent from all output)', () => {
    const r = gitRepo(NEXT_VERCEL);
    assert.doesNotMatch(JSON.stringify(discover(r)), /sentinel-value/);
    const p = cli(['discover'], r); assert.doesNotMatch(p.stdout + p.stderr, /sentinel-value/);
    assert.ok(!discover(r).inputs.some((i) => i.path === '.env'));
  });
  await t.test('Dockerfile + compose fixture', () => {
    const r = gitRepo(DOCKER_COMPOSE); const d = discover(r);
    assert.ok(d.platforms.includes('docker') && d.platforms.includes('compose'));
    const svc = d.candidates.filter((c) => c.kind === 'service').map((c) => c.name);
    assert.deepEqual(svc, ['api', 'worker']);
    assert.ok(d.candidates.some((c) => c.kind === 'hint' && /HEALTHCHECK/.test(c.name) && c.evidence === 'Dockerfile:3'));
    assert.deepEqual(d.candidates.filter((c) => c.kind === 'make').map((c) => c.name), ['deploy', 'rollback']);
    assert.ok(d.candidates.some((c) => c.kind === 'script-file' && c.command === './ops/rollback.sh'));
  });
  await t.test('existing project deploy skill', () => {
    const r = gitRepo(SKILL_REPO); const d = discover(r);
    assert.deepEqual(d.skills.map((s) => s.name), ['x-deploy']);
    assert.match(d.skills[0].description, /cluster/); assert.equal(d.skills[0].evidence, '.claude/skills/x-deploy/SKILL.md:1');
  });
  await t.test('secret-looking text in scripts or CI lines is redacted', () => {
    const tok = 'ghp_' + 'a'.repeat(36);
    const r = gitRepo({ 'package.json': JSON.stringify({ scripts: { deploy: `vercel deploy --token ${tok}` } }), '.github/workflows/d.yml': `      - run: vercel deploy --token ${tok}\n` });
    const out = JSON.stringify(discover(r)); assert.doesNotMatch(out, /ghp_a/); assert.match(out, /\[REDACTED\]/);
  });
  await t.test('deterministic and read-only', () => {
    const r = gitRepo(DOCKER_COMPOSE);
    const before = readdirSync(r).sort();
    assert.deepEqual(discover(r), discover(r));
    assert.deepEqual(readdirSync(r).sort(), before);
  });
  await t.test('CLI --json prints the same document', () => {
    const r = gitRepo(SKILL_REPO); const p = cli(['discover', '--json'], r);
    assert.equal(p.status, 0); assert.deepEqual(JSON.parse(p.stdout), discover(r));
  });
});

test('run --verify-only never deploys', async (t) => {
  await t.test('runs verify, never command or rollback, writes nothing', () => {
    const r = gitRepo(); const touched = (n) => existsSync(join(r, n));
    const adapter = ad(
      leg('a', { command: `touch ${r}/cmd-a`, rollback: `touch ${r}/rb-a`, verify: `touch ${r}/ver-a; echo live` }),
      leg('b', { risk: 'high', command: `touch ${r}/cmd-b`, rollback: `touch ${r}/rb-b`, verify: 'exit 1' }),
      leg('c', { risk: 'high', command: `touch ${r}/cmd-c`, rollback: `touch ${r}/rb-c`, verify: null }),
    );
    put(r, { '.do-it/deploy/adapter.json': JSON.stringify(adapter) });
    const p = cli(['run', '--verify-only'], r);
    assert.equal(p.status, 1);
    const ls = p.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(ls.slice(0, 3).map((l) => [l.leg, l.mode, l.state]), [['a', 'verify-only', 'VERIFY_PASSED'], ['b', 'verify-only', 'VERIFY_FAILED'], ['c', 'verify-only', 'VERIFY_MISSING']]);
    assert.equal(ls[0].observed, 'live'); assert.equal(ls.at(-1).deployed, false);
    assert.ok(touched('ver-a'));
    for (const n of ['cmd-a', 'cmd-b', 'cmd-c', 'rb-a', 'rb-b', 'rb-c']) assert.equal(touched(n), false, n);
    assert.deepEqual(readdirSync(join(r, '.do-it/deploy')), ['adapter.json']); // no last-run.json
  });
  await t.test('with DO_IT_HOME set it still writes no it-result', () => {
    const home = tmp(); const r = gitRepo();
    put(home, { 'deploy/adapter.json': JSON.stringify(ad(leg('a'))) });
    const p = cli(['run', '--verify-only'], r, { DO_IT_HOME: home });
    assert.equal(p.status, 0); assert.equal(existsSync(join(home, 'results')), false);
    assert.deepEqual(readdirSync(join(home, 'deploy')), ['adapter.json']);
  });
  await t.test('does not clobber a ROLLED_BACK last-run', () => {
    const r = gitRepo({ '.do-it/deploy/adapter.json': JSON.stringify(ad(leg('a'))), '.do-it/deploy/last-run.json': '{"status":"ROLLED_BACK"}\n' });
    cli(['run', '--verify-only'], r);
    assert.equal(readFileSync(join(r, '.do-it/deploy/last-run.json'), 'utf8'), '{"status":"ROLLED_BACK"}\n');
  });
  await t.test('verify sees LEG_TARGET from the leg and an empty claim', () => {
    const v = verifyOnly(ad(leg('a', { target: 'https://example.test', verify: '[ "$LEG_TARGET" = https://example.test ] && [ -z "$LEG_CLAIM_SHA256" ]' })));
    assert.equal(v.results[0].state, 'VERIFY_PASSED'); assert.equal(v.exit, 0);
  });
  await t.test('missing credential is noted, verify still runs', () => {
    const v = verifyOnly(ad(leg('a', { needs: ['DEPLOY_IT_FAKE_CRED'] })));
    assert.equal(v.results[0].state, 'VERIFY_PASSED'); assert.match(v.results[0].evidence, /DEPLOY_IT_FAKE_CRED/);
  });
});

const SETUP = (o = {}) => ({
  schema: 'deploy-it-setup/1',
  adapter: {
    schema: 'deploy-it-adapter/1', lock: '.do-it/deploy/router.lock',
    legs: [
      { name: 'preview', command: 'npm run deploy -- --preview', verify: 'curl -fsS "$LEG_TARGET/api/health"', rollback: null, risk: 'low', target: 'https://preview.example.test' },
      { name: 'production', command: 'npm run deploy', verify: 'curl -fsS https://app.example.test/api/health', rollback: 'npx vercel rollback', risk: 'high', needs: ['VERCEL_TOKEN'] },
    ],
  },
  profile: {
    title: 'Deploy profile: web',
    description: 'The web app deploys to Vercel as a preview canary, then production.',
    body: '# Deploy profile\n\n## preview (canary)\nLowest risk: a preview URL nobody uses.[^pkg]\n\n## production\nPromotes the build; CI does the same.[^ci] Platform config.[^vercel]',
  },
  sources: [{ id: 'pkg', resource: 'package.json' }, { id: 'vercel', resource: 'vercel.json' }, { id: 'ci', resource: '.github/workflows/deploy.yml' }],
  ...o,
});

test('init writes adapter.json + an OKF profile.md', async (t) => {
  const NOW = '2026-12-17T10:00:00.000Z';
  await t.test('writes both files to the deploy home and the profile passes the OKF check', () => {
    const r = gitRepo(NEXT_VERCEL);
    const res = init(SETUP(), { cwd: r, env: NOHOME, now: NOW });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(readdirSync(join(r, '.do-it/deploy')).sort(), ['adapter.json', 'profile.md']);
    assert.deepEqual(JSON.parse(readFileSync(res.adapter, 'utf8')), SETUP().adapter);
    const text = readFileSync(res.profile, 'utf8');
    assert.equal(okfCheck(text), null);
    assert.equal(text.split('\n')[0], '---');
    const v = validateProfile(text); assert.deepEqual(v.errors, []); assert.deepEqual(v.warnings, []);
    const d = v.data;
    assert.equal(d.type, 'Deploy Profile'); assert.equal(d.title, 'Deploy profile: web');
    assert.deepEqual(d.generated, { by: `deploy-it/${VERSION}`, at: NOW });
    assert.deepEqual(d.sources, [{ id: 'pkg', resource: '/package.json' }, { id: 'vercel', resource: '/vercel.json' }, { id: 'ci', resource: '/.github/workflows/deploy.yml' }]);
    assert.deepEqual(d['x-deploy-it-inputs'].map((i) => i.path), ['.env.example', '.github/workflows/deploy.yml', 'package.json', 'vercel.json']);
    assert.equal('stale_after' in d, false);
    assert.match(text, /^\[\^pkg\]: \/package\.json$/m); // footnote definitions appended for cited ids
    assert.match(text, /^\[\^ci\]: /m);
  });
  await t.test('refuses to overwrite without --force; --force replaces', () => {
    const r = gitRepo(NEXT_VERCEL);
    assert.equal(init(SETUP(), { cwd: r, env: NOHOME }).ok, true);
    const again = init(SETUP(), { cwd: r, env: NOHOME }); assert.equal(again.ok, false); assert.match(again.errors[0], /--force/);
    assert.equal(init(SETUP(), { cwd: r, env: NOHOME, force: true }).ok, true);
  });
  await t.test('refuses secret values and non-NAME needs, writes nothing', () => {
    const r = gitRepo(NEXT_VERCEL);
    const s = SETUP(); s.adapter.legs[1].command = 'vercel deploy --token ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const res = init(s, { cwd: r, env: NOHOME }); assert.equal(res.ok, false); assert.ok(res.errors.some((e) => /secret/.test(e)));
    const s2 = SETUP(); s2.adapter.legs[1].needs = ['vercel token'];
    assert.ok(init(s2, { cwd: r, env: NOHOME }).errors.some((e) => /NAME/.test(e)));
    assert.equal(existsSync(join(r, '.do-it')), false);
    assert.equal(looksSecret('VERCEL_TOKEN'), false);
  });
  await t.test('refuses an invalid adapter, unknown sources and uncited footnotes', () => {
    const r = gitRepo(NEXT_VERCEL);
    const bad = SETUP(); bad.adapter.legs.reverse();
    assert.ok(init(bad, { cwd: r, env: NOHOME }).errors.some((e) => /canary first/.test(e)));
    assert.ok(init(SETUP({ sources: [{ id: 'x', resource: 'nope.toml' }] }), { cwd: r, env: NOHOME }).errors.some((e) => /does not exist/.test(e)));
    const s = SETUP(); s.sources = s.sources.filter((x) => x.id !== 'ci');
    assert.ok(init(s, { cwd: r, env: NOHOME }).errors.some((e) => /\[\^ci\]/.test(e)));
  });
  await t.test('CLI init --from, then validate reports the profile ok', () => {
    const r = gitRepo(NEXT_VERCEL); const f = join(tmp(), 'setup.json'); writeFileSync(f, JSON.stringify(SETUP()));
    const p = cli(['init', '--from', f], r); assert.equal(p.status, 0, p.stderr);
    const v = cli(['validate'], r); assert.equal(v.status, 0); assert.equal(JSON.parse(v.stdout).profile.ok, true);
    assert.equal(cli(['init', '--from', f], r).status, 1);
    assert.equal(cli(['init', '--from', f, '--force'], r).status, 0);
  });
  await t.test('--verified-by stamps an OKF verified event; absent by default', () => {
    const r = gitRepo(NEXT_VERCEL); const NOW2 = '2026-12-17T11:00:00.000Z';
    const plain = init(SETUP(), { cwd: r, env: NOHOME, now: NOW2 });
    assert.equal('verified' in validateProfile(readFileSync(plain.profile, 'utf8')).data, false);
    const res = init(SETUP(), { cwd: r, env: NOHOME, now: NOW2, force: true, verifiedBy: 'human:owner' });
    const v = validateProfile(readFileSync(res.profile, 'utf8'));
    assert.deepEqual(v.errors, []); assert.deepEqual(v.warnings, []); assert.deepEqual(v.data.verified, { by: 'human:owner', at: NOW2 });
    assert.equal(okfCheck(readFileSync(res.profile, 'utf8')), null);
    assert.equal(init(SETUP(), { cwd: r, env: NOHOME, force: true, verifiedBy: 'two words' }).ok, false);
    const f = join(tmp(), 's.json'); writeFileSync(f, JSON.stringify(SETUP()));
    assert.equal(cli(['init', '--from', f, '--force', '--verified-by'], r).status, 64);
    assert.equal(cli(['init', '--from', f, '--force', '--verified-by', 'human:owner'], r).status, 0);
    assert.match(readFileSync(join(r, '.do-it/deploy/profile.md'), 'utf8'), /^verified: \{ "by": "human:owner"/m);
  });
  await t.test('honors DO_IT_HOME', () => {
    const home = tmp(); const r = gitRepo(NEXT_VERCEL);
    const res = init(SETUP(), { cwd: r, env: { DO_IT_HOME: home } });
    assert.equal(res.profile, join(home, 'deploy', 'profile.md'));
  });
});

test('OKF checker and parser', async (t) => {
  await t.test('rejects a profile whose frontmatter is not at line 1, or has no type', () => {
    assert.notEqual(okfCheck('\n---\ntype: x\n---\n'), null);
    assert.equal(okfCheck('---\ntitle: x\n---\n'), 'type missing');
    assert.equal(okfCheck('---\ntype: ""\n---\n'), 'type empty');
    assert.ok(validateProfile('\n---\ntype: x\n---\n').errors.length);
    assert.ok(validateProfile('---\ntitle: x\n---\n').errors.some((e) => /type/.test(e)));
  });
  await t.test('parses hand-written block YAML too', () => {
    const fm = parseFrontmatter('---\ntype: Deploy Profile\ntags: [deploy, web]\ngenerated:\n  by: deploy-it/1.3.0\n  at: "2026-12-17T00:00:00Z"\nsources:\n  - id: pkg\n    resource: /package.json\n---\nbody [^pkg]\n');
    assert.equal(fm.data.type, 'Deploy Profile'); assert.deepEqual(fm.data.tags, ['deploy', 'web']);
    assert.deepEqual(fm.data.generated, { by: 'deploy-it/1.3.0', at: '2026-12-17T00:00:00Z' });
    assert.deepEqual(fm.data.sources, [{ id: 'pkg', resource: '/package.json' }]);
  });
  await t.test('unknown non x-deploy-it keys are warnings, not errors', () => {
    const v = validateProfile('---\ntype: "Deploy Profile"\nowner: x\nx-deploy-it-note: y\n---\n');
    assert.deepEqual(v.errors, []); assert.equal(v.warnings.length, 1);
  });
});

test('later runs: staleness suggests --reconfigure', async (t) => {
  await t.test('a fresh profile from plain sources is not stale (discovery inputs are stamped too)', () => {
    for (const files of [NEXT_VERCEL, { ...NEXT_VERCEL, ...DOCKER_COMPOSE, ...SKILL_REPO }]) {
      const r = gitRepo(files);
      assert.equal(init(SETUP(), { cwd: r, env: NOHOME }).ok, true);
      const st = status({ cwd: r, env: NOHOME });
      assert.equal(st.next, 'run', JSON.stringify(st.profile.stale));
    }
  });
  await t.test('real .env files are never hashed into inputs', () => {
    const r = gitRepo({ ...NEXT_VERCEL, 'ops/deploy.sh': '#!/bin/sh\n', 'ops/.env.production': 'X=sentinel-value-must-never-appear\n' });
    init(SETUP(), { cwd: r, env: NOHOME });
    const before = status({ cwd: r, env: NOHOME }).next;
    put(r, { 'ops/.env.production': 'X=changed\n' });
    assert.equal(status({ cwd: r, env: NOHOME }).next, before);
  });
  await t.test('fresh profile -> next run', () => {
    const r = gitRepo(NEXT_VERCEL);
    const s = SETUP(); s.sources.push({ id: 'env', resource: '.env.example' });
    assert.equal(init(s, { cwd: r, env: NOHOME }).ok, true);
    const st = status({ cwd: r, env: NOHOME });
    assert.equal(st.adapter.source, 'home'); assert.equal(st.profile.stale.stale, false, JSON.stringify(st.profile.stale)); assert.equal(st.next, 'run');
  });
  await t.test('a changed manifest -> reconfigure-suggested, with the path', () => {
    const r = gitRepo(NEXT_VERCEL);
    const s = SETUP(); s.sources.push({ id: 'env', resource: '.env.example' });
    init(s, { cwd: r, env: NOHOME });
    put(r, { 'vercel.json': '{"framework":"nextjs","regions":["fra1"]}' });
    const st = status({ cwd: r, env: NOHOME });
    assert.equal(st.next, 'reconfigure-suggested'); assert.deepEqual(st.profile.stale.changed, [{ path: 'vercel.json', why: 'changed' }]);
    const p = cli(['status'], r); assert.match(p.stderr, /--reconfigure/);
  });
  await t.test('a new deploy-relevant file -> added', () => {
    const r = gitRepo(NEXT_VERCEL);
    const s = SETUP(); s.sources.push({ id: 'env', resource: '.env.example' });
    init(s, { cwd: r, env: NOHOME });
    put(r, { Dockerfile: 'FROM node:22\n' });
    const st = checkStale(validateProfile(readFileSync(join(r, '.do-it/deploy/profile.md'), 'utf8')).data, r);
    assert.equal(st.stale, true); assert.deepEqual(st.added, ['Dockerfile']);
  });
});

test('version 1.3.0 is recorded everywhere', () => {
  const j = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
  assert.equal(VERSION, '1.3.0');
  assert.equal(j('package.json').version, VERSION);
  assert.equal(j('plugins/deploy-it/.claude-plugin/plugin.json').version, VERSION);
  assert.equal(j('.claude-plugin/marketplace.json').plugins[0].version, VERSION);
  assert.match(readFileSync(join(ROOT, 'plugins/deploy-it/skills/deploy-it/SKILL.md'), 'utf8'), new RegExp(`^version: ${VERSION.replace(/\./g, '\\.')}$`, 'm'));
});
