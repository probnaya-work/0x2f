<a id="scope-and-remaining-work"></a>

# Desktop and Runtime

## Where to start

**0x2F Runtime 1.1.0** runs coding tasks. Choose a harness, inspect the
result, and review the next prompt before continuing. Use the CLI, terminal
UI or local Web UI in the same project directory. Each reads the same
task history in `.work/`. Phone control and self-hosted remote access
remain experimental.

**0x2F Desktop** is a Mac reader in development. Its starting question is
“Why did we choose this, and what happened afterwards?” It brings selected
project records together, keeps personal notes in a separate local library
and lets you prepare a handoff for review. Starting a run stays in Runtime
or your chosen tool. The npm package installs Runtime only.

## If you already use 0x2F

- Keep your project directory and `.work/` in place. Open a task with
  `2f open <id>`, browse with `2f tui` or run `2f ui` for the local browser.
- No migration or Desktop installation is required. A Desktop library
  backup cannot replace a backup of your Runtime workspace.
- The [Runtime manual](https://0x2f.space/docs.html), [installation guide](quickstart.md),
  [commands](usage.md) and [upgrade and rollback instructions](releases/1.1.0.md#install-upgrade-and-rollback)
  cover the published package. See [1.1.0 qualification](releases/1.1.0-qualification.md)
  for tested platforms and limits.

## November 2026 planning record

The following notes describe an earlier integration candidate based on
0.2.0. Use the versioned documents above for current installation and support.

The baseline for this candidate was npm **0.2.0**. No tag or package version was changed.
The integration candidate now adds attempt-owned cancellation and recovery,
isolated Git task checkouts and saved patches, bounded context receipts, richer
ACP/native check evidence, opt-in project checks, private backup/restore, explicit
pinned SSH host control and mobile authoring/next-run controls.

See the [engineering report](engineering/2026-11-02/REPORT.md),
[limitation register](engineering/2026-11-02/LIMITATIONS.md),
[contracts](engineering/2026-11-02/FOUNDATIONS.md) and
[operations](engineering/2026-11-02/OPERATIONS.md) for implementation, evidence,
access blockers and migration boundaries. These features require the integration
source and are not advertised as a new registry release.

The next release should consolidate this execution/isolation/context foundation
and the already tested host/mobile controls after review and final installed-
package/device gates. Keep READY a review boundary and independent checks opt-in.
Retain the compact lifecycle and explicit human ACCEPT/DROP/CLOSE history.

Still open: OS containment for deliberately escaped processes; universal live
harness parity and safe tool-free REFINE beyond Claude; acknowledged live
steering; task/files/history/credential migration; independent multi-device
revocation; operated HTTPS/push infrastructure and closed-client delivery;
physical cold reboot and long-run power/thermal/freshness qualification.

057's remote metadata reader and generation claims are a separate observer
candidate. Its Core/storage/Landscape remain independent of 0x2F. Actual SSH,
persistence, rendering and battery acceptance have separate gates. The parallel
FIELD material/motion work retains its own source and acceptance process.
