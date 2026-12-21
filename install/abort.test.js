'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

require('./test-stubs.js');
const { main } = require('./cli.js');
const catalog = require('./profiles.json');

function makeCfgDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-test-'));
  // Pre-seed codebase-memory-mcp as already registered so tests don't shell
  // out to the real `claude` CLI unless a test explicitly wants to exercise
  // that stage.
  fs.writeFileSync(
    path.join(dir, '.claude.json'),
    JSON.stringify({ mcpServers: { 'codebase-memory-mcp': {} } })
  );
  return dir;
}

/**
 * @param {string} dir
 * @returns {string}
 */
function manifestPath(dir) {
  return path.join(dir, 'ai-dev', 'manifest.json');
}

/**
 * Drive the exported `main()` directly: swap process.argv, capture
 * stdout/stderr, and report whether the run rejected.
 * @param {string[]} argv
 * @returns {Promise<{ error: Error | null, stderr: string, stdout: string }>}
 */
async function runMain(argv) {
  const origArgv = process.argv;
  /** @type {string[]} */
  const stderrChunks = [];
  /** @type {string[]} */
  const stdoutChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origConsoleLog = console.log;
  const origFetch = globalThis.fetch;
  const origGsdDefaults = process.env.AI_DEV_GSD_DEFAULTS;

  // Two tests in this file (below) drive main() to successful completion,
  // which reaches the home-level defaults write (D-01b). Without this
  // override every `npm test` run would write the developer's real
  // ~/.gsd/defaults.json — redirect it into a throwaway temp path instead.
  process.env.AI_DEV_GSD_DEFAULTS = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-abort-test-gsd-')),
    'defaults.json'
  );
  const origValues = process.env.AI_DEV_VALUES;
  process.env.AI_DEV_VALUES = path.join(path.dirname(process.env.AI_DEV_GSD_DEFAULTS), 'values.json');

  process.argv = ['node', 'cli.js', ...argv];
  process.stderr.write = /** @type {typeof process.stderr.write} */ (
    (/** @type {any} */ chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    }
  );
  console.log = (msg) => {
    stdoutChunks.push(String(msg));
  };
  // This file exercises abort/idempotency semantics, not the staleness
  // report itself (staleness.test.js owns that) — stub fetch so main()'s
  // checkStaleness call never reaches the live GitHub API, keeping the
  // whole suite offline and fast per this phase's own requirement.
  globalThis.fetch = /** @type {typeof fetch} */ (async (/** @type {any} */ url) => {
    const isCompare = String(url).includes('/compare/');
    return /** @type {any} */ ({
      ok: true,
      status: 200,
      json: async () =>
        isCompare
          ? { status: 'ahead', ahead_by: 0, behind_by: 0 }
          : { default_branch: 'main' },
    });
  });

  /** @type {Error | null} */
  let error = null;
  try {
    await main();
  } catch (err) {
    error = err instanceof Error ? err : new Error(String(err));
  } finally {
    process.argv = origArgv;
    process.stderr.write = origStderrWrite;
    console.log = origConsoleLog;
    globalThis.fetch = origFetch;
    if (origGsdDefaults === undefined) delete process.env.AI_DEV_GSD_DEFAULTS;
    else process.env.AI_DEV_GSD_DEFAULTS = origGsdDefaults;
    if (origValues === undefined) delete process.env.AI_DEV_VALUES;
    else process.env.AI_DEV_VALUES = origValues;
  }

  return { error, stderr: stderrChunks.join('\n'), stdout: stdoutChunks.join('\n') };
}

// CHANGED (D-17 reordering): the obstruction below used to be a bare 0o444
// (r--r--r--, no execute/search bit). Task 1 moved the MCP stage ahead of
// file deploy, and the MCP stage's own `fs.readFileSync(.claude.json)` needs
// directory search (x) permission to even open a file that already exists —
// 0o444 denies that, so with the old obstruction this test would have made
// registerCodebaseMemoryIfNeeded's two reads throw EACCES (caught and
// swallowed as not-present/not-registered) and then fall through to a REAL,
// unmocked `claude mcp add` subprocess against an unwritable CLAUDE_CONFIG_DIR
// — a nondeterministic dependency on the live `claude` binary's behavior that
// this test never intended to exercise. 0o555 (r-xr-xr-x) keeps search
// permission so the pre-seeded `.claude.json` still reads cleanly (the MCP
// stage stays a clean no-op, exactly as before the reordering) while still
// denying writes, so the obstruction remains isolated to the file-deploy
// stage as originally designed.
test('a mid-run failure on the second of two targets leaves the first with a manifest, the second without, and reports the abort', async (t) => {
  const a = makeCfgDir();
  const b = makeCfgDir();
  t.after(() => {
    fs.chmodSync(b, 0o755);
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  });

  fs.chmodSync(b, 0o555);

  const { error, stderr } = await runMain([a, b]);

  assert.ok(error, 'main() should reject when a target fails mid-run');
  assert.ok(fs.existsSync(manifestPath(a)), 'first target should have a manifest');
  assert.ok(!fs.existsSync(manifestPath(b)), 'second target should have no manifest');

  const bAbs = fs.realpathSync(b);
  assert.match(stderr, /^completed: /m);
  assert.ok(stderr.includes(fs.realpathSync(a)), 'completed: line should name the first target');
  assert.match(stderr, /^stopped in: /m);
  assert.ok(stderr.includes(bAbs), 'stopped in: line should name the second target');
});

