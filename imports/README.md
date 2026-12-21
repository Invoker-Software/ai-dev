# Local skill import

The 2026-11-16 import contains 28 custom skill packages and preserves the four
packages already owned by ai-dev. Those 32 packages live in `claude/skills/`;
the existing installer discovers their `SKILL.md` files and support files.

The 2026-11-27 refresh updates five files across three packages from their
recorded primary sources: `pr-description`, `setup-x-workspace`, and
`sxm-service-call`. The changes cover PR writing, routine Git command-log
exclusions, service certificate trust, and geo-service requests. Package
classification is unchanged. The inventory records current hashes and the
refresh date; the original import date remains available.

On 2026-12-02, the newly authored `iswi-maintain-pr` skill was added to the
general profile for Claude and Codex, bringing the library to 33 packages.
Its matching discoverable Codex copy is recorded as its local source.

On 2026-12-20, the Document Naming rule was added to the canonical general
rules and the Claude snapshot. The three `setup-x-workspace` command-log
templates were changed in ai-dev to use one `yymmdd-hhmm-commands.md` per day.
The installed copies in `~/.claude` and `~/.claude-me` were updated to match.

The same day, `aws-auth` and `sxm-service-call` were refreshed from
`~/.claude/skills`. The `sxm-service-call` command-log reference was changed in
ai-dev to the daily filename.

Skill text must not contain internal, account-specific, or computer-specific
values. Imported packages had such values replaced with placeholders and lookup
instructions, so they differ from their recorded local sources. A later refresh
must apply the same replacements. Skills read the real values at run time from
`~/.config/ai-dev/values.json`; see `install/README.md`.

Only skills without a known public upstream were selected. Sources include
custom global Claude and Codex skills, private SiriusXM work repositories,
and the private SiriusXM plugin marketplace. Standalone custom skills were
classified from local provenance; public availability was not established by
searching their contents online.

Public GSD distribution skills, Codex system skills, official marketplace
skills, synchronized vendor skills, and VirtusLab Cellar were excluded.
Temporary directories, npm caches, and backups were excluded.

`local-skills.json` records selected sources, other local copies, destination
paths, and SHA-256 hashes of every package file and global rule source.
Existing ai-dev packages take precedence. For new packages, the primary
Claude profile takes precedence over alternate profiles, Codex copies, work
repositories, and marketplace copies. Other versions are left in their
original locations. Other imported package contents are unchanged.

Some skills depend on private repositories, machine-specific paths, GSD,
corporate access, or MCP tools. Importing a package does not install those
dependencies or authorize its commands. Global rules and current user
instructions take precedence over skill instructions, including older skill
instructions about publishing or Docker tests.

Global preference snapshots are stored under `rules/`; see `rules/README.md`
for their relationship to canonical project rules. `ai-dev init` now selects
general or SiriusXM skills and merges project preferences; the legacy global
installer still deploys every source skill and agent. No active global
configuration was changed by the import.
