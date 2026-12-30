# Runtime screen guide

These captures follow **Trace the signal panel** in Beacon, a fictional
workspace with three tasks. They show the redesigned interface from commit
`6339f333`. For the released 1.1.0 interface, open the
[earlier view of the same task](runtime-review/web-1.1.0-light.png).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="runtime-review/web-dark.png">
  <img width="1120" alt="Selected Beacon task with the original question on the left and the staging result, rollout limitation and review actions on the right." src="runtime-review/web-light.png">
</picture>

| What to look for | Screen |
| --- | --- |
| The original question beside the staging result and its production limitation | [Web · light](runtime-review/web-light.png) · [dark](runtime-review/web-dark.png) |
| The selected result, Accept and Correct in the local phone task list | [Mobile · light](runtime-review/mobile-light.png) · [dark](runtime-review/mobile-dark.png) |
| Where to enter the code printed by `2f pair` | [Pair · light](runtime-review/pair-light.png) · [dark](runtime-review/pair-dark.png) |
| The task after pairing, with the Remote connection indicator | [Remote · light](runtime-review/remote-light.png) · [dark](runtime-review/remote-dark.png) |
| Which instructions and earlier results the next agent will receive | [Preview · light](runtime-review/preview-light.png) · [dark](runtime-review/preview-dark.png) · [busy workspace](runtime-review/preview-busy-dark.png) |
| The selected task and actions in the terminal, then the command and exit status under `r` | [TUI · light](runtime-review/tui-light.png) · [dark](runtime-review/tui-dark.png) · [full report](runtime-review/tui-report-dark.png) |

To use this version with your own tasks, run `npm ci` in this checkout. From
an initialized workspace, run `node /path/to/0x2f/src/cli.mjs ui`, using the
path to that checkout. [Follow the steps from result to preview](../continuation-preview.md#from-a-result-to-the-next-input).

## Text size

In the browser, open **Settings → Text size** and choose **Small**, **Medium**
or **Large**. Medium is the default. The setting is shared by tabs at the
same address and is remembered when you return.

![Beacon Settings open with Small selected above the selected task and its result](runtime-review/settings-small.png)

In **Preview next run**, the same control sits beside the title. You can
resize the open preview while keeping the draft, the selected agent and the
exact input. Pair also provides this control on its entry page. In the TUI,
use the font-size setting of your terminal. [Preview with Large selected and an unsaved draft](runtime-review/preview-large.png).

## Capture notes

The browser images come from the running local UI in Chromium. Desktop
captures use a 1440 × 900 viewport. Phone and pairing captures use a
390 × 844 emulated viewport. The Remote view followed a successful pairing
over loopback. The terminal images render cells and colours from a real
120 × 36 PTY session. In the example, the recorded command read the staging
build. Production rollout remains unverified.

## Archived 1.0.0 release captures

The six images under `1.0.0/` were approved by the owner on 2026-11-15.
They show real release-review tasks executed through the installed 0x2F
Codex provider with codex-cli 0.166.0 and existing authentication. Task state,
commands, events, durations and progress were not seeded or rewritten.

- Web: 1280 × 880, completed encryption/terminal checks and a running theme check.
- Mobile: responsive 390 × 844 browser view of the same workspace; not a physical iPhone test.
- TUI: real 140 × 42 PTY cells, rendered to SVG with the application palette and captured in a browser at 1120 × 630. Not a native terminal font screenshot.

The TUI's 43% compares actual elapsed time with the task's previous run.
The Web/mobile marks are reported activity, not a fabricated completion percentage.
The real review confirmed 18 targeted checks on Node 20.20.2 and 26.13.1.
Those checks do not substitute for the full release matrix or physical-device tests.

Historical images and their original capture scripts retain their original dates.