// CHANGED (D-17 reordering): same 0o444 -> 0o555 correction as the test
// above, for the same reason — see that test's comment.
test('re-running after the obstruction is removed converges without rollback: both targets end with manifests, exit succeeds', async (t) => {
  const a = makeCfgDir();
  const b = makeCfgDir();
  t.after(() => {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  });

  fs.chmodSync(b, 0o555);
  await runMain([a, b]);
  fs.chmodSync(b, 0o755);

  const { error, stdout } = await runMain([a, b]);

  assert.strictEqual(error, null);
  assert.ok(fs.existsSync(manifestPath(a)));
  assert.ok(fs.existsSync(manifestPath(b)));
  // The first target was already fully deployed by the first (partially
  // failed) run, so its files must report unchanged on this second pass.
  assert.ok(stdout.includes('unchanged: '));
});

// CHANGED (D-17 reordering): this test's original expectation was
// "leaves its files deployed but writes no manifest for it" — true only
// under the OLD order (file deploy before MCP). Task 1 moved the MCP stage
// ahead of file deploy, so a target whose MCP registration fails now never
// reaches the file-deploy loop at all: the expectation inverts to "leaves no
// files deployed and no manifest."
test('a target whose MCP registration fails leaves no files deployed and no manifest, since the MCP stage now runs before file deploy (D-17)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const realExecFileSync = childProcess.execFileSync;
  t.mock.method(
    childProcess,
    'execFileSync',
    /** @type {typeof childProcess.execFileSync} */ ((file, args, opts) => {
    // Only the `claude mcp add` invocation should fail here — the
    // codebase-memory-mcp version check and the self-SHA discovery fallback (`git rev-parse HEAD`) must keep working for real,
    // since this dev-clone environment has no node_modules/.package-lock.json
    // one level above the repo root and legitimately needs it.
    if (!Array.isArray(args) || args[0] !== 'mcp') return realExecFileSync(file, args, opts);
    throw new Error('simulated claude mcp add failure');
  })
  );

  const { error } = await runMain([dir]);

  assert.match(String(error), /simulated claude mcp add failure/);
  assert.ok(!fs.existsSync(manifestPath(dir)));
  const deployed = fs.readdirSync(dir).filter((f) => f !== '.claude.json');
  assert.strictEqual(
    deployed.length,
    0,
    'no files should have been deployed: the MCP stage now runs before file deploy and failed first (D-17)'
  );
});

test('two targets where the first does not exist abort in the prerequisite gate before any target is touched', async (t) => {
  const missing = path.join(os.tmpdir(), 'ai-dev-test-missing-' + process.pid + '-' + Date.now());
  const b = makeCfgDir();
  t.after(() => fs.rmSync(b, { recursive: true, force: true }));

  const { error } = await runMain([missing, b]);

  assert.ok(error);
  assert.ok(error !== null && String(error.message).includes(missing));
  const untouched = fs.readdirSync(b).filter((f) => f !== '.claude.json');
  assert.strictEqual(untouched.length, 0, 'second target must be untouched');
});

test('passing the same config directory twice is not an error: the second pass reports everything unchanged and the manifest exists once', async (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { error, stdout } = await runMain([dir, dir]);

  assert.strictEqual(error, null);
  assert.ok(fs.existsSync(manifestPath(dir)));
  // First pass deploys (writing:); second pass over the same directory
  // reports everything unchanged — both must be present in this one run.
  assert.ok(stdout.includes('writing: '));
  assert.ok(stdout.includes('unchanged: '));
});

