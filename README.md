<h1 align="center">codex-atlas</h1>

<div align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="https://github.com/user-attachments/assets/9157ce6d-6d39-4072-8bc2-39b4bfef6b24">
    <source
      media="(prefers-color-scheme: light)"
      srcset="https://github.com/user-attachments/assets/a85cd64c-5b2e-4ba1-b30d-a8d880ce4089">
    <img
      src="https://github.com/user-attachments/assets/91b1f6fd-30d2-45a1-8f02-8febad5ad5b4"
      alt="codex-atlas — One CLI for tracking your Codex usage">
  </picture>
</div>

<div align="center">

**codex-atlas** is a single, polished, interactive toolkit that reads your local
**Codex** session transcripts and git history and turns them into
session stats, tool usage breakdowns, streaks, burnout signals, cost/cache
savings, team leaderboards, and more — in one menu, against one local
SQLite database, with nothing sent over a network.

</div>

<div align="center">

![Last Commit](https://img.shields.io/github/last-commit/sasly2048/cli-unified)
![License](https://img.shields.io/badge/License-MIT-informational.svg)
![Made with Love](https://img.shields.io/badge/Made%20with-%E2%9D%A4-red)
![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-blue)
![Node](https://img.shields.io/badge/Node-%E2%89%A518.17-339933?logo=node.js&logoColor=white)
![Runtime](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)

</div>

<div align="center">

  [![Ko-fi](https://img.shields.io/badge/Support-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/sasly204800)

</div>

> [!NOTE]
> **This repository is a Codex-only adaptation** of the original **[cc-atlas](https://github.com/sasly2048/cc-atlas)** project. It is designed specifically for **OpenAI Codex** and its transcript format. The **original project** is **[cc-atlas](https://github.com/sasly2048/cc-atlas)**, which was built for **Claude Code** and serves as the **upstream repository**.

---

## Overview

Every time you use Codex, it writes a JSONL transcript of the session
to `~/.codex/projects/`. codex-atlas reads that history (and, optionally, git
log data from repos you point it at) and turns it into an interactive,
terminal-native dashboard — no telemetry, no external API calls, no account.
Everything is computed locally and stored in one SQLite database at
`~/.codex-atlas/toolkit.sqlite3`.

It's a single, consolidated tool: one menu covering session stats, tool
usage, streaks, burnout, git activity, cost/cache savings, and more,
instead of a dozen separate single-purpose scripts — plus a handful of
capabilities, like cross-project comparison, team leaderboards, anomaly
detection, and a local Q&A command, that go beyond what any one-off script
does. See [Features](#features) below.

The idea and initial feature set are inspired by, and partly repackaged
from, [yurukusa](https://www.npmjs.com/~yurukusa)'s catalog of Claude Code
analytics packages — full credit and the complete package-by-package
mapping are in [Credits & inspiration](#credits--inspiration) and
[AUDIT.md](./AUDIT.md).

<p align="center">
  <img src="https://github.com/user-attachments/assets/d5ef1506-9d6e-42db-9d8f-925edd651b04"
       alt="Screenshot 1"
       width="380" />
  <img src="https://github.com/user-attachments/assets/44650e86-62a4-49a1-9822-02604462303b"
       alt="Screenshot 2"
       width="380" />
</p>


## How it works

1. **`codex-atlas sync`** walks `~/.codex/projects/**/*.jsonl`, incrementally
   parsing any file whose mtime/size changed since the last run, and
   upserts sessions + tool calls into SQLite. It does the same for any git
   repos in `config.gitRepos` (`git log --numstat`), and for any teammates'
   transcript directories in `config.team.members`.
2. **Analytics run as pure functions** over the ingested rows — no
   filesystem or terminal dependency, so every module in `src/analytics/`
   is unit-testable in isolation (data in, stats out).
3. **The interactive menu** (or a non-interactive CLI subcommand) renders
   whichever screen you pick, computing only what that screen needs —
   there's no eager full-load of your history into memory.
4. **Reports and exports** (Markdown, HTML, a Prometheus metrics feed, a
   JSON summary, a README badge) are just alternate renderers over the same
   computed stats.

## Features

- **Core analytics** — session stats (duration, turns, fire-and-forget rate),
tool usage (frequency, first/last tool, pairs, trigrams, bursts), streaks &
reliability (error rate, clean-call streaks, self-recovery), burnout &
wellness (risk score, peak hours, late-night rate, weekly momentum), git
activity (commits, AI-attributed commits, ghost days), a GitHub-style
heatmap, cost & cache savings, content analysis (hottest files, languages,
bash commands), context & thinking (compaction rate, thinking-block usage),
human/AI collaboration (autonomy rate, check-in cadence, plan mode), model
usage + a task-complexity model recommender, and a personality/achievements
layer with 22 archetypes across professional/technical/fun/premium styles.

- **Extras** — cross-project comparison, session replay, team activity,
anomaly detection, goals & progress tracking, a local pattern-matched
"ask" command, and Prometheus/JSON export. See the [dedicated
section](#extras) below for what each one does.

- **Output** — Markdown/HTML/standup/receipt/compare reports, a self-contained
SVG README badge, a cron-friendly streak-risk alert, a live session monitor,
and a one-line `status` command for shell prompts or a statusline widget.

- **Extensibility** — a plugin system (`config.plugins.enabled`) for adding
your own menu screens with dependency-injected access to the same SQLite
connection and config, without touching this package's source.

## Extras

A handful of capabilities that go beyond a straightforward stats dashboard:

- **Cross-project comparison** (`src/analytics/project-compare.ts`) — put
  two projects side by side with computed deltas, e.g. *"webapp gets 2.3x
  more autonomous work than api-server."*
- **Session replay** (`src/analytics/session-replay.ts`) — compresses one
  session's tool-call stream into a scannable arrow chain
  (`Read → Edit → Bash(fail) → Bash`) instead of scrolling raw JSONL.
- **Team activity** (`src/analytics/team.ts`, `config.team.members`) —
  point codex-atlas at teammates' own `~/.codex/projects` directories (still
  read locally — no server, no new network calls) and get a per-person
  leaderboard in the same database.
- **Anomaly detection** (`src/analytics/anomalies.ts`) — flags days/sessions
  that are statistically unusual (z-score over daily hours, error rate, and
  session length) instead of leaving outliers to be eyeballed on a heatmap.
- **Goals & progress** (`src/analytics/goals.ts`, `config.goals`) — set a
  weekly-hours or streak target and track ongoing progress, not just a
  last-minute "streak about to lapse" nudge.
- **Ask** (`src/services/nlq.ts`, `codex-atlas ask "…"`) — a fixed, documented
  vocabulary of questions (hours / sessions / error rate / streak / burnout
  / top tool / cost / commits, optionally scoped to a project and a period)
  answered by pattern-matching against locally computed stats. **Not** an
  LLM integration — no network call, no API key — and it says so plainly
  when it doesn't recognize a question.
- **Export** (`src/reports/prometheus.ts`, `src/reports/json-export.ts`,
  `codex-atlas export`) — Prometheus text-exposition format for an existing
  Grafana/Prometheus stack, or a JSON summary for anything else.
- **Status** (`codex-atlas status [--json]`) — a compact one-liner
  (`🔥 5d · 2.3h today · 🟢 low`) meant to be shelled out to from a shell
  prompt (a starship "custom" module, a tmux `status-right` script) or a
  VS Code task/extension that runs a command and shows its output in the
  status bar.

## Tech stack

| Layer | Technology |
|---|---|
| **Language** | TypeScript (strict mode), ESM, Node.js ≥18.17 |
| **CLI** | Commander, Inquirer |
| **Terminal UI** | Chalk, gradient-string, Boxen, cli-table3, Ora |
| **Database** | SQLite via better-sqlite3 (WAL mode, typed repositories, append-only migrations) |
| **Git integration** | simple-git (`git log --numstat` parsing, AI-attribution heuristics) |
| **Testing** | Vitest (unit + integration + CLI-process tests) |
| **CI** | GitHub Actions — ubuntu/macOS/Windows × Node 18/20 matrix |

## Getting started

```bash
npm install -g codex-atlas
codex-atlas            # interactive menu (default)
```

```bash
codex-atlas sync                              # ingest transcripts + configured git repos
codex-atlas doctor                            # environment health check
codex-atlas report week --format markdown     # non-interactive report to stdout
codex-atlas badge                             # generate a README stats badge SVG
codex-atlas alert                             # exit non-zero if your streak is about to lapse (cron-friendly)
codex-atlas ask "how many hours this week"    # pattern-matched Q&A over your local stats
codex-atlas status                            # one-line summary for a shell prompt/statusline
codex-atlas export --format prometheus        # metrics for an existing Grafana/Prometheus stack
```

### From source

```bash
git clone https://github.com/sasly2048/cli-unified.git codex-atlas
cd codex-atlas
npm install

npm run dev -- menu     # run from source via tsx, no build step needed
```

Other scripts: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`.

### As a Codex plugin

codex-atlas also ships as a [Codex plugin](https://code.codex.com/docs/en/plugins),
so Codex can answer questions about your own usage directly in chat —
"how many hours have I used Codex this week" gets answered without
you leaving the conversation.

```
/plugin marketplace add sasly2048/cli-unified
/plugin install codex-atlas@codex-atlas-marketplace
/reload-plugins
```

Or try it without installing, from a checkout:

```bash
codex --plugin-dir /path/to/cli-unified
```

First use triggers a one-time setup (installs dependencies and builds
codex-atlas into `~/.codex/plugins/data/codex-atlas/`) — give it a few seconds
on the first session after install; every session after that is instant.

**What you get:**
- A model-invocable **insights** skill — ask about hours, sessions,
  streaks, error rate, burnout, cost, or top tools in plain language and
  Codex runs `codex-atlas sync` + `codex-atlas ask` for you, no slash command
  needed.
- Manual commands: `/codex-atlas:sync`, `/codex-atlas:status`,
  `/codex-atlas:report [period] [format]`, `/codex-atlas:export [prometheus|json]`,
  and `/codex-atlas:menu` (points you to the full interactive menu, which
  needs a real terminal — see below).
- The plugin exposes a bare `codex-atlas` command on `PATH` inside Codex's
  Bash tool, backed by the same CLI described throughout this
  README — see [`.codex-plugin/plugin.json`](./.codex-plugin/plugin.json),
  [`skills/`](./skills/), and [`hooks/hooks.json`](./hooks/hooks.json).

The full interactive menu (Dashboard, Compare two projects, Session
replay, Team activity, Anomalies, Goals) still needs a real TTY and isn't
driven through the plugin — run bare `codex-atlas` in your terminal for that,
same as the npm install path above.

## What it reads

- **Codex session transcripts** — `~/.codex/projects/**/*.jsonl` (or
  a custom path set in Settings). This is the same on-disk history Codex
  itself writes; codex-atlas never talks to a network API to get it.
- **Git history** — for repos you add in Settings, via `git log --numstat`.
- **Teammates' transcript directories** (optional) — entries in
  `config.team.members` are read the same way, tagged separately in the
  same local database. Still entirely local.

codex-atlas reads **only** `~/.codex/projects` (or a configured override) —
it does not scan or read session data from any other coding-agent tool.

## Configuration

One file, `~/.codex-atlas/config.json`, covers everything — theme, the Codex
projects directory, git repos to track, burnout thresholds, alert
sensitivity, report output location, team members, goals, and enabled
plugins. Edit it directly or use the **Settings** menu (team members) and
**Goals** screen (goal targets). See
[`src/core/config.ts`](./src/core/config.ts) for the full shape and
defaults.

## Project structure

```
src/
  cli.ts                 Commander entry point (interactive menu + subcommands)
  core/                   config, paths, logger, bootstrap
  db/                     SQLite schema, append-only migrations, typed repositories
  services/               transcript parsing, ingestion, git history, natural-language Q&A
  analytics/               pure functions: data in, stats out (18 modules)
  ui/                      theme, prompts, tables, spinners, heatmap rendering
  reports/                  Markdown/HTML/standup/receipt/badge/Prometheus/JSON renderers
  commands/                 menu wiring + view functions
  plugins/                  plugin type + loader

test/
  unit/                    pure-function tests, no I/O
  integration/             SQLite + filesystem tests, temp directories
  cli/                     spawns the CLI via tsx, checks exit codes and stdout

.codex-plugin/            Codex plugin manifest + single-plugin marketplace catalog
skills/                    Codex skills that shell out to the built CLI (see below)
hooks/                     SessionStart hook that builds codex-atlas into the plugin data dir
```

Note the two different "plugin" concepts in this repo: `src/plugins/` is
codex-atlas's **own** extensibility system (add a menu screen without
touching this package — see [Plugins](#plugins) below). The top-level
`.codex-plugin/`, `skills/`, and `hooks/` are what make codex-atlas
installable **as a Codex plugin** (see
[As a Codex plugin](#as-a-codex-plugin) above) — unrelated to
each other, sharing only the word "plugin."

- **Modular by layer**, not by original package — `analytics/` is pure
  functions over typed records, easy to unit test without touching the
  filesystem or a terminal.
- **One SQLite database**, incrementally updated — re-running `sync` only
  re-parses transcript files whose mtime/size changed, so it stays fast
  against years of history.
- **Lazy, minimal startup** — the CLI only opens the database and loads
  what a given menu screen needs.

## Plugins

Add your own menu entries without touching this package. In
`~/.codex-atlas/config.json`:

```json
{ "plugins": { "enabled": ["my-codex-atlas-plugin"] } }
```

Where `my-codex-atlas-plugin` is an installed (or absolute-path) ESM module
whose default export matches:

```ts
import { definePlugin } from "codex-atlas";

export default definePlugin({
  id: "my-plugin",
  menuLabel: "🔍 My Analyzer",
  run(ctx) {
    // ctx.db     — the same SQLite connection (see src/db/repositories.ts)
    // ctx.config — the loaded ToolkitConfig
  },
});
```

## Data fidelity notes

- Codex's transcript format isn't formally documented; the parser in
  `src/services/transcript-parser.ts` is deliberately defensive about
  missing/unexpected fields rather than crashing on them.
- Dollar figures (Cost & Cache) use an illustrative blended rate, not
  the model provider's actual per-model, per-date pricing — treat them as
  directional. See `src/analytics/cost.ts`.
- "Ghost days" and AI-commit attribution are a heuristic: a commit is
  AI-attributed if it carries a conventional
  `Co-Authored-By: Claude` or `Co-Authored-By: Codex` trailer, or falls
  inside a recorded session window. See `src/services/git-service.ts`.
- `codex-atlas ask` is pattern-matching over a fixed, documented vocabulary,
  not a language model — see [Extras](#extras).

## Credits & inspiration

codex-atlas is inspired by, and its initial feature set is repackaged from,
[yurukusa](https://www.npmjs.com/~yurukusa)'s catalog of Claude Code
analytics packages — full credit for those original ideas belongs there.
See [AUDIT.md](./AUDIT.md) for the complete package-by-package mapping.
codex-atlas is an independent, clean-room reimplementation with no code
dependency on yurukusa's packages, and isn't affiliated with or endorsed
by yurukusa.

## Development

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run build
npm run dev -- menu   # run the CLI from source via tsx, no build step
```

## Migrating from an individual `cc-*` package

See [MIGRATION.md](./MIGRATION.md).

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for
setup, code locations, and the pre-PR checklist before opening an issue or
pull request.

## Status

Actively developed. Core ingestion, the full analytics/menu/report surface,
and the team/goals/anomaly/export additions are solid and covered by tests
(unit, integration, and CLI-process). Known gaps are tracked explicitly in
[AUDIT.md](./AUDIT.md)'s "Documented gaps" section rather than left
silent — mostly narrower sub-metrics from the original packages that
weren't reproducible from the transcript format with confidence.

## License

MIT — see [LICENSE](./LICENSE).
