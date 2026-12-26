# FreeHand preset for DeepSeek Harness

A DSH bundle that adds one agent preset. The model gets the original FreeHand system prompt, one
`bash` tool, and a transcript file it edits itself. No threshold compaction; overflow can trigger a recovery summary.

- **Preset id:** `freehand`, shown as **FreeHand** in the new-session preset list.
- **Model-facing tools:** `bash` only. The Host's own fallback shell tool stays registered at the
  root but is masked inside this preset's scope; a provider that registers an Agent-scoped tool
  (the desktop CUA provider's `cua_run_code`) is projected out of this scope's tool view as well.
- **Preset ownership:** a blank session created under another preset and switched to FreeHand with
  the native preset selector is owned by FreeHand from the selection onward; a session switched
  away stops being touched. Ownership follows the session's current effective preset (including
  recovery from the log), not the immutable creation header.
- **Bash:** native sandboxed `bash -c` under the DSH permission policy, without forcing a login shell. On Windows
  only **full access** works; the confined modes fail closed (see the note in `cordis.patch.yml`).
- **History:** the model reads and writes `$DSH_HOME/freehand/transcripts/<hex session id>/transcript.json`
  with its own bash tool. The system prompt names the file through the fixed shell variable
  `$DSH_FREEHAND_TRANSCRIPT`; DSH's native managed shell environment sets it to the calling
  FreeHand session's own file for each bash call. Sessions under other presets, including
  Standard, do not receive the variable. The prompt text is therefore identical for every
  FreeHand session, and a forked FreeHand child gets its own value for the same text. The Host
  validates each edit, writes one native replacement event, and leaves the original session log
  replayable.

- **Images:** append `{"type":"image","path":"assets/example.png"}` to a user message's content. Use a local file inside the current workspace. Vision models receive native attachments; text-only models see placeholders.
- **Usage:** the status line separates the current estimate from the last measured input. DSH totals exclude auxiliary summaries and are not a bill.
- **Timeouts:** 120 seconds by default, up to 24 hours via `timeoutMs`. No background job parameter. On Windows, child processes may survive cancellation or timeout.

## Windows Bash selection

In Plugins → FreeHand, the owner can save a local Git Bash or MSYS2 `bash.exe` path or restore automatic detection. An invalid override fails closed. Otherwise the executor checks the Host PATH, then uses a persisted scan result. If neither is available and no scan was attempted, the first Bash call enumerates fixed NTFS volumes once via PowerShell, without installing an index, changing PATH or elevating privileges. Access or script policy can prevent scanning. Only Rescan repeats the operation, even after failure or interruption. Rescanning does not clear your override.

Discovery excludes WSL and WindowsApps aliases. On disk, only a standard Program Files Git installation is picked automatically; select other trusted candidates yourself. The layout check is not a signature check. Settings and scan results live in the Host storage domain, not in session history. Non-Windows systems use DSH's native shell unchanged.

## Optional initial context

Disabled by default. Set `initialContext: true` under `freehand-context.config` in the preset declaration to include local DSH and shared agents user instructions and skill summaries in new sessions. This sends those instructions and skill paths to the model and stores them in editable history. The model reads matching files using Bash; no skill tool or watcher is added.

`trustedProjects` defaults to `[]`. Only list canonical absolute working directories you trust. A match enables that exact directory's `AGENTS.md` (otherwise `CLAUDE.md`) and `.dsh/skills` and `.agents/skills`. No ancestor or descendant inherits trust. Linked project instruction files are ignored; a project skill root with a linked entry is skipped. Remote sessions get no initial block. This controls automatic discovery, not what full-access Bash can read.

## Install

Version 0.1.5 targets DSH `^0.4.0-alpha.1`. Extract `local-dsh-freehand-preset-0.1.5.tgz`, then open **Plugins** > **Add plugin** and select
the extracted `package` directory. Keep the directory if linked. DSH may need network access
to check dependencies. Restart when prompted before verifying the new version.

The archive's single top-level entry is `package/`; that directory is the bundle root, and it is
the one to select. Do not point at its parent, which holds no `package.json`.

Installing a bundle runs plugin code in the Host process, so it needs full access or an approval.
The package stays `private` in its manifest: it is installed from a local path, never from a
registry.

Start a new session and pick **FreeHand** in the preset list. Existing sessions keep the preset
they started with. Sessions created before 0.1.3 are not migrated; see the upgrade note below.

## Upgrade from 0.1.2 or earlier

Versions up to 0.1.2 wrote each session's absolute transcript path into its system prompt. 0.1.3
keeps that prompt text fixed and resolves the path only in the bash environment. There is no
migration for old sessions. Back up your DSH user data before upgrading — at least
`$DSH_HOME/freehand/transcripts` and any session records you want to keep. After the upgrade,
old FreeHand sessions (and forks previously made from them) must not be continued: on their
first new turn DSH appends a reset system prompt because the text changed, and FreeHand refuses
the request with `expected stable system head`. Start a new FreeHand session instead; new
sessions and forks created from them use the fixed prompt from their first turn.

## What is in the package

| File | Purpose |
| --- | --- |
| `package.json` | Manifest: bundle patch, `engines.dsh`, display exports, peer DSH packages. |
| `cordis.patch.yml` | Inserts the Host settings and the isolated FreeHand preset. |
| `client.js`, `settings-remote.cjs`, `settings.cjs` | Plugin settings, owner-only API and persistent storage. |
| `bash-path.cjs`, `bash-executor.cjs`, `scan-ntfs.ps1` | Windows executable selection, sandbox integration and one-shot MFT discovery. |
| `plugin.cjs` | Host entry of the preset: transcript store, current-preset binding, expansion hook, prompt variables, and the shared managed-environment contributor. |
| `context.cjs` | Snapshot/commit/expand logic and the `llm/stream` interception. |
| `initial-context.cjs` | Optional, once-only local instructions and skill catalog. |
| `transcript.cjs` | Per-session transcript directory, atomic writes, rejected-edit retention. |
| `tools-only.cjs` | Keeps only `bash` visible in this preset's scope: masks inherited tool names and projects out Agent-scoped registrations. |
| `dsh-require.cjs` | Resolves a DSH package from the running Host. |
| `locale/*.json` | Plugin Manager title, description and detail document. |
| `icon.svg`, `docs/` | Icon and the single feature image for the bundle's detail page. |
| `LICENSE`, `NOTICE` | License for this package, and the attribution of the FreeHand prompt. |

## Verify an extracted copy

The package ships only runtime files and display resources, so it carries no tests. Its offline
regression suite — the preset declaration, the single-tool contract, real `bash` execution, and
the install-time check that unpacks the archive into a throwaway profile — lives in the
development checkout, which is not part of this archive.
