# Task Watchdog · Community Release Notes (v1.0.14)

One line: **a soft time limit plus an idle-loop brake for every AI turn — it stops models from spinning, but never cancels your session.**

## What it solves

A deadline written in the prompt is only a suggestion — a model can ignore it and turn a two-minute job into an hour of tool-call loops. This plugin watches the tool calls at the framework level, deciding to extend or nudge based on real progress, compressing wasted time.

## Who it is for

- Anyone who often sees the model "think for ages without output" or repeatedly call the same tool in place
- Anyone who wants a soft time limit on long tasks without being force-interrupted
- Anyone watching credit spend who does not want tasks spinning meaninglessly

## Who it is not for

- If you want the task killed the moment time is up: this plugin **never cancels a session**. It only nudges and, when necessary, blocks further tool calls. You stay in control.
- If you simply find the model's own thinking slow: the plugin cannot change model speed, it only nudges it not to stall. Use a faster model for that.

## How it works (defaults)

Each turn is timed independently, watching tool names and arguments to judge real progress:

1. **First check by scene + task length** (adaptive on by default):
   - **Daily** (Q&A, writing, lookups): short 1 / medium 3 / long 7 min
   - **Dev** (writing code, fixing bugs, refactoring, running projects): short 3 / medium 10 / long 30 min
   
   Scene is auto-detected: dev keywords in the task (fix/refactor/code/deploy/debug…) or a code-project working dir (`package.json`/`.git`/`src`…) → dev, otherwise daily. You can also set `scene` manually. If genuinely progressing (writing/editing files, running commands) or waiting on a subagent → extend.
2. **Max 3 extensions** (60s each); each window needs **new** real progress to extend — no coasting on old work.
3. **No progress / search-only / off-task** → a single reminder; **tools are not blocked, the turn is not stopped** — the model may ignore it and continue.
4. **Fake busy**: write/run tools whose arguments, after stripping numbers and paths, are identical 4 times in a row (e.g. re-reading one file, or the same command with only a changing timestamp) → judged as spinning, no more extensions, "may be stuck" hint.
5. **Hard loop evidence**: same tool with identical arguments 5 times in a row (polling tools like `job_output`/`wait_agent` exempt), or tool calls over the cap (60 with no output, 480 when output exists) → force wrap-up and block further tool calls.
6. **Never cancels the session.**

Relevance is a local keyword comparison — no extra model call, no cost. Extension notices are throttled (first 3, then every 3rd) to avoid spam.

## Where reminders appear

Reminders go through the **system-prompt channel**: the model still reads them and they are recorded in the session trajectory, but they **do not appear as chat bubbles in the conversation**. Look in the trajectory to review them.

Each reminder ends with "(~X min into this turn)" so you can watch time and credits.

**Long-task checklist hint** (can be turned off): for a long task, the system prompt asks the model to list the steps with the todo tool first and update each as it finishes — progress stays visible and spinning is less likely. The hint disappears as soon as the todo tool is used. Config: `hintChecklist`.

## Configuration (plugin settings page)

| Option | Default | Meaning |
|---|---|---|
| enabled | on | Off disables all interception |
| softLimitSeconds | 90s | First check: is it doing real work |
| extendStepSeconds | 60s | Seconds added per extension |
| maxExtendTimes | 3 | Stop extending at this count |
| adaptiveTimeout | on | Adjust first check by scene + task length |
| scene | auto | auto=auto-detect / dev=dev profile / daily=daily profile |
| relevanceEnabled | on | Off extends on any output |
| minRelevance | 1 | Task-word hits needed to count as relevant |
| maxToolCalls | 60 | Cap with no output (8x when output exists) |
| repeatThreshold | 5 | Identical calls in a row to call it a loop |
| produceRepeatThreshold | 4 | Identical write/run skeletons in a row to call it spinning |
| hintChecklist | on | Suggest a todo list at the start of a long task; disappears once used |

## Risks & trade-offs

- Defaults are an intentionally aggressive compression profile: legitimate long tasks may get a "may be stuck" reminder — just ignore it, the task still finishes.
- Task length is chosen by text size: ≤20 chars = short, ≥60 chars = long, in between = medium; the actual time comes from the scene (daily 1/3/7, dev 3/10/30).
- For a gentler profile: set `maxExtendTimes` back to 8, `softLimitSeconds` to 120, and turn off `adaptiveTimeout`.
- The plugin only force-wraps on clear hard-loop evidence; everything else is a reminder only.

## Install & test

Requires DSH 0.3.0-rc.1 or newer. In the Plugins page choose Add plugin / local directory and point at this directory, or install with `plugin_manager install_bundle`. Self-test: `npm test`.

## License

MIT
