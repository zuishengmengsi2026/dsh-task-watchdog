# Task watchdog (dsh-task-watchdog)

A hard brake for every AI turn. On timeout or detected spinning it blocks runaway tool calls, forces the model to wrap up with what it already has, and aborts the turn if it still will not stop.

## Why

A deadline written in the prompt is only a suggestion — a model can ignore it and turn a two-minute job into an hour of tool-call loops. This plugin moves the limit into the framework, where the model cannot route around it.

## Install

Requires DSH 0.3.0-rc.1 or newer. In the **Plugins** page choose **Add plugin / local directory** and point it at this directory, or install this directory with `plugin_manager install_bundle`.

## How it works

Each turn is timed on two lines. The plugin watches the tools the model calls (names + arguments) in real time to judge whether it is doing real work:

1. Expected line (default 2 min) — if the tools strongly match the task with real progress, extend the line by 3 min without nudging; otherwise nudge to wrap up (tools stay open).
2. Hard line (default 8 min) / tool-call cap / repeated-tool spinning — inject a firm wrap-up instruction and block every further tool call.
3. After a grace period, if still spinning — abort the whole turn.

Relevance is a local keyword comparison — no extra model call, no cost.

## Configuration

In the plugin settings page: enabled, expected line (120s), hard line (480s), relevance adaptive, extend (180s), min relevance (0.15), min samples (2), tool-call cap (60), repeat threshold (5), grace (45s), and hard abort.

## Test

```
npm test
```

## License

MIT
