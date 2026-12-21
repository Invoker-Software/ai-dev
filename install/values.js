'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline/promises');

const VALUES_MARKER = '@@AI_DEV_VALUES@@';
const NO_VALUES = 'No values are written in this copy. Read them from the file named below.';

/**
 * Every value a skill may read, as a dotted path into values.json.
 * Identifiers only: never add an API key, password, or token here.
 * @type {Record<string, string>}
 */
const VALUE_KEYS = {
  github_host: 'GitHub Enterprise hostname',
  region: 'primary AWS region',
  org_domain: 'Okta org domain',
  oidc_client_id: 'Okta OIDC client id',
  fed_app_id: 'Okta AWS federation app id',
  ecs_cluster: 'ECS cluster name',
  api_key_caller: 'caller name of the integration-test API-key secret',
  atlas_bridge_table: 'atlas-bridge DynamoDB table name',
  ops_dir: 'local operations workspace directory',
  workspace_root: 'directory that contains the x-* workspaces',
  'brm.host': 'BRM API hostname',
  'brm.secret_path': 'Secrets Manager path prefix of the BRM client id and secret',
  'brm.ineligible_account': 'test account not eligible for MRD',
  'brm.ineligible_subscription': 'subscription id of that account',
  'brm.ineligible_device': 'device id of that account',
  'brm.eligible_account': 'test account eligible for MRD',
};
for (const stage of ['dev', 'test', 'prod']) {
  Object.assign(VALUE_KEYS, {
    [`stages.${stage}.profile`]: `${stage} AWS profile name`,
    [`stages.${stage}.account_id`]: `${stage} AWS account id`,
    [`stages.${stage}.role_arn`]: `${stage} engineer role ARN`,
    [`stages.${stage}.idp_arn`]: `${stage} Okta identity provider ARN`,
    [`stages.${stage}.domain`]: `${stage} internal service domain, without service and region`,
    [`stages.${stage}.secret_arn_prefix`]: `${stage} API-key secret ARN up to and including ":secret:"`,
  });
  // The engineer role reads the dev secrets directly, so dev needs no CI role.
  if (stage !== 'dev') {
    VALUE_KEYS[`stages.${stage}.ci_role_arn`] = `${stage} CI role ARN that can read API-key secrets`;
  }
}

/**
 * `AI_DEV_VALUES` is a test seam; skills always read the default path.
 * @returns {string}
 */
function resolveValuesPath() {
  return process.env.AI_DEV_VALUES || path.join(os.homedir(), '.config', 'ai-dev', 'values.json');
}

/**
 * @param {any} obj
 * @param {string} key
 * @returns {string}
 */
function getValue(obj, key) {
  const v = key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
  return typeof v === 'string' ? v : '';
}

/**
 * @param {any} obj
 * @param {string} key
 * @param {string} value
 * @returns {void}
 */
function setValue(obj, key, value) {
  const parts = key.split('.');
  const last = /** @type {string} */ (parts.pop());
  let o = obj;
  for (const p of parts) {
    if (o[p] === undefined) o[p] = {};
    if (typeof o[p] !== 'object' || o[p] === null) throw new Error(`"${p}" is not an object`);
    o = o[p];
  }
  o[last] = value;
}

/**
 * Read the scalar settings of each profile in okta-aws-cli's config. Handles
 * only the flat `awscli: profiles: <name>: key: value` layout that tool uses.
 * @param {string} text
 * @returns {Record<string, Record<string, string>>}
 */
