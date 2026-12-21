'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { VALUE_KEYS, parseOktaProfiles, collectLocalValues, writeValuesFile } = require('./values.js');

const ACCOUNT = '1'.repeat(12);
const OKTA = `awscli:
  profiles:
    team-dev:
      org-domain: "id.example.com"
      oidc-client-id: client-1 # comment
      aws-acct-fed-app-id: 'app-1'
      aws-iam-role: arn:aws:iam::${ACCOUNT}:role/Engineer
      aws-iam-idp: arn:aws:iam::${ACCOUNT}:saml-provider/Okta
      open-browser: true
    team-sandbox:
      org-domain: id.example.com
other:
  profiles-note: ignored
`;

/** @param {import('node:test').TestContext} t */
function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-values-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.okta'));
  fs.writeFileSync(path.join(home, '.okta', 'okta.yaml'), OKTA);
  fs.mkdirSync(path.join(home, '.config', 'gh'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config', 'gh', 'hosts.yml'),
    'github.com:\n    oauth_token: SECRET-A\nghe.example.com:\n    oauth_token: SECRET-B\n    users:\n        someone:\n'
  );
  return { home, file: path.join(home, '.config', 'ai-dev', 'values.json') };
}

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ result: T, out: string }>}
 */
async function capture(fn) {
  /** @type {string[]} */
  const logs = [];
  const orig = console.log;
  console.log = (msg) => logs.push(String(msg));
  try {
    return { result: await fn(), out: logs.join('\n') };
  } finally {
    console.log = orig;
  }
}

test('okta profiles are parsed with quotes and comments removed', () => {
  const profiles = parseOktaProfiles(OKTA);
  assert.deepEqual(Object.keys(profiles), ['team-dev', 'team-sandbox']);
  assert.equal(profiles['team-dev']['org-domain'], 'id.example.com');
  assert.equal(profiles['team-dev']['oidc-client-id'], 'client-1');
  assert.equal(profiles['team-dev']['aws-acct-fed-app-id'], 'app-1');
});

test('collection reads profile identifiers and the enterprise host, and no tokens', (t) => {
  const { home } = makeHome(t);
  const found = collectLocalValues(home, {});
  assert.equal(found['stages.dev.profile'], 'team-dev');
  assert.equal(found['stages.dev.account_id'], ACCOUNT);
  assert.equal(found.github_host, 'ghe.example.com');
  assert.ok(!JSON.stringify(found).includes('SECRET'));
  assert.deepEqual(Object.keys(found).filter((k) => !(k in VALUE_KEYS)), []);
  // Two enterprise hosts are ambiguous, so neither is chosen.
  assert.equal(collectLocalValues(home, { GH_HOST: 'other.example.com' }).github_host, undefined);
});

test('a first run creates a private file, asks for the rest once, and prints names only', async (t) => {
  const { home, file } = makeHome(t);
  let asked = 0;
  const ask = async (/** @type {string} */ q) => {
    asked += 1;
    return q.includes('[region]') ? ' region-1 ' : '';
  };
  const first = await capture(() => writeValuesFile(file, { home, env: {}, ask }));
  assert.equal(first.result.status, 'created');
  const values = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(values.region, 'region-1');
  assert.equal(values.stages.dev.profile, 'team-dev');
  assert.equal(values.brm.host, '');
  assert.ok(first.result.missing.includes('brm.host'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!first.out.includes(ACCOUNT) && !first.out.includes('ghe.example.com'));

  asked = 0;
  const before = fs.readFileSync(file, 'utf8');
  const second = await capture(() => writeValuesFile(file, { home, env: {}, ask }));
  assert.equal(second.result.status, 'unchanged');
  assert.equal(asked, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('existing values and unknown keys survive, blanks are filled, and permissions are tightened', async (t) => {
  const { home, file } = makeHome(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ github_host: 'mine.example.com', org_domain: '', extra: 1 }), { mode: 0o644 });
  const { result, out } = await capture(() => writeValuesFile(file, { home, env: {} }));
  assert.equal(result.status, 'updated');
  const values = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(values.github_host, 'mine.example.com');
  assert.equal(values.org_domain, 'id.example.com');
  assert.equal(values.extra, 1);
  assert.match(out, /kept: github_host/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('a dry run writes nothing and never prompts', async (t) => {
  const { home, file } = makeHome(t);
  const ask = async () => assert.fail('must not prompt');
  const { out } = await capture(() => writeValuesFile(file, { home, env: {}, ask, dryRun: true }));
  assert.ok(!fs.existsSync(path.dirname(file)));
  assert.match(out, /would add: .*stages\.dev\.profile/);
});

test('a malformed file is left untouched and its contents are not repeated', async (t) => {
  const { home, file } = makeHome(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const bad of ['{ "region": private-text', '[]']) {
    fs.writeFileSync(file, bad);
    await assert.rejects(
      () => writeValuesFile(file, { home, env: {} }),
      (/** @type {Error} */ err) => err.message.includes('left untouched') && !err.message.includes('private-text')
    );
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
});

const CLAUDE_DIR = path.join(__dirname, '..', 'claude');
const SHIPPED = fs
  .readdirSync(CLAUDE_DIR, { recursive: true })
  .map(String)
  .filter((rel) => fs.statSync(path.join(CLAUDE_DIR, rel)).isFile())
  .map((rel) => ({ rel, text: fs.readFileSync(path.join(CLAUDE_DIR, rel), 'utf8') }));

test('shipped skills and agents contain no account, internal, or machine specific values', () => {
  /** @type {[string, RegExp][]} */
  const patterns = [
    ['AWS account id', /\b\d{12}\b/g],
    ['Okta id', /\b0oa[A-Za-z0-9]{10,}\b/g],
    ['internal hostname', /\b[a-z0-9-]+\.siriusxm\.com\b/g],
    ['ticket number', /\bECOM-\d{4,}\b/gi],
    ['home directory', /\/(?:home|Users)\/[a-z][\w.-]*/g],
    ['email address', /\b[\w.+-]+@(?:siriusxm\.com|invoker\.one)\b/gi],
  ];
  const hits = SHIPPED.flatMap(({ rel, text }) =>
    patterns.flatMap(([name, re]) =>
      [...text.matchAll(re)]
        // Scala test selectors such as `-com.siriusxm.commerce` are package names.
        .filter((m) => !/^-?com\.siriusxm\.com$/.test(m[0]))
        .map((m) => `${rel}: ${name} at offset ${m.index}`)
    )
  );
  assert.deepEqual(hits, []);
});

test('every values.json key a skill names is a known key', () => {
  const users = SHIPPED.filter(({ text }) => text.includes('ai-dev/values.json'));
  assert.ok(users.length > 0);
  for (const { rel, text } of users) {
    const keys = [
      ...[...text.matchAll(/(?:^|\$\()v ([a-z][\w.]*)/gm)].map((m) => m[1]),
      // Underscored names in the second column of the placeholder tables.
      ...[...text.matchAll(/^\|[^|]*\|([^|]*)\|/gm)].flatMap((m) =>
        [...m[1].matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((k) => k[1])
      ),
      ...[...text.matchAll(/jq -r \.([a-z][\w.]*)/g)].map((m) => m[1]),
      ...[...text.matchAll(/`((?:stages|brm)\.[\w.<>]+)`/g)].map((m) => m[1].replace('<stage>', 'test')),
    ];
    assert.ok(keys.length > 0, `${rel} names no key`);
    for (const key of keys) assert.ok(key in VALUE_KEYS, `${rel}: unknown key ${key}`);
  }
});
