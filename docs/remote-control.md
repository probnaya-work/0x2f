# 0x2F Remote Control — setup & testing walkthrough

Control 0x2F from your phone. 0x2F is **LAN-first**: the phone and the execution host
must be on the same local network — no relay, no tunnels, no accounts.

```text
Phone browser ── http://<mac's LAN IP>:4242 ──► execution host runtime
                (pairing page + E2E-encrypted envelopes)
```

- **Local 0x2F owns work.** Tasks, runs, agents, repositories and credentials
  stay on the execution host.
- **The execution host's runtime owns connectivity.** During pairing it becomes its own
  local relay: a phone on the same Wi-Fi gets the pairing page and speaks the
  same E2E-encrypted protocol the hosted relay uses — one remote-control
  implementation, two transports.
- **Web owns control.** The phone runs the same web client (the Attention
  Stack) and issues commands end-to-end encrypted; the execution host verifies every
  envelope (GCM, freshness, idempotency) before executing anything.

The hosted-relay path (for future remote use, or your own deployment) still
exists unchanged: `2f pair --relay https://…` / `--client https://…`, or the
`0X2F_RELAY_URL` / `0X2F_CLIENT_ORIGIN` env vars. Deployment details live in
[`deploy/README.md`](../deploy/README.md).

---

## Prerequisites