function parseOktaProfiles(text) {
  /** @type {Record<string, Record<string, string>>} */
  const profiles = {};
  let base = -1;
  let nameIndent = -1;
  let name = '';
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)["']?([^\s"':#][^"':]*)["']?:(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const indent = m[1].length;
    if (base >= 0 && indent <= base) base = -1;
    if (base < 0) {
      if (m[2] === 'profiles') {
        base = indent;
        nameIndent = -1;
      }
      continue;
    }
    if (nameIndent < 0) nameIndent = indent;
    if (indent === nameIndent) {
      name = m[2];
      profiles[name] = {};
    } else if (name) {
      const raw = (m[3] || '').trim();
      const quoted = /^(["'])(.*?)\1/.exec(raw);
      profiles[name][m[2]] = quoted ? quoted[2] : raw.replace(/\s+#.*$/, '');
    }
  }
  return profiles;
}

/**
 * Collect what local tools already know. Reads only host names from the
 * GitHub CLI's hosts.yml, never its tokens.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
function collectLocalValues(home, env) {
  /** @type {Record<string, string>} */
  const found = {};

  const oktaPath = path.join(home, '.okta', 'okta.yaml');
  if (fs.existsSync(oktaPath)) {
    const profiles = parseOktaProfiles(fs.readFileSync(oktaPath, 'utf8'));
    for (const [name, p] of Object.entries(profiles)) {
      for (const [key, field] of [
        ['org_domain', 'org-domain'],
        ['oidc_client_id', 'oidc-client-id'],
        ['fed_app_id', 'aws-acct-fed-app-id'],
      ]) {
        if (p[field] && !found[key]) found[key] = p[field];
      }
      const stage = /(?:^|[-_])(dev|test|prod)$/.exec(name);
      if (!stage || found[`stages.${stage[1]}.profile`]) continue;
      const prefix = `stages.${stage[1]}`;
      found[`${prefix}.profile`] = name;
      if (p['aws-iam-role']) found[`${prefix}.role_arn`] = p['aws-iam-role'];
      if (p['aws-iam-idp']) found[`${prefix}.idp_arn`] = p['aws-iam-idp'];
      const account = /^arn:[^:]+:iam::(\d{12}):/.exec(p['aws-iam-role'] || '');
      if (account) found[`${prefix}.account_id`] = account[1];
    }
  }

  const hostsPath = path.join(env.GH_CONFIG_DIR || path.join(home, '.config', 'gh'), 'hosts.yml');
  const hosts = fs.existsSync(hostsPath)
    ? [...fs.readFileSync(hostsPath, 'utf8').matchAll(/^["']?([A-Za-z0-9.-]+)["']?:\s*$/gm)].map((m) => m[1])
    : [];
  const enterprise = [...new Set([env.GH_HOST || '', ...hosts])].filter((h) => h && h !== 'github.com');
  if (enterprise.length === 1) found.github_host = enterprise[0];

  return found;
}

/**
 * Create or fill the local values file. A value already in the file always
 * wins over a collected one. Prompts only when the file does not exist yet
 * and `ask` is given, so later installs never repeat the questions. Prints
 * value names, never contents.
 * @param {string} valuesPath
 * @param {{ dryRun?: boolean, home?: string, env?: NodeJS.ProcessEnv, ask?: (question: string) => Promise<string> }} [options]
 * @returns {Promise<{ status: 'created' | 'updated' | 'unchanged', missing: string[] }>}
 */
async function writeValuesFile(valuesPath, options = {}) {
  const { dryRun = false, home = os.homedir(), env = process.env, ask } = options;
  const existed = fs.existsSync(valuesPath);
  /** @type {any} */
  let values = {};
  if (existed) {
    try {
      values = JSON.parse(fs.readFileSync(valuesPath, 'utf8'));
    } catch {
      // The parser's message can quote file contents, so it is not repeated.
      throw new Error(`Could not parse ${valuesPath} (left untouched)`);
    }
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      throw new Error(`${valuesPath} is not a JSON object (left untouched)`);
    }
  }

  const collected = collectLocalValues(home, env);
  /** @type {string[]} */
  const added = [];
  let changed = !existed;
  for (const key of Object.keys(VALUE_KEYS)) {
    const current = getValue(values, key);
    if (current) {
      if (collected[key] && collected[key] !== current) {
        console.log(`kept: ${key} (differs from the value found on this machine)`);
      }
      continue;
    }
    let value = collected[key] || '';
    if (!value && !existed && !dryRun && ask) {
      value = (await ask(`${VALUE_KEYS[key]} [${key}] (Enter to skip): `)).trim();
    }
    if (value) added.push(key);
    // Blank entries are written too, so the file lists what can be filled in.
    if (value || !existed) {
      setValue(values, key, value);
      changed = true;
    }
  }

  const missing = Object.keys(VALUE_KEYS).filter((key) => !getValue(values, key));
  const status = !changed ? 'unchanged' : existed ? 'updated' : 'created';
  const verb = !changed ? 'unchanged' : dryRun ? 'would write' : 'writing';
  console.log(`${verb}: ${valuesPath}`);
  if (added.length) console.log(`${dryRun ? 'would add' : 'added'}: ${added.join(', ')}`);
  if (missing.length) console.log(`not set (add them to ${valuesPath}): ${missing.join(', ')}`);

  if (!dryRun) {
    if (changed) {
      fs.mkdirSync(path.dirname(valuesPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(valuesPath, JSON.stringify(values, null, 2) + '\n', { mode: 0o600 });
    }
    // `mode` above applies only to a new file.
    fs.chmodSync(valuesPath, 0o600);
  }
  return { status, missing };
}

/**
 * Replace the `@@AI_DEV_VALUES@@` marker in a skill with the set values of
 * every key that skill names, so an installed copy needs no lookup.
 * @param {string} text
 * @returns {string}
 */
function renderValues(text) {
  if (!text.includes(VALUES_MARKER)) return text;
  const valuesPath = resolveValuesPath();
  const values = fs.existsSync(valuesPath) ? JSON.parse(fs.readFileSync(valuesPath, 'utf8')) : {};
  const lines = Object.keys(VALUE_KEYS)
    .filter((key) => {
      const generic = key.replace(/^stages\.\w+\./, 'stages.<stage>.');
      return [`\`${key}\``, `\`${generic}\``, `jq -r .${key}`].some((name) => text.includes(name));
    })
    .filter((key) => getValue(values, key))
    .map((key) => `- \`${key}\`: \`${getValue(values, key)}\``);
  const block = lines.length
    ? `Values on this machine, written by the installer. Use them directly; read the file only for a key not listed:\n\n${lines.join('\n')}`
    : NO_VALUES;
  return text.replaceAll(VALUES_MARKER, () => block);
}

/**
 * Run the collection against the real home directory, prompting only on a
 * terminal.
 * @param {boolean} dryRun
 * @returns {Promise<void>}
 */
async function runValues(dryRun) {
  const valuesPath = resolveValuesPath();
  console.log(`--- skill values: ${valuesPath} ---`);
  const rl =
    process.stdin.isTTY && !dryRun && !fs.existsSync(valuesPath)
      ? readline.createInterface({ input: process.stdin, output: process.stdout })
      : undefined;
  try {
    await writeValuesFile(valuesPath, { dryRun, ask: rl ? (q) => rl.question(q) : undefined });
  } finally {
    if (rl) rl.close();
  }
}

module.exports = {
  VALUES_MARKER,
  NO_VALUES,
  renderValues,
  VALUE_KEYS,
  resolveValuesPath,
  parseOktaProfiles,
  collectLocalValues,
  writeValuesFile,
  runValues,
};
