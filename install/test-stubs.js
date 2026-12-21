'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Puts stand-in `claude` and `codebase-memory-mcp` programs first on PATH, so
// tests that reach the prerequisite checks need neither tool installed.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dev-stubs-'));
fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(
  path.join(dir, 'codebase-memory-mcp'),
  '#!/bin/sh\necho "codebase-memory-mcp 0.10.8"\n',
  { mode: 0o755 }
);
process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
// Deploys must not read the developer's real values file.
process.env.AI_DEV_VALUES = path.join(dir, 'values.json');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
