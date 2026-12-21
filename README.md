# Task watchdog (dsh-task-watchdog)

A watchdog for every AI turn. When time is up it checks if the model is still doing real work: progressing → extend; suspicious → **only nudge, never block**; hard loop → force wrap-up. It never cancels the session.

> Community release notes: [docs/RELEASE.md](docs/RELEASE.md) (what it is, who it is for, what it never does, how to configure, risks).

## Why

A deadline written in the prompt is only a suggestion — a model can ignore it and turn a two-minute job into an hour of tool-call loops. This plugin observes the tool calls in the framework and nudges, stopping only on hard loop evidence.

## Install

Requires DSH 0.3.0-rc.1 or newer. In the **Plugins** page choose **Add plugin / local directory** and point it at this directory, or install this directory with `plugin_manager install_bundle`.

## How it works

Each turn is timed independently. The plugin watches the tools the model calls (names + arguments) to judge whether it is doing real work:

1. First check (adaptive on by default, tiers by scene + task length): Daily (Q&A/writing/lookups) short 1 / medium 3 / long 7 min; Dev (code/bugs/refactor) short 3 / medium 10 / long 30 min. Scene is auto-detected (dev keywords or a code-project working dir) or set manually via `scene`. If genuinely progressing or waiting on a subagent → extend
2. Each following check is 60s apart: **must show new real progress (or a waiting task) within that minute** to extend again; default at most 3 extensions (~4.5 min total)
3. Suspicious (no new progress, search-only, off-task) → **only a reminder; tools are not blocked and the turn is not stopped** — the model decides to wrap up or continue
4. Fake busy: write/run tools whose arguments, after stripping numbers and paths, are identical 4 times in a row (e.g. re-reading one file, or the same command with only a changing timestamp) → judged as spinning, no more extensions
5. Repeating the same tool with identical arguments 5 times (polling tools like `job_output` / `wait_agent` exempt), or exceeding the tool-call cap → **force wrap-up** and block further tool calls (hard loop evidence only)
6. Never cancels the session

Relevance is a local keyword comparison — no extra model call, no cost.

The tool-call cap is an idle-loop signal, not a hard deadline: it applies at 60 calls only when the turn has produced **no real output at all**; a turn that is already writing files or running commands is allowed up to 480. Extension notices are throttled (first 3, then every 3rd) so long tasks are not spammed. Reminders go through the system-prompt channel — the model still reads them and they are recorded in the trajectory, but they **do not appear as chat bubbles**; each ends with "(~X min into this turn)".

## Configuration

In the plugin settings page: enabled, first check (90s), extension step (60s), max extensions (3), adaptive timeout (on), relevance adaptive, min relevance hits (1), idle tool-call cap (60), repeat threshold (5), fake-busy threshold (4). For a gentler profile: set max extensions back to 8, first check to 120, and turn off adaptive timeout.

## Test

```
npm test
```

## License

MIT