test('an unusable codebase-memory-mcp does not stop the install: files and manifest are written, registration and grants are skipped', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-test-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-old-cbm-'));
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(bin, 'codebase-memory-mcp'), '#!/bin/sh\necho 0.10.7\n', { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;

  const agent = path.join(dir, 'agents', 'gsd-test-agent.md');
  const agentText = '---\nname: gsd-test-agent\ntools: Read\n---\nBody.\n';
  fs.mkdirSync(path.dirname(agent));
  fs.writeFileSync(agent, agentText);

  const { error, stderr, stdout } = await runMain([dir]);

  assert.strictEqual(error, null);
  assert.match(stderr, /Notice: optional tool 'codebase-memory-mcp' must be at least/);
  assert.ok(fs.existsSync(manifestPath(dir)));
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'codebase-memory', 'SKILL.md')));
  // The stand-in claude exits 1, so an attempted registration would have failed the run.
  assert.match(stdout, /skipped \(codebase-memory-mcp unavailable\)/);
  assert.match(stdout, /not registered \(optional tool unavailable\)/);
  assert.doesNotMatch(stdout, /global defaults/);
  assert.strictEqual(fs.readFileSync(agent, 'utf8'), agentText);
});

/** @param {string} dir */
const installedSkills = (dir) => fs.readdirSync(path.join(dir, 'skills')).sort();

test('without options only the general profile is installed and no values file step runs', async (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { error, stdout } = await runMain([dir]);

  assert.strictEqual(error, null);
  assert.deepStrictEqual(installedSkills(dir), [...catalog.general].sort());
  assert.ok(fs.existsSync(path.join(dir, 'agents', 'adhoc-executor.md')));
  assert.doesNotMatch(stdout, /skill values/);
  const manifest = JSON.parse(fs.readFileSync(manifestPath(dir), 'utf8'));
  assert.ok(!manifest.artifacts.some((/** @type {string} */ a) => a.includes('sxm-')));
});

test('--profile siriusxm adds its skills and the values file; --skill adds an optional skill', async (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { error, stdout } = await runMain([
    dir, '--profile', 'siriusxm', '--skill', 'spike-findings-x-quote',
  ]);

  assert.strictEqual(error, null);
  assert.deepStrictEqual(
    installedSkills(dir),
    [...catalog.general, ...catalog.siriusxm, 'spike-findings-x-quote'].sort()
  );
  assert.match(stdout, /skill values/);
});

test('an unknown profile, an unknown skill, and a siriusxm skill under general are refused before any write', async (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const [args, message] of /** @type {[string[], RegExp][]} */ ([
    [['--profile', 'other'], /Profile must be general or siriusxm/],
    [['--skill', 'no-such-skill'], /Unknown optional skill/],
    [['--skill', 'spike-findings-x-quote'], /requires --profile siriusxm/],
  ])) {
    const { error } = await runMain([dir, ...args]);
    assert.match(String(error), message);
    assert.deepStrictEqual(fs.readdirSync(dir), ['.claude.json']);
  }
});

test('installed skills contain the values from the values file; project copies do not', async (t) => {
  const dir = makeCfgDir();
  const project = makeCfgDir();
  const okta = path.join(dir, 'okta-home');
  const originalHome = process.env.HOME;
  t.after(() => {
    process.env.HOME = originalHome;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });
  process.env.HOME = okta;
  fs.mkdirSync(path.join(okta, '.okta'), { recursive: true });
  fs.writeFileSync(
    path.join(okta, '.okta', 'okta.yaml'),
    'awscli:\n  profiles:\n    example-dev:\n      org-domain: "id.example.test"\n      oidc-client-id: "client-$&-1"\n'
  );

  const { error } = await runMain([dir, '--profile', 'siriusxm']);
  assert.strictEqual(error, null);
  const skill = fs.readFileSync(path.join(dir, 'skills', 'aws-auth', 'SKILL.md'), 'utf8');
  assert.ok(skill.includes('- `stages.dev.profile`: `example-dev`'));
  assert.ok(skill.includes('- `org_domain`: `id.example.test`'));
  assert.ok(skill.includes('- `oidc_client_id`: `client-$&-1`'));
  assert.ok(!skill.includes('`ops_dir`:'), 'only keys the skill names are written');
  for (const name of installedSkills(dir)) {
    const text = fs.readFileSync(path.join(dir, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(!text.includes('@@AI_DEV_VALUES@@'), name);
  }

  await runMain(['init', project, '--profile', 'siriusxm']);
  const copy = fs.readFileSync(path.join(project, '.claude', 'skills', 'aws-auth', 'SKILL.md'), 'utf8');
  assert.ok(copy.includes('No values are written in this copy.'));
  assert.ok(!copy.includes('example-dev') && !copy.includes('@@AI_DEV_VALUES@@'));
});