- Node.js ≥ 20 and the `2f` command on the execution host. [Install 0x2F](../README.md#install).
- The execution host and the phone on the **same Wi-Fi / local network**
- One terminal

---

## Step 1 — Create a test workspace

```bash
mkdir -p ~/test-2f && cd ~/test-2f
2f init
```

This creates `.work/` — 0x2F's state directory (tasks, events, configs). It
is gitignored and never committed.

---

## Step 2 — Pair

```bash
2f pair
```

The host prints a link and a one-time code. For same-Wi-Fi access, it selects
its private LAN address, enables the pairing interface and rotates the host's
pairing credential. If another workspace owns port 4242, use a dedicated port
such as `2f pair --port 4301`.

Verify the agent is connected:

```bash
tail -5 .work/ui.log
# expected line: relay: online (http://192.168.1.163:4242) — waiting for the phone to pair
```

---

## Step 3 — Open the pairing URL on your phone

On the phone, open the link printed by the host. Enter or paste its code in
**Pairing code** and choose **Pair device**. Dashes are optional. The task
list opens when pairing succeeds.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/runtime-review/pair-dark.png">
  <img width="390" alt="Pair this device with an empty pairing-code field, the Pair device button, and theme and text-size controls." src="images/runtime-review/pair-light.png">
</picture>

The redesigned pairing page in an emulated phone browser, before code entry.

**Quick check on the same execution host instead:** open the printed URL in a browser and
type the code — exercises the entire loop except the second device.

On macOS the system may ask to allow incoming connections for `node` — allow it.

---

## Step 4 — Run the control loop

1. The paired browser shows the workspace's task list. A new workspace starts empty.
2. On the host, run `2f new "remote check"`. The task appears on the phone as
   **Working**, then becomes **Ready** or **Failed** when the execution ends.
3. Tap a ready task to read its result in the list. Choose **Open task** for
   the full report. The header shows **Remote · Connected**.
4. To revise the work, choose **Correct** and enter a note. **Save only** keeps
   it for later. On a paired phone, **Send back** saves the correction and
   requests a rerun directly. Local Web opens **Preview next run** at this step.
   When the new result is ready, review it and choose **Accept** to close the task.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/runtime-review/remote-dark.png">
  <img width="390" alt="Paired Beacon task marked Remote and Connected, with the staging result, reported check, and Accept and Correct actions." src="images/runtime-review/remote-light.png">
</picture>

The fictional Beacon task after an actual loopback pairing session in a
390 × 844 emulated browser. [Local view of the same workspace](images/runtime-review/mobile-light.png).

---

## Step 5 — Offline test ("the execution host goes away")

Stop the runtime:

```bash
systemctl --user stop 0x2f  # for a supervised host; stop only your workspace runtime
```

On the phone, within a couple of seconds: the **HOST OFFLINE** banner appears
over the phone's own last-known state, action buttons are disabled, and
mutating requests answer `503 execution host is offline…` (never queued — this is
deliberate: an explicit failure beats "you tapped SEND BACK now and it runs
15 minutes later").

To bring the execution host back, restart the runtime (`2f pair` or `2f ui
--no-browser`); the agent reconnects and the phone shows fresh state by
itself. No re-pairing is needed — a plain reconnect (same device credentials,
same pairing generation) never revokes the phone session.

---

## Step 6 — Revoking remote access

```bash
2f pair --off
```

This is a real revocation: the execution host asks its relay to kill every phone session
and pairing token, the agent disconnects, and the LAN surface closes within a
second (normal `2f` / `2f ui` stay loopback-only the whole time). The phone is
locked out immediately — even if the execution host reconnects with the same
credentials, the old sessions stay dead. Sessions also expire on their own
after 30 days. To control the execution host again, run `2f pair` (this rotates the
credential and the E2E key; the previous phone must claim the new code).

Re-running `2f pair` at any time rotates the device credential + token and the
E2E key, and retires the previous phone — that is how you switch phones.

---

## Step 7 — Hosted relay (future/remote, or your own deployment)

LAN is the default. Hosted pairing uses two operator-configured origins:

```bash
2f pair --relay https://relay.example.com --client https://app.example.com
```

Both are required the first time. No hosted service address is supplied.
The client origin must use HTTPS (except loopback development) and differ
from the relay origin. Flags override environment, which overrides saved
hosted configuration. For the legacy variable names use
`env 0X2F_RELAY_URL=https://relay.example.com 0X2F_CLIENT_ORIGIN=https://app.example.com 2f pair`;
shells reject `export` because the names start with a digit. Pairing semantics
(URL + one-time code, token, session, E2E key) remain identical.

---

## Automated tests

```bash
cd /path/to/0x2f
npm test        # the full suite, including relay/agent + pairing-security + lan-mode tests
npm run check   # syntax-check every source and test file
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `No .work project found` | command run outside a workspace | `cd` into the project → `2f init` |
| `No private LAN address found` | the execution host has no private IPv4 (no Wi-Fi / no LAN) | connect to Wi-Fi and re-run `2f pair`, or use `--relay` for remote pairing |
| `The relay has not confirmed …` | the runtime is not up, or a foreign runtime owns the port | check `.work/ui.log`; pair with `--port <n>` if another workspace's runtime is on 4242 |
| Phone can't open the URL / "not found" | the phone is not on the same Wi-Fi, or the URL was truncated | re-run `2f pair`; verify the phone is on the same network as the execution host |
| `Agent watches the wrong .work/relay.json` | a runtime on port 4242 belongs to another workspace | pair with `--port 4301` |
| `Relay URL must use https://…` | a public plain-HTTP relay address was given | use `https://`, or `http://127.0.0.1` for loopback / a private-LAN address for LAN dev |
| `503 execution host is offline` on actions | the execution host is unreachable — by design | restart the runtime and wait for reconnection |
| Phone locked out after `2f pair --off` / re-pair | revocation or credential rotation — by design | run `2f pair` again and claim the new code on the phone |

---

## Security boundary (short version)

Pairing grants a phone a **session** (30-day TTL) that can observe the
REDACTED task/event projection and issue the same commands the local UI can —
but only while the execution host's agent is connected (offline commands fail
immediately, never queued) and only after the execution host verifies each command's
AES-GCM tag, freshness and idempotency. Every command, ack, event and
snapshot is end-to-end encrypted with a key derived from the pairing code, so
a passive observer on the Wi-Fi sees only ciphertext. Pairing tokens are
one-time and expire (10 min); the deviceSecret and the E2E key are rotated on
every `2f pair`; `2f pair --off` and re-pairing revoke all phone sessions.

**LAN mode is explicit and bounded.** The LAN surface exists only while a LAN
pairing is active (`2f pair` writes the config; `2f pair --off` closes it
within a second), only on private-LAN addresses (RFC 1918: 10/8, 172.16/12,
192.168/16), and serves only the static client + the relay protocol — the
normal local API stays loopback-only, so `2f ui` is never reachable from
other LAN devices. Plain `http://` on the LAN is the documented same-Wi-Fi
tradeoff: an active attacker on the network could intercept the pairing page
(the pairing code is typed into it), so LAN pairing is for trusted networks.
The hosted relay remains HTTPS-only.

### Candidate 0.3.1-rc.1 command recovery

Remote mutations save an owner-only, atomic uncertainty receipt before their
action and save the final acknowledgement before replying. A repeated request
waits behind the first command and returns its recorded answer. After a process
crash between those writes, the same request is refused with 409: inspect the
authoritative task on the host before starting another action. Failure to write
the admission receipt prevents execution. A failed final acknowledgement write
retains uncertainty, since its action may have happened. An unreadable receipt file disables remote mutations while
read-only inspection remains available. Fresh receipts are not evicted to make
room: 1,000 retained mutations in 24 hours temporarily refuse new ones with 503.
This is process-crash recovery, not a guarantee against disk loss or power failure.

The local runtime cookie is named per listening port, so separate workspaces
can remain open in the same browser. Tokens still rotate on runtime restart;
reload the shell to obtain the current token.

Pairing authorizes the phone to read the projected task content and control
that workspace. The projection removes raw tool inputs and internal metadata;
it is not a general secret scrubber for text a task or model includes. Local
task evidence and backups are private plaintext files. The browser stores its
remote session, encryption key and last-known projected content in localStorage;
protect that browser profile and revoke access with `2f pair --off` when done.

For a persistent Linux host, explicit service PATH, logging and supervisor-aware pairing, see [host setup](host-setup.md). A LAN is a trusted-network boundary; use operator-managed TLS infrastructure for other networks. The0.3.0 controls and API0.8 are described in [release operations](releases/0.3.0-operations.md).
