# install/ — write contract

For project-local setup with `general` and `siriusxm` profiles, use
`node install/cli.js init <project> --profile general --runtime claude`.
See the root README for runtime layouts, managed preferences, updates, and
optional skills. The `init` path invokes no external commands and makes no
home-level writes. The contract below describes the global Claude
config-directory command.

What `install/cli.js` writes, and where, when run as:

```
npx github:Invoker-Software/ai-dev <config-dir> [<config-dir> ...] [--profile general|siriusxm] [--skill <name>]
```

Without options, only the `general` profile is installed. `--profile siriusxm`
adds the SiriusXM skills, and `--skill <name>` (repeatable) adds an optional
skill. The profiles are the same as for `init`; see `install/profiles.json`.
Skills from an earlier install that are not selected are left in place; delete
their directories to remove them.

## Into each named config directory

For every config directory named on the command line:

- **Selected artifacts.** Every file under `claude/agents/*.md` and every
  file inside a selected `claude/skills/*` directory, deployed
  to the matching path under that config directory. A file is written only
  when its content differs from what is already there.
- **MCP registration.** When the optional `codebase-memory-mcp` tool is
  installed, it is registered via `claude mcp add` (a leftover `vexp` registration is removed first,
  best-effort). Never hand-edits `.claude.json`.
- **The manifest.** `<config-dir>/ai-dev/manifest.json`, recording the
  installed commit and the deployed artifact list. Rewritten on every
  successful run.

## Without codebase-memory-mcp

The tool is optional. When it is not on `PATH`, or is older than the version
floor, the installer prints a notice with the install or upgrade command and
continues. It skips the MCP registration, the agent tool grant, and the
`~/.gsd/defaults.json` write described below. Skills, agents, the manifest, and
the values file are installed as selected. Rerun the installer after installing
the tool to add the skipped parts. The `claude` binary is still required.

## Agent tool grant (in place, same directory)

The installer also appends `mcp__codebase-memory-mcp__*` to the `tools:`
frontmatter of every `gsd-*.md` agent definition already present in that
same config directory's `agents/` folder — files the installer did not
deploy and does not own, put there by a separate `gsd-core` install. This
exists so a GSD agent can read the code graph without a separate manual
step.

It never touches a file this installer itself deploys: the grant step is
filtered to the `gsd-` filename prefix, which is disjoint from every
artifact under `claude/agents/`. Without that filter, the two stages would
rewrite each other's output on alternating runs.

Idempotent and dry-run safe: an already-granted definition is left byte-
identical, and a definition whose `tools:` value the installer cannot
safely rewrite (a quoted scalar, a flow sequence, or no `tools:` key at
all) is skipped and reported rather than corrupted.

## Home-level write (contract change)

The installer also writes a file **outside** every config directory
named on the command line: `~/.gsd/defaults.json` (or the path named by
`AI_DEV_GSD_DEFAULTS`, when set — this is the installer's test-injection
seam, and the only reason this file is never touched by `npm test`).

This is new: every other write this installer makes lands inside a config
directory the caller explicitly named. This one does not, because it
exists to survive an event the in-place grant above cannot: a later
`gsd-core` install overwrites the agent definitions the in-place grant just
edited, discarding that grant. Merging the same grant into
`~/.gsd/defaults.json`'s wildcard `agent_tools` selector (`"*"`) is what
lets `gsd-core` re-derive it the next time it runs.

The write is a merge, never an overwrite: unrelated top-level keys and
every other `agent_tools` selector are preserved untouched, and the grant
is added to the wildcard selector's existing entries rather than replacing
them. If the grant is already present, nothing is written at all — the
file's existing formatting is never reflowed. A file this installer cannot
parse, or whose `agent_tools` (or wildcard selector) is not the shape it
expects, makes the run throw and name the file, rather than being
overwritten.

## Skill values file

With `--profile siriusxm`, the installer also creates
`~/.config/ai-dev/values.json` (directory `0700`,
file `0600`) and writes its values into the installed copies of the skills that
use them, at the `@@AI_DEV_VALUES@@` marker. The repository contains only the
marker, and project installs (`init`) never contain the values. After editing
the file, rerun the installer to refresh the installed copies. The
known keys are listed in `VALUE_KEYS` in `install/values.js`.

- Collected automatically: Okta profile settings from `~/.okta/okta.yaml`, and
  the GitHub Enterprise hostname from `GH_HOST` or the host names in the GitHub
  CLI's `hosts.yml`.
- Asked once: when the file does not exist and the installer runs on a
  terminal, it asks for the remaining values. Enter skips one.
- A value already in the file is never replaced. Edit the file to change one.
- Missing values do not stop the install; their names are printed. Values are
  never printed.
- Identifiers only. Do not store API keys, passwords, or tokens in it.

`node install/cli.js values [--dry-run]` updates only this file. It needs no
network access. `AI_DEV_VALUES` overrides the path for tests; skills always
read the default path. `ai-dev init` does not write this file.

## `--dry-run`

Identical discovery and comparison run for every write described above.
Nothing is written anywhere — including zero writes to the home-level
`~/.gsd/defaults.json` (or its `AI_DEV_GSD_DEFAULTS` override) and to the skill
values file.
