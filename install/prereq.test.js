'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('./test-stubs.js');
const { checkPrerequisites, codebaseMemoryNotice, meetsVersionFloor, main } = require('./cli.js');

function makeCfgDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-prereq-test-'));
  // Pre-seed codebase-memory-mcp as already registered so a `main()`-level
  // run in this file never needs to shell out to the real `claude` binary.
  fs.writeFileSync(
    path.join(dir, '.claude.json'),
    JSON.stringify({ mcpServers: { 'codebase-memory-mcp': {} } })
  );
  return dir;
}

/**
 * Recursively list every path under `dir`, relative to `dir`, sorted.
 * @param {string} dir
 * @returns {string[]}
 */
function listTree(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true })
    .map((p) => String(p).split(path.sep).join('/'))
    .sort();
}

/**
 * Drive the exported `main()` directly: swap process.argv, capture
 * stdout/stderr, and report whether the run rejected.
 * @param {string[]} argv
 * @returns {Promise<{ error: Error | null, stderr: string }>}
 */
async function runMain(argv) {
  const origArgv = process.argv;
  /** @type {string[]} */
  const stderrChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  const origConsoleLog = console.log;

  process.argv = ['node', 'cli.js', ...argv];
  process.stderr.write = /** @type {typeof process.stderr.write} */ (
    (/** @type {any} */ chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    }
  );
  console.log = () => {};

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
  }

  return { error, stderr: stderrChunks.join('\n') };
}

test('a nonexistent target path is refused and does not exist afterwards', (t) => {
  const missing = path.join(
    os.tmpdir(),
    'ai-dev-prereq-test-missing-' + process.pid + '-' + Date.now()
  );

  assert.throws(() => checkPrerequisites([missing]), /config directory not found/);
  assert.strictEqual(fs.existsSync(missing), false);
});

test('a path that exists but is a regular file rather than a directory is refused', (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, 'not-a-directory');
  fs.writeFileSync(filePath, 'a regular file');
  // Confirm the fixture is actually the non-directory case checkPrerequisites
  // distinguishes via fs.statSync(target).isDirectory() before asserting on it.
  assert.strictEqual(fs.statSync(filePath).isDirectory(), false);

  assert.throws(() => checkPrerequisites([filePath]), /config directory not found/);
});

test('a symlink pointing at a real directory is accepted', (t) => {
  const dir = makeCfgDir();
  const link = path.join(
    os.tmpdir(),
    'ai-dev-prereq-test-symlink-' + process.pid + '-' + Date.now()
  );
  fs.symlinkSync(dir, link, 'dir');
  t.after(() => {
    fs.rmSync(link, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const artifacts = checkPrerequisites([link]);
  assert.ok(artifacts.length > 0);
});

test('an invocation naming one valid and one invalid target writes zero files into the valid target (INST-06)', async (t) => {
  const valid = makeCfgDir();
  const missing = path.join(
    os.tmpdir(),
    'ai-dev-prereq-test-missing2-' + process.pid + '-' + Date.now()
  );
  t.after(() => fs.rmSync(valid, { recursive: true, force: true }));

  const before = listTree(valid);
  const { error } = await runMain([valid, missing]);

  assert.ok(error, 'the run must fail closed');
  assert.deepStrictEqual(
    listTree(valid),
    before,
    'the valid target must be byte-for-byte untouched'
  );
});

test('an old node version is refused', (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const originalVersions = process.versions;
  Object.defineProperty(process, 'versions', {
    value: { ...originalVersions, node: '18.19.0' },
    configurable: true,
  });
  try {
    assert.throws(() => checkPrerequisites([dir]), /node >= 20 required/);
  } finally {
    Object.defineProperty(process, 'versions', { value: originalVersions, configurable: true });
  }
});

/**
 * Run `fn` with PATH holding only a `claude` stand-in and, when `version` is
 * given, a `codebase-memory-mcp` stand-in reporting it.
 * @template T
 * @param {string | null} version
 * @param {() => T} fn
 * @returns {T}
 */
function withCodebaseMemory(version, fn) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-path-'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  if (version) {
    fs.writeFileSync(
      path.join(bin, 'codebase-memory-mcp'),
      `#!/bin/sh\necho "codebase-memory-mcp ${version}"\n`,
      { mode: 0o755 }
    );
  }
  const originalPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    return fn();
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

test('a missing or outdated codebase-memory-mcp passes the prerequisite gate and yields a notice', (t) => {
  const dir = makeCfgDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missing = withCodebaseMemory(null, () => {
    assert.ok(checkPrerequisites([dir]).length > 0);
    return codebaseMemoryNotice();
  });
  const outdated = withCodebaseMemory('0.10.7', () => {
    assert.ok(checkPrerequisites([dir]).length > 0);
    return codebaseMemoryNotice();
  });

  assert.match(String(missing), /not on PATH/);
  assert.match(String(outdated), /must be at least 0\.10\.8, found: codebase-memory-mcp 0\.10\.7/);
  for (const notice of [missing, outdated]) {
    assert.match(String(notice), /--skip-config/);
    assert.doesNotMatch(String(notice), /elarsaks|npm install/i);
  }
  assert.strictEqual(withCodebaseMemory('0.10.8', codebaseMemoryNotice), null);
});

test('meetsVersionFloor covers equal-to-floor, patch-above, patch-below, minor-above, major-below, and an unparsable input', () => {
  assert.strictEqual(meetsVersionFloor('codebase-memory-mcp 0.10.8', '0.10.8'), true, 'equal-to-floor');
  assert.strictEqual(meetsVersionFloor('codebase-memory-mcp 0.10.9', '0.10.8'), true, 'patch-above');
  assert.strictEqual(meetsVersionFloor('codebase-memory-mcp 0.10.7', '0.10.8'), false, 'patch-below');
  assert.strictEqual(meetsVersionFloor('codebase-memory-mcp 0.11.0', '0.10.8'), true, 'minor-above');
  assert.strictEqual(meetsVersionFloor('codebase-memory-mcp 0.9.20', '1.0.0'), false, 'major-below');
  assert.strictEqual(meetsVersionFloor('not a version string', '0.10.8'), false, 'unparsable');
});
