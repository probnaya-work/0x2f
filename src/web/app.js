// 0x2F Web — the browser client.
//
// This file renders and invokes. It owns NO lifecycle, NO provider logic and
// NO task store: every piece of state on screen comes from the local HTTP API
// (`/api/tasks`, `/api/tasks/:id`, `/api/events/history`) and every change is
// an action call (`/allow`, `/reject`, `/close`, `POST /api/tasks`). Live
// updates arrive as normalized Work events over SSE — the same events the CLI
// writes, so a `2f allow` in a terminal moves this ledger too.
//
// Presentation decisions live in ledger.mjs, which is shared with the Node
// tests; this file is the DOM layer and the transport.

import {
  COLORS,
  projectLedger,
  traceAtWidth,
  projectRuns,
  eventsForRun,
  toSteps,
  fmtDuration,
  two,
  parseInline,
  parseRich
} from "/app/ledger.mjs";
import { createSoundPolicy } from "/app/sound-policy.mjs";
import { createSlashPlayer } from "/app/sound.mjs";
import { loadRemoteState, createRemoteClient } from "/app/remote.mjs";
import { deliveredReading, resultEvidence, resultReading } from "/app/result-evidence.mjs";
import { remotePermissionScope } from "/core/permission-scope.mjs";

const EVENT_TYPES = [
  "task.created",
  "task.updated",
  "task.closed",
  "run.cancel_requested",
  "run.cancelled",
  "task.answered",
  "run.started",
  "progress",
  "tool.started",
  "tool.updated",
  "tool.completed",
  "file.changed",
  "needs_user",
  "permission.resolved",
  "run.completed",
  "run.failed"
];

// Events that change what a task IS (not just what it is doing) — those
// require re-reading state from the API rather than patching locally. The
// client never derives status from an event; Work Core owns that.
const STATE_EVENTS = new Set([
  "task.created",
  "task.updated",
  "task.closed",
  "run.cancel_requested",
  "run.cancelled",
  "needs_user",
  "permission.resolved",
  "run.completed",
  "run.failed"
]);

const MAX_EVENTS_PER_TASK = 2000;

// --- attention settings -----------------------------------------------------
// Two settings, that is all: SOUND on/off, and browser notifications for
// NEEDS YOU. Notifications are opt-in by default and browser permission is
// requested only by a click on the NOTIFY control — never on page load.
const SOUND_KEY = "0x2f.sound";
const NOTIFY_KEY = "0x2f.notify";

function storedFlag(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function persistFlag(key, value) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* storage unavailable — the setting still applies for this session */
  }
}

// §02: the workspace identity, read synchronously at module load — BEFORE
// the first render() call at the bottom of this file — from the <meta
// name="0x2f-bootstrap"> tag the server embeds directly in the HTML
// (src/server.mjs). A <meta> tag, not window.__X__ set by an inline
// <script>: this app's own CSP is `script-src 'self'` with no
// 'unsafe-inline', so an inline bootstrap script would be silently blocked
// by the app's own security boundary and never run — plain markup needs no
// exception. Waiting for the first /api/status poll instead would flicker
// the identity in exactly the moment it matters (two tabs against different
// repositories are otherwise visually identical). Absent in REMOTE mode (the
// client is served by a static origin, not this server) — populated there
// from the Mac's snapshot once it arrives (see applySnapshot below).
function readBootstrap() {
  try {
    const content = document.querySelector('meta[name="0x2f-bootstrap"]')?.content;
    return content ? JSON.parse(content) : null;
  } catch {
    return null; // malformed/absent — the checkStatus() fallback fills in later
  }
}
const bootstrap = readBootstrap();

const state = {
  tasks: [],
  loaded: false,
  loadError: null,
  eventsByTask: new Map(),
  seen: new Map(),
  openId: null,
  search: "",
  showComposer: false,
  selectedId: null,
  inspectId: null,
  // Run history selection: up to two runs of one task, inspected side by
  // side. [{ taskId, run }] — one selected shows that run's facts, two show
  // the comparison. This is inspection, never evaluation.
  runSelection: [],
  runDetails: new Map(), // `${taskId}:${run}` -> { ...runRecord, result }
  runDetailErrors: new Map(),
  routing: null,
  providersLoaded: false,
  providers: [], // [{ id, displayName }] — for display names on run rows
  connected: false,
  width: window.innerWidth,
  base: "",
  // { label, path } | null. `label` is what renders; `path` is a local
  // `title` attribute only — never sent anywhere (see relay/project.mjs).
  workspace: bootstrap?.workspace ?? null,
  // "Which machine" — os.hostname() locally, the paired Mac's agent name
  // remotely. Used identically by the chrome mark and by the provider
  // failure band (§01: "<provider> is not authenticated on <node>").
  node: bootstrap?.node ?? null,
  // Remote mode (the client is served by the 0x2F Relay): `macOnline` tracks
  // whether the Mac itself is reachable — distinct from `connected`, which
  // only says the SSE stream to whatever server served this page is alive.
  remote: false,
  macOnline: true,
  flash: null,
  appearanceOpen: null,
  soundOn: storedFlag(SOUND_KEY, true),
  notifyOn: storedFlag(NOTIFY_KEY, false),
  pulse: null, // { type: "ready"|"needs_you", at } — the slash's visual trace
  // Half-typed decision answers per task, kept across re-renders (any event
  // re-renders the ledger; a re-render must never drop a half-typed answer).
  answers: new Map()
};

// §02: the tab strip and the ⌘~ switcher are where the wrong-repo mistake is
// actually made, before the ledger itself is even looked at.
function setWorkspaceTitle() {
  document.title = state.workspace?.label ? state.workspace.label + " · 0x2F" : "0x2F";
}
setWorkspaceTitle();

// --- tiny DOM helper -------------------------------------------------------

function el(tag, attrs = {}, children = []) {
  if (Array.isArray(attrs)) throw new TypeError("el(): pass attributes before children");
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "style" && typeof value === "object") {
      for (const [prop, v] of Object.entries(value)) {
        if (v !== null && v !== undefined) node.style.setProperty(camelToKebab(prop), window.workTheme.cssValue(v));
      }
    } else if (key === "text") {
      node.textContent = String(value);
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) {
      node.setAttribute(key, "");
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function camelToKebab(value) {
  return value.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
}

// --- rich prose (DOM side of the shared Markdown subset) -------------------
//
// ledger.mjs parses provider prose into a pure token/block AST; these two
// builders turn that AST into DOM. Every leaf is created with textContent
// (the `el` helper), so the subset can never carry arbitrary HTML — a token
// is text, code or bold, nothing else.

function inlineEls(tokens) {
  return tokens.map(token => {
    if (token.code !== undefined) {
      return el("code", { class: "rich-code", text: token.code });
    }
    if (token.bold !== undefined) {
      return el("strong", { class: "rich-bold" }, inlineEls(token.bold));
    }
    return el("span", { text: token.text });
  });
}

function richBlock(block) {
  if (block.type === "heading") {
    return el("div", { class: "rich-h" + block.level }, inlineEls(block.inline));
  }
  if (block.type === "list") {
    return el(
      "div",
      { class: "rich-list" },
      block.items.map((item, index) =>
        el("div", { class: "rich-li" }, [
          el("span", {
            class: "rich-li-mark",
            text: block.ordered ? index + 1 + "." : "–"
          }),
          el("span", { class: "rich-li-body" }, inlineEls(item))
        ])
      )
    );
  }
  if (block.type === "code") {
    return el("pre", { class: "rich-pre" }, [el("code", { text: block.text })]);
  }
  return el("div", { class: "rich-p" }, inlineEls(block.inline));
}

function richBody(text) {
  return el("div", { class: "rich" }, parseRich(text).map(richBlock));
}

// --- transport -------------------------------------------------------------

// Remote mode: this page is served by the client origin (not the relay) and
// talks to the relay as an opaque broker over E2E-encrypted envelopes. When
// a previous pairing is stored, every API call is a signed command the Mac
// verifies; the relay cannot read or forge anything.
//
// `createRemoteClient` is async (key import), so there is a window after
// boot where the pairing exists but `remoteClient` is not yet assigned.
// `remoteReady` lets the boot path (loadAll/connect/api) WAIT for it instead
// of falling back to the local API — on a LAN/remote origin that fallback
// would hit the relay and 404.
const remoteState = loadRemoteState();
let remoteClient = null;
let remoteReady = null;
if (remoteState) {
  state.remote = true;
  state.macOnline = false;
  remoteReady = createRemoteClient(remoteState)
    .then(client => {
      remoteClient = client;
    })
    .catch(() => {
      // Key material unusable — drop the pairing and fall back to local mode.
      try {
        localStorage.removeItem("0x2f.remote");
      } catch {
        /* storage unavailable */
      }
    });
}

async function api(path, options) {
  if (remoteClient) return remoteApi(path, options);
  if (remoteState) {
    // A pairing is stored but the client is still coming up (or was dropped
    // as unusable). Never fall back to the local API from a remote origin.
    await remoteReady;
    if (remoteClient) return remoteApi(path, options);
  }
  const opts = { ...options };
  // Every mutating request carries a unique idempotency key. The relay
  // forwards it as the command requestId and the Mac never executes the same
  // key twice — so a double tap, a network retry, or a reconnect can never
  // run ACCEPT / ANSWER / SEND BACK twice.
  if ((opts.method ?? "GET") === "POST") {
    opts.headers = { ...(opts.headers ?? {}), "x-0x2f-request-id": requestId() };
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    let message = "HTTP " + res.status;
    try {
      message = (await res.json()).error || message;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(message);
  }
  return res.status === 204 ? null : res.json();
}

// The remote transport wraps every call in an E2E-encrypted command round
// trip. After ANY state-changing command settles — success OR failure — the
// phone reconciles with the Mac's authoritative task state. This is the fix
// for a remote action that mutates on the Mac but is never reflected back:
// the phone no longer depends solely on the separate SSE event stream to
// show READY -> DONE, and a failed/hung command leaves a refreshed, honest
// view (never a permanently disabled control). The remote client's bounded
// command timeout guarantees this finally always runs.
async function remoteApi(path, options) {
  const method = options?.method ?? "GET";
  try {
    return await remoteClient.api(path, options);
  } finally {
    if (method === "POST") {
      reloadTasks().catch(() => {});
    }
  }
}

function requestId() {
  try {
    return crypto.randomUUID();
  } catch {
    return "rid-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }
}

// Remote mode: the phone polls the relay for the Mac's presence. While the
// Mac is offline, mutating controls are unavailable — explicit failure beats
// "taps SEND BACK now, it executes 15 minutes later".
async function checkStatus() {
  if (remoteReady) await remoteReady;
  let info = null;
  try {
    if (remoteClient) {
      info = await remoteClient.status();
      if (info) info.mode = "relay";
    } else {
      const res = await fetch("/api/status");
      if (res.status === 401) {
        // No usable session on this origin. On the loopback runtime the
        // shell re-issues the auth cookie on reload; from a LAN/remote
        // origin there is no local API — send the visitor to the pairing
        // page instead of looping on "/".
        const hostname = location.hostname;
        const loopback =
          hostname === "127.0.0.1" ||
          hostname === "localhost" ||
          hostname === "[::1]" ||
          hostname === "::1";
        location.href = loopback ? "/" : "/pair";
        return;
      }
      if (res.ok) info = await res.json();
    }
  } catch (error) {
    if (remoteClient && error.status === 401) {
      // The session was revoked or expired — drop it and ask for a re-pair.
      remoteClient.clear();
      location.href = "/pair";
      return;
    }
    info = null; // server unreachable — treat as offline if we were remote
  }
  const remote = remoteClient ? true : info?.mode === "relay";
  const macOnline = remote ? info?.mac === "online" : true;
  // Defensive fallback only: LOCAL mode already has the workspace/node from
  // the bootstrap payload before first paint (see `bootstrap` above) — this
  // just fills them in if that ever came back empty, so the mark degrades
  // instead of staying blank forever.
  if (!remote) {
    if (!state.workspace && info?.workspace) state.workspace = info.workspace;
    if (!state.node && info?.node) state.node = info.node;
    setWorkspaceTitle();
  }
  // Remembers the moment the Mac went unreachable, purely for the mobile
  // Attention Stack's "LAST KNOWN ..." labelling — it freezes elapsed clocks
  // against this timestamp instead of the live one (see renderMobile).
  if (remote && state.macOnline && !macOnline) mobile.offlineSince = Date.now();
  if (macOnline) mobile.offlineSince = null;
  if (remote !== state.remote || macOnline !== state.macOnline) {
    state.remote = remote;
    state.macOnline = macOnline;
    render();
  } else {
    state.remote = remote;
    state.macOnline = macOnline;
  }
}

function remoteBlocked() {
  if (state.remote && (!state.macOnline || !state.connected || !navigator.onLine)) {
    flash("HOST OFFLINE — actions are unavailable until the execution host reconnects.");
    return true;
  }
  return false;
}

function post(path, body, options = {}) {
  return api(path, {
    ...options,
    method: "POST",
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})
  });
}

// --- the slash: sound, visual, notification ---------------------------------
//
// Events are many, interruptions are few. The sound policy watches the live
// event stream, dedupes each real transition, and emits at most ONE intent
// per batching window (needs_you outranks ready). This handler turns that
// intent into the same event expressed through three media: the slash sound,
// a brief pulse of the "/" mark, and — for NEEDS YOU, tab hidden, opted in —
// one restrained browser notification.

const slash = createSlashPlayer();
const policy = createSoundPolicy({ onIntent: handleIntent });

// A sound exists to reach the human who is NOT looking. While this page is
// the surface they are actually on, the "/" pulse already says it — sounding
// as well is an interruption for something the eye has in front of it. A
// page that is merely visible (a second window, a monitor off to the side)
// still sounds: `hasFocus()` is the honest test for "you are here", not
// `hidden`, which is only true once the tab is fully out of sight.
function pageHasAttention() {
  if (document.hidden) return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function handleIntent(intent) {
  const watching = pageHasAttention();
  if (intent.type === "needs_you" || intent.type === "failed") {
    if (state.soundOn && !watching) slash.needsYou();
    pulse("needs_you");
    if (state.notifyOn && document.hidden) notifyNeedsYou(intent);
  } else {
    if (state.soundOn && !watching) slash.ready();
    pulse("ready");
  }
}

// The "/" in the chrome is the sonic gesture's visual trace: one quick fade
// for READY, a split fade for NEEDS YOU. Rendered state, so a re-render (a
// late progress event, the clock) never restarts the pulse mid-flight.
const PULSE_MS = { ready: 300, needs_you: 500 };

function pulse(type) {
  state.pulse = { type, at: Date.now() };
  render();
}

// One notification identity, one tag — a burst of halted tasks collapses
// into a single entry. The task is the object; the reason is normalized Work
// vocabulary; provider names never appear.
function notifyNeedsYou(intent) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const task = state.tasks.find(t => t.id === intent.taskId);
  const reason = intent.type === "failed" ? "Run failed — review the saved error and partial work" :
    task?.blockedOn?.type === "permission"
      ? "Permission required"
      : task?.blockedOn?.type === "decision"
        ? "Decision needed"
        : "Needs you";
  try {
    const notification = new Notification(intent.type === "failed" ? "0x2F / run failed" : "0x2F / needs you", {
      body: task ? `${task.title} — ${reason}` : reason,
      tag: "0x2f-needs-you"
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    /* notification could not be shown — the ledger row still says it */
  }
}

function toggleSound() {
  state.soundOn = !state.soundOn;
  persistFlag(SOUND_KEY, state.soundOn);
  slash.unlock(); // a click is a user gesture — prime audio while we are here
  render();
}

// The only control that may ask for browser notification permission: a click
// on NOTIFY. After denial the control stays disabled — no re-prompting.
async function toggleNotify() {
  if (!("Notification" in window) || Notification.permission === "denied") return;
  let permission = Notification.permission;
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      return; // request rejected by the browser — stay off
    }
  }
  if (permission === "granted") {
    state.notifyOn = !state.notifyOn;
    persistFlag(NOTIFY_KEY, state.notifyOn);
    render();
  }
}

function renderNotifyControl() {
  if (!("Notification" in window)) {
    return el("button", {
      class: "setting disabled",
      disabled: true,
      text: "NOTIFY —",
      title: "browser notifications are not supported here"
    });
  }
  if (Notification.permission === "denied") {
    return el("button", {
      class: "setting disabled",
      disabled: true,
      text: "NOTIFY BLOCKED",
      title: "notifications are blocked in this browser"
    });
  }
  return el("button", {
    class: "setting",
    onClick: toggleNotify,
    text: state.notifyOn ? "NOTIFY ON" : "NOTIFY",
    title: state.notifyOn
      ? "browser notifications for NEEDS YOU: on"
      : "notify me when 0x2F needs you (requests browser permission)"
  });
}

function recordEvent(event) {
  const id = event.taskId;
  if (id === undefined || id === null) return false;
  const key = JSON.stringify(event);
  let seen = state.seen.get(id);
  if (!seen) {
    seen = new Set();
    state.seen.set(id, seen);
  }
  if (seen.has(key)) return false;
  seen.add(key);
  const list = state.eventsByTask.get(id) ?? [];
  list.push(event);
  if (list.length > MAX_EVENTS_PER_TASK) list.splice(0, list.length - MAX_EVENTS_PER_TASK);
  state.eventsByTask.set(id, list);
  return true;
}

// Apply a remote snapshot (from the Mac, or from the phone's own last-known
// cache when the Mac is offline). The remote projection is already redacted
// and paths are relative — base stays empty so the ledger renders them as-is.
function applySnapshot(snap) {
  state.tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
  state.loaded = true;
  state.loadError = null;
  policy.seed(state.tasks);
  state.base = "";
  state.eventsByTask = new Map();
  state.seen = new Map();
  for (const [id, events] of Object.entries(snap.eventsByTask ?? {})) {
    for (const event of events) recordEvent({ ...event, taskId: Number(id) });
  }
  if (Array.isArray(snap.providers)) state.providers = snap.providers;
  // §02: REMOTE mode has no server-injected bootstrap (the client is served
  // by a static origin, not the Mac) — the workspace/node identity arrives
  // here instead, on first connect and every reconnect.
  if (snap.workspace) state.workspace = snap.workspace;
  if (snap.node) state.node = snap.node;
  setWorkspaceTitle();
  // Halted tasks open themselves; make sure the one on screen has its result.
  const halted = state.tasks.find(t => t.status === "needs_you");
  if (halted && state.selectedId === null) state.selectedId = halted.id;
  render();
  if (state.openId !== null) ensureDetail(state.openId);
}

function persistRemoteCache() {
  if (!remoteClient) return;
  remoteClient.persistCache({
    workspace: state.workspace,
    node: state.node,
    tasks: state.tasks,
    eventsByTask: Object.fromEntries(state.eventsByTask),
    providers: state.providers
  });
}

async function loadAll() {
  if (remoteState) {
    // The phone's data path is remote — wait for the client instead of
    // bootstrapping against the local API (which does not exist on a
    // LAN/remote origin).
    await remoteReady;
    if (!remoteClient) {
      const hostname = location.hostname;
      const loopback =
        hostname === "127.0.0.1" ||
        hostname === "localhost" ||
        hostname === "[::1]" ||
        hostname === "::1";
      if (!loopback) {
        location.href = "/pair"; // pairing was dropped — re-pair
        return;
      }
    }
  }
  if (remoteClient) {
    try {
      const snap = await remoteClient.snapshot();
      if (typeof snap.serverTime === "number") {
        remoteClient.setClockOffset(snap.serverTime - Date.now());
      }
      applySnapshot(snap);
      persistRemoteCache();
      return;
    } catch (error) {
      if (error.status === 503 || error instanceof TypeError || !navigator.onLine) {
        // Mac offline: render the phone's own last-known state instead of the
        // relay's (the relay holds no content anymore).
        const cache = remoteClient.loadCache();
        if (cache) applySnapshot(cache);
        else throw error;
        return;
      }
      throw error;
    }
  }
  const [tasks, history] = await Promise.all([
    api("/api/tasks"),
    api("/api/events/history")
  ]);
  state.tasks = tasks;
  state.loaded = true;
  state.loadError = null;
  policy.seed(tasks); // baseline: what is already on screen never sounds
  state.base = history.base ?? "";
  state.eventsByTask = new Map();
  state.seen = new Map();
  for (const [id, events] of Object.entries(history.events ?? {})) {
    for (const event of events) recordEvent({ ...event, taskId: Number(id) });
  }
  // Halted tasks open themselves; make sure the one on screen has its result.
  const halted = state.tasks.find(t => t.status === "needs_you");
  if (halted && state.selectedId === null) state.selectedId = halted.id;
  render();
  if (state.openId !== null) ensureDetail(state.openId);
}

async function reloadTasks() {
  if (!state.loaded) return loadAll();
  state.tasks = remoteClient ? await remoteClient.api("/api/tasks") : await api("/api/tasks");
  reconcileContinuationDrafts(state.tasks);
  policy.seed(state.tasks);
  render();
  // State changed — re-read any selected runs so their details (outcome,
  // result) track the task instead of going stale.
  for (const sel of state.runSelection) {
    ensureRunDetail(sel.taskId, sel.run, true);
  }
  // The mobile Task Detail screen keeps its own open-task id (state.openId
  // is desktop's inline-expand); refresh its cached detail the same way.
  const readingIds = new Set([state.openId, mobile.screen === "detail" ? mobile.detailId : mobile.glanceId]);
  for (const id of readingIds) if (id !== null) ensureDetail(id);
  persistRemoteCache();
}

// --- actions ---------------------------------------------------------------

function flash(message) {
  state.flash = message;
  render();
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => {
    state.flash = null;
    render();
  }, 4000);
}

// A lost refresh must not turn a successful mutation into an automatic retry.
async function refreshAfterAction() {
  try {
    await reloadTasks();
  } catch (error) {
    flash("Action recorded. Could not refresh tasks: " + error.message);
  }
}

async function act(fn) {
  try {
    await fn();
  } catch (error) {
    flash(error.message);
    return false;
  }
  await refreshAfterAction();
  return true;
}

const allow = (id, decisionId) => {
  if (remoteBlocked()) return;
  act(() => post("/api/tasks/" + id + "/allow", { decisionId: decisionId ?? null }));
};
const reject = (id, decisionId) => {
  if (remoteBlocked()) return;
  act(() => post("/api/tasks/" + id + "/reject", { decisionId: decisionId ?? null }));
};
const accept = (id, disposition = "accept") => {
  if (remoteBlocked()) return Promise.resolve(false);
  // Settles on success OR failure (act() flashes the error) so callers can
  // re-render — a settled action must never leave a disabled control behind.
  return act(async () => {
    await post("/api/tasks/" + id + "/close", { disposition });
    if (state.openId === id) state.openId = null;
  });
};

const cancelRun = (id, executionId) => {
  if (remoteBlocked()) return Promise.resolve(false);
  return act(() => post("/api/tasks/" + id + "/cancel", { executionId })).then(ok => {
    if (ok) flash("Cancellation requested. Wait for the worker receipt. Partial work stays; external actions are not rolled back.");
    return ok;
  });
};
function cancelButton(id) {
  const task = state.tasks.find(t => t.id === id);
  const pending = task?.cancelRequested;
  const executionId = task?.execution?.id ?? task?.executionId ?? null;
  const button = actionButton(pending ? "CANCELLING…" : "CANCEL RUN", "", "act-outline", e => {
    e.stopPropagation();
    e.currentTarget.disabled = true;
    cancelRun(id, executionId).finally(() => render());
  }, "cancel-run-" + id);
  button.disabled = Boolean(pending);
  return button;
}

// SEND BACK reruns the task through the shared rerun action: the next run's
// input is rebuilt from current Task state (answers, notes, prior results),
// so it is the "continue with my correction" gesture of the control loop.
const nextProviders = new Map();
let continuationDialog = null;
const pendingContinuationStarts = new Map();

// A failed response can follow a successful server-side start. Clear only
// the exact consumed draft, after authoritative task state proves it was
// saved; preserve anything the user has edited since pressing Start.
function reconcileContinuationDrafts(tasks) {
  for (const [id, reviewed] of pendingContinuationStarts) {
    const task = tasks.find(item => item.id === id);
    if (!task?.runs?.some(run => run.run >= reviewed.run)) continue;
    const input = reviewed.options.input;
    if (input && task.context?.notes?.some(note => note.at === input.at && note.kind === input.kind && note.text === input.text)) {
      const drafts = input.kind === "answer" ? state.answers : noteInputs;
      if (drafts.get(id)?.trim() === input.text) drafts.delete(id);
    }
    pendingContinuationStarts.delete(id);
  }
}
const sendBack = (id, input) => {
  if (remoteBlocked()) return Promise.resolve(false);
  const options = nextProviders.has(id) ? { provider: nextProviders.get(id) } : {};
  if (state.remote) return act(() => post("/api/tasks/" + id + "/rerun", options));
  const draft = (noteInputs.get(id) ?? "").trim();
  if (input) options.input = input;
  else if (draft) options.input = { kind: "correction", text: draft };
  return previewContinuation(id, options);
};

// Keep this native dialog outside the live ledger: SSE paints must not reset
// the reader's scroll, focus or in-flight preview. Nothing is saved by preview.
function previewContinuation(id, options) {
  if (continuationDialog) return Promise.resolve(false);
  const previousFocus = document.activeElement;
  const dialog = el("dialog", { class: "continuation-dialog", "aria-labelledby": "continuation-title" });
  continuationDialog = dialog;
  let preview = null;
  let reviewedRun = null;
  let busy = false;
  let started = false;
  const title = el("h2", { id: "continuation-title", text: "Preview next run" });
  const explanation = el("p", { class: "preview-explanation", text: "The next run has not started. Review the input before sending it." });
  const provider = el("select", { "aria-label": "Agent for next run", class: "composer-provider" }, [
    el("option", { value: "auto", text: "Auto · project routing" }),
    ...state.providers.map(item => el("option", { value: item.id, text: item.displayName ?? item.id, disabled: !item.available }))
  ]);
  provider.value = options.provider ?? state.tasks.find(task => task.id === id)?.execution?.provider ?? "auto";
  const providerLabel = el("label", {}, [el("span", { text: "Next agent " }), provider]);
  const status = el("p", { class: "preview-meta", role: "status", "aria-live": "polite", text: "Loading next run input…" });
  const error = el("p", { class: "continuation-error", role: "alert" });
  const content = el("div", { class: "continuation-content" });
  const cancel = el("button", { class: "act act-quiet", text: "BACK TO TASK", type: "button", autofocus: "" });
  const refresh = el("button", { class: "act act-outline", text: "REFRESH PREVIEW", type: "button" });
  const start = el("button", { class: "act act-primary", text: "START NEXT RUN", type: "button", disabled: true });
  const stage = el("div", { class: "preview-stage eyebrow", text: "Task / " + id + " · Preview only" });
  const heading = el("div", { class: "preview-heading" }, [title, renderTextSizeControl("preview")]);
  dialog.append(stage, heading, explanation, providerLabel, status, error, content,
    el("div", { class: "continuation-actions" }, [cancel, refresh, start]));
  const loading = value => {
    busy = value;
    dialog.setAttribute("aria-busy", String(value));
    refresh.disabled = value;
    provider.disabled = value;
    cancel.disabled = value && started;
    start.disabled = value || !preview;
  };
  async function load() {
    loading(true);
    preview = null;
    error.textContent = "";
    status.textContent = "Loading next run input…";
    content.replaceChildren();
    try {
      const next = await post("/api/tasks/" + id + "/preview", options, { signal: AbortSignal.timeout(30000) });
      if (!dialog.isConnected) return;
      if (reviewedRun !== null && next.run !== reviewedRun) {
        throw new Error("The task has advanced to another run. Return to the task before continuing.");
      }
      reviewedRun = next.run;
      preview = next;
      stage.textContent = "Task / " + id + " · Preview only";
      explanation.textContent = "The next run has not started. Review the input before sending it.";
      status.textContent = "#" + id + " · Run " + next.run + " · " + next.provider +
        " · " + next.context.characters.toLocaleString() + " / " + next.context.maxChars.toLocaleString() + " characters";
      const delivery = { full: "included in full", excerpt: "excerpt; middle omitted", "reference-only": "reference only; result text omitted" };
      const inputs = el("section", {}, [el("h3", { text: "Your instructions · included in full" })]);
      if (!next.userInputs.length) inputs.append(el("p", { text: "No additional instructions. The original request is included in full." }));
      for (const note of next.userInputs) inputs.append(el("div", {}, [
        el("strong", { text: (note.kind ?? "Instruction") + (next.options?.input && note === next.userInputs.at(-1) ? " · unsaved draft" : " · saved") }), el("pre", { text: note.text })
      ]));
      const results = el("section", {}, [el("h3", { text: "Previous results" })]);
      if (!next.context.artifacts.length) results.append(el("p", { text: "No previous results." }));
      const latest = state.details?.get(id);
      for (const artifact of next.context.artifacts) {
        const description = "Run " + artifact.run + " · " + (artifact.outcome ?? "unknown") + " · " + delivery[artifact.delivery];
        const chars = artifact.delivery === "excerpt" && Number.isFinite(artifact.includedCharacters)
          ? " · " + artifact.includedCharacters.toLocaleString() + " characters included" : "";
        const item = el("div", {}, [el("p", { class: "delivery-label", text: description + chars })]);
        // Quote only a report that belongs to this run and that is present in
        // the reviewed input. The exact-input reader covers every other case.
        const saved = latest?.runs?.at(-1)?.run === artifact.run ? latest.result?.trim() : "";
        const excerpt = saved && artifact.delivery === "full" ? deliveredReading(saved, next.prompt) : "";
        if (excerpt) item.append(el("p", { class: "delivered-reading", text: excerpt }));
        results.append(item);
      }
      const exact = el("details", {}, [el("summary", { text: "Exact next run input" }), el("pre", { class: "continuation-prompt", text: next.prompt })]);
      const task = state.tasks.find(item => item.id === id);
      const original = task?.brief || task?.title;
      const included = original && next.prompt.includes(original);
      const request = el("section", {}, [el("h3", { text: included ? "Original request · full" : "Task" }),
        el("p", { class: "preview-request", text: included ? original : next.title })]);
      content.append(request, inputs, results, exact, el("p", { class: "continuation-scope", text: "Starts a fresh session with this recorded context. Hidden agent state and full transcripts are not transferred. Character counts are not model tokens." }));
    } catch (cause) {
      if (!dialog.isConnected) return;
      status.textContent = "Preview unavailable. This request did not start a run.";
      error.textContent = cause.message;
    } finally { if (dialog.isConnected) loading(false); }
  }
  refresh.addEventListener("click", load);
  provider.addEventListener("change", () => {
    options.provider = provider.value;
    nextProviders.set(id, provider.value);
    load();
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy && started) event.preventDefault(); });
  start.addEventListener("click", async () => {
    if (!preview || busy) return;
    const reviewed = preview;
    started = true;
    loading(true);
    error.textContent = "";
    stage.textContent = "Task / " + id + " · Start requested";
    explanation.textContent = "Awaiting confirmation from the execution host.";
    status.textContent = "Starting reviewed continuation…";
    try {
      await post("/api/tasks/" + id + "/rerun", { ...reviewed.options, previewId: reviewed.previewId }, { signal: AbortSignal.timeout(30000) });
      if (reviewed.options.input?.kind === "correction") noteInputs.delete(id);
      if (reviewed.options.input?.kind === "answer") state.answers.delete(id);
      dialog.close("started");
      reloadTasks().catch(() => {});
    } catch (cause) {
      // Never retry a launch automatically, even if its response was lost.
      pendingContinuationStarts.set(id, reviewed);
      preview = null;
      started = false;
      explanation.textContent = "The execution host has the latest run state.";
      status.textContent = "Start was not confirmed. Return to the task to check its latest run before trying again.";
      error.textContent = cause.message;
      reloadTasks().catch(() => {});
    } finally { if (dialog.isConnected) loading(false); }
  });
  const result = new Promise(resolve => dialog.addEventListener("close", () => {
    continuationDialog = null;
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    resolve(dialog.returnValue === "started");
  }, { once: true }));
  document.body.append(dialog);
  dialog.showModal();
  load();
  return result;
}

// CLOSE tells 0x2F this Work is no longer active — the same closeWork action
// the ACCEPT button uses. It never touches the provider: no resume, no new
// execution attempt, no permission interpretation. It is the escape hatch
// for work that cannot continue (a non-resumable provider, a wrong NEEDS
// YOU, a finished run the user no longer wants).
const close = async id => {
  const closed = await accept(id, "close");
  if (closed) flash("Task closed. Closing does not cancel the provider; an active run may keep running or wait for permission.");
  return closed;
};

// ANSWER responds to a needs_you/decision block. A decision is answered,
// never allowed/rejected; the answer is persisted with the task.
async function answerDecision(id) {
  if (remoteBlocked()) return false;
  const answer = (state.answers.get(id) ?? "").trim();
  if (!answer) return false;
  try {
    await api("/api/tasks/" + id + "/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer })
    });
  } catch (error) {
    flash(error.message);
    return false;
  }
  state.answers.delete(id);
  await refreshAfterAction();
  return true;
}

function toggleOpen(id) {
  state.openId = state.openId === id ? null : id;
  state.selectedId = id;
  render();
  if (state.openId !== null) ensureDetail(state.openId);
}

function toggleInspect(id) {
  state.inspectId = state.inspectId === id ? null : id;
  render();
}

// --- run history -----------------------------------------------------------

// Select/deselect one run of a task. Selection is per-task and holds at most
// two runs; a third click drops the oldest so the comparison stays legible.
function selectRun(taskId, run) {
  const index = state.runSelection.findIndex(
    s => s.taskId === taskId && s.run === run
  );
  if (index >= 0) {
    state.runSelection.splice(index, 1);
  } else {
    state.runSelection = state.runSelection.filter(s => s.taskId === taskId);
    state.runSelection.push({ taskId, run });
    if (state.runSelection.length > 2) state.runSelection.shift();
    ensureRunDetail(taskId, run);
  }
  render();
}

// A run's result lives per-run on disk; fetch it lazily when the run is
// selected, exactly like the task's own result is fetched for an open row.
// `force` re-reads a cached detail — used when state events may have changed
// it (a selected working run completing).
async function ensureRunDetail(taskId, run, force = false) {
  const key = taskId + ":" + run;
  if (!force && state.runDetails.has(key)) return;
  if (state.runDetailErrors.delete(key)) render();
  try {
    const detail = await api("/api/tasks/" + taskId + "/runs/" + run);
    state.runDetails.set(key, detail);
    render();
  } catch (error) {
    state.runDetailErrors.set(key, error.message || "Check the connection and try again.");
    render();
  }
}

function localTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })
    : "—";
}

function runFacts(run) {
  const facts = [
    ["node", run.node ?? "—"],
    ["model", run.model ?? "—"],
    ["started", localTime(run.startedAt)],
    ["completed", localTime(run.completedAt)],
    ["session", run.externalSessionId ?? "—"],
    ["attempts", String(run.attempts)]
  ];
  return facts.map(([k, v]) =>
    el("div", { class: "run-fact" }, [
      el("span", { class: "run-fact-k", text: k }),
      el("span", { class: "run-fact-v", text: v })
    ])
  );
}

function renderRunHead(run, accent) {
  return el("div", { class: "run-head" }, [
    el("span", { class: "run-head-num", style: { color: accent }, text: "RUN " + run.num }),
    el("span", { class: "run-head-provider", text: run.provider }),
    el("span", { class: "run-head-duration", text: run.duration ?? "—" }),
    el("span", { class: "run-head-state", style: { color: run.stateColor }, text: run.state })
  ]);
}

// The run's execution events. Structured steps when the provider recorded
// them (Claude Code); otherwise the run's real event types, quietly — a
// DeepSeek Harness run shows "started · completed", never invented steps.
function renderRunSteps(run, steps, runEvents) {
  if (steps.length) {
    return el("div", { class: "run-steps" }, [
      el("div", { class: "run-sub-k", text: "STEPS" }),
      ...steps.map(step =>
        el("div", { class: "run-step" }, [
          el("span", { class: "run-step-verb", text: step.verb }),
          el("span", { class: "run-step-arg", text: step.arg }),
          el("span", { class: "run-step-t", text: fmtDuration(step.t) })
        ])
      )
    ]);
  }
  const kinds = runEvents.map(e => e.type);
  if (!kinds.length) return null;
  const note =
    "no structured steps — " +
    kinds.map(k => k.replace("run.", "").replace("_", " ")).join(" · ");
  return el("div", { class: "run-steps" }, [
    el("div", { class: "run-sub-k", text: "EVENTS" }),
    el("div", { class: "run-step-quiet", style: { color: COLORS.muted }, text: note })
  ]);
}

// One run's factual detail: head, facts, events, changed files, result.
function renderRunPanel(taskId, run, events, accent) {
  const runEvents = eventsForRun(events, run.run);
  const detail = state.runDetails.get(taskId + ":" + run.run) ?? null;
  const steps = toSteps(
    {
      createdAt: run.startedAt ?? null,
      execution: { externalSessionId: run.externalSessionId ?? null }
    },
    runEvents,
    { base: state.base }
  );
  const files = steps.files;
  const result = (detail?.result && detail.result.trim()) || run.error || "";

  return el("div", { class: "run-panel", style: { borderLeftColor: accent } }, [
    renderRunHead(run, accent),
    el("div", { class: "run-facts" }, runFacts(run)),
    renderRunSteps(run, steps.steps, runEvents),
    files.length
      ? el("div", { class: "run-files" }, [
          el("div", { class: "run-sub-k", text: "FILES" }),
          ...files.map(f => el("div", { class: "run-file", text: f }))
        ])
      : null,
    !detail ? renderDetailPending(taskId, run.run) : result
      ? el("div", { class: "run-result" }, [
          el("div", { class: "run-sub-k", text: "RESULT" }),
          el("div", { class: "run-result-body", "data-reader-scroll": "run-result-" + taskId + "-" + run.run, "data-focus-key": "run-result-" + taskId + "-" + run.run, tabindex: "0", role: "region", "aria-label": "Run result" }, [richBody(result)])
        ])
      : el("div", { class: "band-pending", style: { color: COLORS.muted }, text: "no written result" })
  ]);
}

function renderRunRow(taskId, run, accent, selected) {
  return el(
    "button",
    {
      class: "run-row" + (selected ? " selected" : ""),
      onClick: () => selectRun(taskId, run.run),
      "data-focus-key": "run-" + taskId + "-" + run.run
    },
    [
      el("span", { class: "run-num", style: selected ? { color: accent } : {}, text: run.num }),
      el("span", { class: "run-provider", text: run.provider }),
      el("span", { class: "run-duration", text: run.duration ?? "—" }),
      el("span", { class: "run-state", style: { color: run.stateColor }, text: run.state })
    ]
  );
}

// The RUNS instrument inside task detail. Compact by design; selecting a run
// (or two) opens its factual detail below the strip.
function renderRunsSection(detail, row, accent) {
  const providerNames = {};
  for (const p of state.providers) providerNames[p.id] = p.displayName;
  const runs = projectRuns(detail.runs, { providers: providerNames });
  if (runs.length < 2) return null;
  const taskId = row.id;
  const events = state.eventsByTask.get(taskId) ?? [];
  const selected = state.runSelection.filter(s => s.taskId === taskId);

  const strip = el("div", { class: "runs" }, [
    el("div", { class: "runs-k", text: "RUNS" }),
    ...runs.map(run =>
      renderRunRow(taskId, run, accent, selected.some(s => s.run === run.run))
    )
  ]);

  let panel = null;
  if (selected.length === 2) {
    panel = el(
      "div",
      { class: "compare" },
      selected.map(sel => {
        const run = runs.find(r => r.run === sel.run);
        return run ? renderRunPanel(taskId, run, events, accent) : null;
      })
    );
  } else if (selected.length === 1) {
    const run = runs.find(r => r.run === selected[0].run);
    if (run) panel = renderRunPanel(taskId, run, events, accent);
  }

  return el("div", { class: "runs-section" }, [strip, panel].filter(Boolean));
}

// --- ledger rendering ------------------------------------------------------

// A provider that emits more than it declared is not hidden (facts still
// render — see ledger.mjs `sections()`), it is flagged: a console warning,
// once per task+dimension-set, never a UI element. This is the one place
// `row.capabilityDrift` is read.
const warnedDrift = new Set();
function warnCapabilityDrift(row) {
  if (!row.capabilityDrift?.length) return;
  const key = row.id + ":" + row.capabilityDrift.join(",");
  if (warnedDrift.has(key)) return;
  warnedDrift.add(key);
  console.warn(
    `0x2F: task ${row.num} (${row.providerId ?? "?"}) reported ${row.capabilityDrift.join(", ")} ` +
      "without declaring the capability — the ledger shows it anyway."
  );
}

// One mark per real event: `cell.cls` is the mark's class (change/command/
// tool/human), never a phase. The halt tear and the live head are POSITIONS
// (see ledger.mjs trace()), not units — they get their own shapes instead of
// a fill. `cell.ambient` is the coarse provider's single elapsed-time bar: it
// is deliberately never shaped like a reported mark.
function trackCell(cell, accent) {
  const parts = [];
  if (cell.isHead) {
    parts.push(
      el("div", {
        class: "track-head",
        style: { width: cell.w, height: cell.h, background: accent }
      })
    );
    return el("div", { class: "track-cell", style: { width: cell.w, left: cell.x + "px" } }, parts);
  }
  if (cell.isHalt) {
    parts.push(
      el(
        "div",
        {
          class: "track-halt",
          style: { background: accent }
        },
        [el("span", { style: { color: accent }, text: "!" })]
      )
    );
    return el("div", { class: "track-cell", style: { width: cell.w, left: cell.x + "px" } }, parts);
  }
  parts.push(
    el("div", {
      class: "fill" + (cell.ambient ? " ambient" : ""),
      style: { height: cell.h, background: cell.c }
    })
  );
  return el("div", { class: "track-cell", style: { width: cell.w, left: cell.x + "px" }, title: cell.arg || null }, parts);
}

const tracePainters = new Map();
const traceObserver = new ResizeObserver(entries => {
  for (const entry of entries) tracePainters.get(entry.target)?.(entry.contentRect.width);
});

function sizeTrace(node, row, kind, paint) {
  const source = row.traceSource;
  const live = source.coarse && source.live && kind !== "provenance";
  if (live) node.dataset.liveTrace = "";
  tracePainters.set(node, width => {
    const current = live && state.connected && !(state.remote && !state.macOnline)
      ? { ...source, elapsedSeconds: Math.max(0, (Date.now() - row.clockOrigin) / 1000) }
      : source;
    paint(traceAtWidth(current, width, kind));
  });
  return node;
}

function connectTraces() {
  for (const [node, paint] of tracePainters) {
    if (!node.isConnected) continue;
    paint(node.clientWidth);
    traceObserver.observe(node);
  }
}

function traceLabel(t) {
  const count = t.cells.filter(c => !c.isHead && !c.isHalt).length;
  return "Activity trace" + (t.truncated ? ": latest " + count + " of " + t.total + " signals" : "");
}

function renderTrack(row, accent, provenance = false) {
  const t = provenance ? row.provenance : row.trace;
  if (!t) return null; // answer-primary rows (ready/failed/done) carry no trace
  if (t.total === 0 && (row.halted || provenance)) return null;
  const wrap = el("div", { class: "track-wrap" + (provenance ? " provenance" : ""), role: "img" });
  const paint = t => {
    wrap.setAttribute("aria-label", traceLabel(t));
    wrap.classList.toggle("trace-truncated", t.truncated);

    const wash = el("div", {
      class: "track-wash",
      style: {
        width: t.doneW,
        background: "linear-gradient(180deg, transparent 40%, color-mix(in srgb, var(--accent) 12%, transparent) 100%)"
      }
    });

    const track = el("div", { class: "track" + (provenance ? " provenance" : ""), style: { width: t.totalW } }, t.cells.map(cell => trackCell(cell, accent)));

    // CHANGES is the one bracket the projection can ever draw (VERIFY/INSPECT
    // are intentionally unreachable — see ledger.mjs brackets()).
    const brackets = el(
      "div",
      { class: "track-brackets" },
      t.brackets.map(b =>
        el(
          "div",
          { class: "track-bracket", style: { left: b.x, width: b.w } },
          b.label ? [el("span", { class: "track-bracket-label", text: b.label })] : []
        )
      )
    );

    const traceNote = t.truncated
      ? "Latest " + t.cells.filter(c => !c.isHead && !c.isHalt).length + " of " + t.total + " signals"
      : t.total === 0 ? (row.coarse ? "No structured activity reported" : "No activity signals reported yet") : "";
    const note = traceNote ? el("div", { class: "trace-tail-note", text: traceNote }) : null;
    wrap.replaceChildren(...[provenance ? null : wash, track, el("div", { class: "track-axis" }), brackets, note].filter(Boolean));
  };
  paint(t);
  return sizeTrace(wrap, row, provenance ? "provenance" : "main", paint);
}

// A small, unlabelled version of the trace for the collapsed row — never
// phase-grouped, just marks (or the coarse ambient bar).
function traceMark(cell, frozen = false) {
  const marker = cell.isHead || cell.isHalt;
  return el("span", {
    class: "trace-mark" + (!frozen && cell.isHead ? " trace-live" : "") + (cell.isHalt ? " trace-stop" : ""),
    title: cell.arg || (cell.isHead ? "Live" : cell.isHalt ? "Waiting for you" : null),
    "data-trace-marker": cell.isHead ? "live" : cell.isHalt ? "halt" : null,
    style: {
      left: cell.x + "px", width: cell.w,
      height: marker ? (frozen ? "6px" : cell.isHalt ? "13px" : cell.h) : cell.h,
      background: frozen ? "var(--frozen-fill, #b3bcc4)" : marker ? COLORS.accent : cell.c
    }
  });
}

function renderMini(row) {
  return renderMiniLane(row, "compact-mini");
}

function renderMiniLane(row, className, frozen = false) {
  const lane = el("div", { class: className, role: "img" });
  const paint = t => {
    const label = traceLabel(t);
    lane.setAttribute("aria-label", label);
    lane.title = label;
    lane.classList.toggle("trace-truncated", t.truncated);
    lane.replaceChildren(...mobileTraceEls(t.cells, frozen));
  };
  paint({cells:row.mini, truncated:row.miniTruncated, total:row.miniTotal});
  return sizeTrace(lane, row, "mini", paint);
}

// READY/FAILED close with a small provenance trace instead of the live one:
// what actually happened, at a glance, after the run is over. FAILED labels
// it "BEFORE THE STOP" rather than "PROVENANCE" — the same shape, an honest
// different name for what it is showing.
function renderProvenance(row, accent) {
  const p = row.provenance;
  if (!p || p.total === 0) return null;
  return el("div", { class: "provenance-wrap" }, [
    el("div", { class: "provenance-k", text: p.heading }),
    renderTrack(row, accent, true)
  ]);
}

function actionButton(label, key, cls, onClick, focusKey) {
  return el(
    "button",
    { class: "act " + cls, onClick, "data-focus-key": focusKey },
    [label + " ", el("span", { class: "key", text: key })]
  );
}

// CLOSE: tell 0x2F this Work is no longer active (the existing closeWork
// action — never a provider call, never a new execution attempt).
function closeButton(id) {
  const button = actionButton("CLOSE", "X", "act-quiet", e => {
    e.stopPropagation();
    close(id);
  }, "close-" + id);
  button.title = "Move to DONE without cancelling the provider. An active run may keep running or wait for permission.";
  button.setAttribute("aria-label", "Close task without cancelling the provider");
  return button;
}

// §03: the decision question is prose, not a label — a blocking question is
// the one thing on screen allowed to be as long as it is. The first sentence
// renders plain as a heading (the same split the agent's own writing
// already has: a concrete question, then the tradeoff that makes it
// non-obvious); everything after it renders through the shared rich-text
// subset (paragraphs, lists, inline code, fenced code survive). No clamp, no
// max-height, no break-all — the card grows with the question. Shared by the
// desktop card and the mobile detail screen so the two never drift.
// The task's brief — the user's own words, under the derived heading. The
// heading is a label 0x2F computed; this is what the human actually wrote,
// and it is what the agent received. Rendered through the same rich-text
// subset as every other piece of prose in the ledger.
//
// `briefBody` is empty whenever the derived title already says everything
// the brief says (ledger.mjs asks the derivation itself, not a string
// comparison), so a one-line task renders exactly as it did before briefs
// existed — no extra furniture, nothing repeated.
function renderBrief(row) {
  if (!row.briefBody) return null;
  return el("div", { class: "brief" }, [
    el("div", { class: "brief-body" }, [richBody(row.briefBody)]),
    // Only ever set on a remote surface whose transport had to cut the
    // brief; a cut must read as a cut, never as the end of the sentence.
    row.briefTruncated
      ? el("div", { class: "brief-truncated", text: "TRUNCATED FOR THIS DEVICE — open this task locally on the execution host to read it in full" })
      : null
  ].filter(Boolean));
}

function renderDecisionQuestion(row) {
  if (!row.permQuestionHeading) return null;
  return el("div", { class: "decision-question" }, [
    el("div", { class: "decision-question-heading", text: row.permQuestionHeading }),
    row.permQuestionBody
      ? el("div", { class: "decision-question-body" }, [richBody(row.permQuestionBody)])
      : null
  ].filter(Boolean));
}

// A needs_you/decision block: the agent cannot continue without the human's
// judgment. The question is shown and the human ANSWERS — there is no
// ALLOW/REJECT here, those verbs belong to permissions. Answering and
// continuing is ONE gesture (ANSWER & CONTINUE), the same model the mobile
// surface uses; no provider can resume a decision in place, so "continue"
// honestly means the next run, and the card says so.
function renderDecisionCard(row, accent) {
  const provider = state.providers.find(p => p.id === row.providerId);
  const resumable = provider?.capabilities?.supportsResume === true;
  const value = state.answers.get(row.id) ?? "";

  const input = el("textarea", {
    class: "decision-answer",
    "data-focus-key": "decision-draft-" + row.id,
    rows: 3,
    placeholder: "your answer to the decision…"
  });
  input.value = value;

  // The primary gesture is ANSWER & CONTINUE: recording an answer and then
  // continuing the task is one intention, and splitting it into two buttons
  // pressed in the right order is what stranded decisions in NEEDS YOU.
  // SAVE ONLY keeps the "record my decision without spending a run" path.
  const submit = el("button", {
    class: "act act-primary",
    "data-focus-key": "answer-" + row.id,
    text: "ANSWER & CONTINUE"
  });
  submit.disabled = value.trim().length === 0;
  submit.addEventListener("click", e => {
    e.stopPropagation();
    submit.disabled = true;
    answerAndContinue(row.id).finally(() => render());
  });

  const saveOnly = el("button", {
    class: "act act-quiet",
    "data-focus-key": "answer-save-" + row.id,
    text: "SAVE ONLY"
  });
  saveOnly.disabled = value.trim().length === 0;
  saveOnly.addEventListener("click", e => {
    e.stopPropagation();
    saveOnly.disabled = true;
    answerDecision(row.id).finally(() => render());
  });

  input.addEventListener("input", () => {
    state.answers.set(row.id, input.value);
    const empty = input.value.trim().length === 0;
    submit.disabled = empty;
    saveOnly.disabled = empty;
  });

  const acts = [submit, saveOnly];
  if (row.permDetail) {
    acts.push(
      actionButton("INSPECT", "I", "act-outline", e => {
        e.stopPropagation();
        toggleInspect(row.id);
      }, "inspect-" + row.id)
    );
  }
  // SEND BACK stays available as the "rerun without answering" gesture — the
  // escape hatch when the question itself is wrong and no answer applies.
  acts.push(
    actionButton("SEND BACK", "S", "act-outline", e => {
      e.stopPropagation();
      e.currentTarget.disabled = true;
      sendBack(row.id).finally(() => render());
    }, "sendback-" + row.id)
  );
  acts.push(closeButton(row.id));

  return el(
    "div",
    { class: "halt-card decision", style: { border: "1px solid " + accent } },
    [
      el("div", { class: "halt-kind", style: { color: accent }, text: "DECISION REQUIRED" }),
      el("div", { class: "halt-verb", text: "the agent cannot continue without your answer" }),
      renderDecisionQuestion(row),
      !resumable
        ? el("div", {
            class: "decision-limitation",
            text:
              (provider?.displayName ?? "This provider") +
              " cannot resume sessions in place — continuing starts a new run of this Task with your answer in context. SAVE ONLY records the answer and leaves the task in NEEDS YOU."
          })
        : null,
      state.inspectId === row.id && row.permDetail
        ? el("div", { class: "halt-detail", text: row.permDetail })
        : null,
      el("div", { class: "decision-answer-wrap" }, [input]),
      el("div", { class: "acts" }, acts)
    ]
  );
}

function renderHalt(row, accent) {
  if (row.permType === "decision") {
    return renderDecisionCard(row, accent);
  }

  const acts = [];
  // Interactive ACP permissions may expose choices that cannot safely map to
  // ALLOW/REJECT; only offer an action when the mapping is unambiguous.
  if (row.permAllowable) {
    acts.push(
      actionButton("ALLOW", "A", "act-primary", e => {
        e.stopPropagation();
        allow(row.id, row.permDecisionId);
      }, "allow-" + row.id)
    );
  }
  if (row.permDetail) {
    acts.push(
      actionButton("INSPECT", "I", "act-outline", e => {
        e.stopPropagation();
        toggleInspect(row.id);
      }, "inspect-" + row.id)
    );
  }
  if (row.permRejectable) {
    acts.push(
      actionButton("REJECT", "R", "act-quiet", e => {
        e.stopPropagation();
        reject(row.id, row.permDecisionId);
      }, "reject-" + row.id)
    );
  }
  // CLOSE is always available: removing a Work from active attention is not
  // an answer to the agent, it is a statement about the Work.
  acts.push(closeButton(row.id));

  const options =
    row.permOptions.length
      ? el(
          "div",
          { class: "halt-why", style: { color: COLORS.muted } },
          ["choices: " + row.permOptions.map(o => o.name).join(" · ")]
        )
      : null;

  return el(
    "div",
    { class: "halt-card", style: { border: "1px solid " + accent } },
    [
      el("div", { class: "halt-kind", style: { color: accent }, text: row.permTitle }),
      row.permLive
        ? el("div", { class: "halt-verb", text: "agent requested permission" })
        : row.permPath
          ? el("div", { class: "halt-verb", text: "permission target" })
          : null,
      row.permPath ? el("div", { class: "halt-path", text: row.permPath }) : null,
      row.permWhy ? el("div", { class: "halt-why", text: row.permWhy }) : null,
      row.permScopeNotice ? el("div", { class: "halt-why", text: "INCOMPLETE SCOPE — " + row.permScopeNotice }) : null,
      options,
      state.inspectId === row.id && row.permDetail
        ? el("div", { class: "halt-detail", text: row.permDetail })
        : null,
      el("div", { class: "acts" }, acts)
    ]
  );
}

// A section is declared ∩ observed (see ledger.mjs `sections()`): app.js
// never decides whether ACTIVITY/FILES/COMMANDS exist, it only renders the
// object it is handed, or nothing when that object is null. No section here
// ever renders empty, and no section renders a status string in place of
// data — an absent dimension is silence, not a placeholder.
function sectionRow(label, meta, content) {
  return el("div", { class: "band" }, [
    el("div", { class: "band-left" }, [
      el("div", { class: "band-label", text: label }),
      meta ? el("div", { class: "band-meta", text: meta }) : null
    ].filter(Boolean)),
    el("div", { class: "band-right" }, content)
  ]);
}

function renderActivitySection(row) {
  const a = row.activitySection;
  if (!a) return null;
  const items = a.recent.map(step =>
    el("div", { class: "band-item" }, [
      el("span", {
        class: "band-verb",
        // The verb is the label; its argument is the value. They were tied
        // at one rung. YOU entries keep the accent — that is your own act.
        style: { color: step.human ? COLORS.accent : COLORS.muted },
        text: step.verb
      }),
      el("span", {
        class: "band-arg" + (step.human ? " human" : ""),
        style: { color: step.human ? COLORS.accent : COLORS.ink },
        text: step.arg
      }),
      el("span", { class: "band-t", text: fmtDuration(step.t) })
    ])
  );
  return sectionRow("ACTIVITY", a.earlier ? a.earlier + " earlier events" : null, items);
}

function renderFilesSection(row) {
  const f = row.filesSection;
  if (!f) return null;
  const items = f.paths.map(path => el("div", { class: "band-item" }, [el("span", { class: "band-arg", text: path })]));
  return sectionRow("FILES", f.paths.length + (f.paths.length === 1 ? " file" : " files"), items);
}

function renderCommandsSection(row) {
  const c = row.commandsSection;
  if (!c) return null;
  const items = c.commands.map(cmd => el("div", { class: "band-item" }, [el("code", { class: "command-code", text: cmd })]));
  return sectionRow("COMMANDS", c.commands.length + (c.commands.length === 1 ? " command" : " commands"), items);
}

// The DOM layer never asks "is this status allowed to show ACTIVITY" — that
// gate already happened in ledger.mjs (SECTION_KEYS_BY_STATUS). Each of
// these three is independently null-or-not.
function renderSections(row) {
  const parts = [renderActivitySection(row), renderFilesSection(row), renderCommandsSection(row)].filter(Boolean);
  return parts.length ? el("div", { class: "bands" }, parts) : null;
}

// §01: a provider-not-authenticated stop is not a task breakage. The band
// spends its space on the four things the user needs — which provider,
// where to fix it (outside 0x2F), what survives, how to continue — instead
// of the vendor's error string standing in as the whole story. The vendor
// text is kept, demoted to "<PROVIDER> SAID", never discarded. RETRY (not
// SEND BACK) because the intent hasn't changed: 0x2F re-runs the same task
// rather than sending anything back to the agent.
function renderFailureBand(row) {
  const copy = row.failureCopy;
  const said = (row.failureProviderName || "the provider").toUpperCase() + " SAID";
  return el("div", { class: "result" }, [
    el("div", {}, [el("div", { class: "result-k", style: { color: COLORS.fail }, text: "AUTHENTICATION" })]),
    el(
      "div",
      { class: "band-right" },
      [
        el(
          "div",
          { class: "failure-band" },
          [
            el("div", { class: "failure-sentence", text: copy.sentence }),
            copy.hintLabel
              ? el("div", { class: "failure-hint-wrap" }, [
                  el("div", { class: "failure-hint-label", text: copy.hintLabel }),
                  el("code", { class: "failure-hint", text: copy.hint })
                ])
              : null,
            el("div", { class: "failure-instruction", text: copy.instruction }),
            el("div", { class: "failure-said" }, [
              el("div", { class: "failure-said-label", text: said }),
              el("div", { class: "failure-said-body" }, [richBody(row.error)])
            ])
          ].filter(Boolean)
        ),
        el("div", { class: "acts" }, [
          actionButton("RETRY", "S", "act-primary", e => {
            e.stopPropagation();
            e.currentTarget.disabled = true;
            sendBack(row.id).finally(() => render());
          }, "retry-" + row.id),
          closeButton(row.id)
        ])
      ]
    )
  ]);
}

function renderCheckEvidence(row, detail) {
  const events = eventsForRun(state.eventsByTask.get(row.id) ?? [], detail?.runs?.at(-1)?.run ?? 1);
  const facts = resultEvidence(detail?.result, events);
  return el("div", { class: "check-evidence", style: { marginBottom: "16px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, [
    detail?.runs?.at(-1)?.context ? el("div", { class: "m-dmeta", text: (() => {
      const c = detail.runs.at(-1).context;
      return `Context v${c.version} · project ${c.projectVersion?.slice(0, 12)} · ${c.characters}/${c.maxChars} characters · ${c.shortenedRuns ?? c.artifacts?.filter(a => a.delivery !== "full").length ?? 0} prior results shortened; full hashed artifacts stay on the host.`;
    })() }) : null,
    el("div", { class: "run-sub-k", text: "PROVIDER-REPORTED CHECKS" }),
    richBody(facts.verification),
    el("div", { class: "m-dmeta evidence-meta", text: facts.receipt }),
    ...(detail?.runs?.at(-1)?.checks ?? []).map(r => el("details", {}, [
      el("summary", { text: `PROJECT CHECK ${r.id} · ${r.status} · exit ${r.exitCode ?? "unknown"}` }),
      el("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }, text: `${r.argv?.join(" ") ?? ""}\n${r.stdout ?? "Output retained on the host."}\n${r.stderr ?? ""}\nstdout SHA256 ${r.stdoutSha256 ?? "unknown"}` })
    ])),
    ...facts.receipts.map(r => el("details", {}, [el("summary", { text: `${r.command ?? "Tool output"} · exit ${r.exitCode ?? "unknown"}` }),
      el("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" }, text: r.output ?? "Output not retained on this surface." })])),
    el("div", { class: "m-dmeta evidence-meta", text: facts.commands.length ? `${facts.commands.length} observed command invocation(s) — success is not inferred; inspect COMMANDS.` : "Command invocation evidence: not recorded." })
  ]);
}

function renderDetailPending(id, run = null) {
  const error = run === null ? state.detailErrors?.get(id) : state.runDetailErrors?.get(id + ":" + run);
  return el("div", { class: "detail-status", role: "status" }, [
    el("p", { text: error ? "Could not load this result." : "Loading result…" }),
    error ? el("p", { class: "detail-status-note", text: error }) : null,
    error ? el("button", {
      type: "button", class: "act act-quiet", text: "Retry loading",
      "data-focus-key": "retry-detail-" + id + (run === null ? "" : "-" + run),
      disabled: state.remote && !state.macOnline ? true : undefined,
      onClick: () => run === null ? ensureDetail(id) : ensureRunDetail(id, run, true)
    }) : null
  ].filter(Boolean));
}

function renderWorkspaceStatus() {
  return el("div", { class: "workspace-status", role: "status" }, [
    el("p", { class: "workspace-status-title", text: state.loadError ? "Could not load tasks" : "Loading tasks…" }),
    state.loadError ? el("p", { text: state.loadError }) : null,
    state.loadError ? el("button", {
      type: "button", class: "act act-quiet", text: "Retry connection",
      "data-focus-key": "retry-workspace", onClick: async () => {
        state.loadError = null; render();
        try { await loadAll(); }
        catch (error) { state.loadError = error.message; render(); }
      }
    }) : null
  ].filter(Boolean));
}

function disclosure(key, label, children) {
  return el("details", { class: "task-disclosure", open: expandedSections.has(key),
    onToggle: event => {
      if (!event.currentTarget.isConnected) return;
      if (event.currentTarget.open) expandedSections.add(key);
      else expandedSections.delete(key);
    }
  }, [el("summary", { text: label, "data-focus-key": key }), ...children]);
}

function readingContent(row, detail) {
  if (!detail) return renderDetailPending(row.id);
  if (!detail.result?.trim()) return el("p", { class: "reading-empty", text: row.error || "No written result." });
  const reading = resultReading(detail.result);
  return el("div", { class: "reading", "data-text-reader": "reading-" + row.id }, [
    el("div", { class: "eyebrow reading-label", text: reading.label + (detail.runs?.length ? " / Run " + two(detail.runs.at(-1).run) : "") }),
    el("div", { class: "reading-lead" }, [richBody(reading.lead)]),
    reading.limits ? el("div", { class: "reading-limit" }, [el("span", { class: "eyebrow", text: "Limitations" }), richBody(reading.limits)]) : null,
    reading.checks ? el("div", { class: "reading-check" }, [el("span", { class: "eyebrow", text: "Agent verification" }), richBody(reading.checks)]) : null
  ]);
}

function fullReport(row, detail) {
  if (!detail?.result?.trim()) return null;
  return disclosure("full-report-" + row.id, "Full report & check receipts", [
    el("div", { class: "result-body", "data-text-reader": "report-" + row.id, "data-reader-scroll": "result-" + row.id, "data-focus-key": "result-" + row.id,
      tabindex: "0", role: "region", "aria-label": "Written result" }, [richBody(detail.result), renderCheckEvidence(row, detail)])
  ]);
}

function renderResult(row, detail) {
  if (row.failed && row.failureKind === "auth") return renderFailureBand(row);
  const body = readingContent(row, detail);

  // SEND BACK: rerun through the shared action — the next run is rebuilt from
  // current Task state, so a correction recorded with NOTE reaches the agent.
  // The button disables itself while the request is in flight so a double tap
  // cannot start two runs; the request id dedupe covers network retries.
  const sendBackBtn = row.ready || row.failed
    ? actionButton("SEND BACK", "S", "act-outline", e => {
        e.stopPropagation();
        e.currentTarget.disabled = true;
        sendBack(row.id).finally(() => render());
      }, "sendback-" + row.id)
    : null;

  const acts = row.ready
    ? el("div", { class: "acts" }, [
        actionButton("ACCEPT", "A", "act-primary", e => {
          e.stopPropagation();
          accept(row.id);
        }, "accept-" + row.id),
        sendBackBtn,
        closeButton(row.id)
      ])
    : row.failed
      ? el("div", { class: "acts" }, [sendBackBtn, closeButton(row.id)])
      : null;

  return el("div", { class: "result" }, [body, acts]);
}

// The one capability-driven sentence the ledger ever shows (§09): either it
// is null, or it is exactly one of the two constant strings ledger.mjs
// produces. No dynamic composition happens here.
function renderCapabilityNote(row) {
  if (!row.note) return null;
  return el("div", { class: "capability-note", text: row.note });
}

// --- note: a free-form constraint/correction recorded on the task -----------
// Uses the shared noteWork action: Task context only, no execution started.
// The task's next run (SEND BACK) rebuilds its input from Task state, so the
// note reaches the agent automatically. Kept across re-renders exactly like
// half-typed decision answers.

const noteInputs = new Map(); // taskId -> half-typed note

function renderNoteLine(row) {
  const input = el("input", {
    class: "note-input", "aria-label": "Note for the next run",
    "data-focus-key": "note-draft-" + row.id,
    placeholder: "correction / constraint for the next run…",
    autocomplete: "off",
    spellcheck: "false"
  });
  const saved = noteInputs.get(row.id) ?? "";
  input.value = saved;

  const btn = el("button", { class: "act act-quiet", text: "NOTE" });
  btn.disabled = saved.trim().length === 0;

  async function submit() {
    if (remoteBlocked()) return;
    const note = (noteInputs.get(row.id) ?? "").trim();
    if (!note) return;
    btn.disabled = true;
    try {
      await api("/api/tasks/" + row.id + "/note", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note })
      });
      if (noteInputs.get(row.id)?.trim() === note) noteInputs.delete(row.id);
      flash("Note saved for the next run. The current run does not receive it.");
    } catch (error) {
      flash(error.message);
      return;
    }
    await refreshAfterAction();
  }

  btn.addEventListener("click", e => {
    e.stopPropagation();
    submit();
  });
  input.addEventListener("input", () => {
    noteInputs.set(row.id, input.value);
    btn.disabled = input.value.trim().length === 0;
  });
  input.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });

  return el("div", { class: "note-line" }, [
    el("span", { class: "note-k", text: "NOTE" }),
    input,
    btn
  ]);
}

const expandedSections = new Set();

function renderRow(row, active) {
  return el("button", {
    type: "button", class: "journal-row", "data-state": row.status,
    "aria-expanded": String(active), "aria-pressed": String(row.selected || active),
    "data-focus-key": "task-row-" + row.id, onClick: () => toggleOpen(row.id)
  }, [
    el("span", { class: "journal-id", text: row.num }),
    el("span", { class: "journal-title" }, inlineEls(parseInline(row.title))),
    el("span", { class: "journal-progress" }, [el("span", { class: "journal-execution", text: row.sub }),
      row.running && row.miniTotal ? renderMini(row) : null]),
    el("span", { class: "journal-state", text: row.stateLabel })
  ]);
}

function renderCase(row, accent) {
  const detail = state.details.get(row.id);
  const raw = state.tasks.find(task => task.id === row.id);
  const terminal = row.ready || row.failed || row.done;
  warnCapabilityDrift(row);
  const request = el("div", { class: "case-request" }, [
    el("div", { class: "eyebrow", text: "Original request / " + two(row.id) }),
    el("div", { class: "case-brief", "data-text-reader": "brief-" + row.id, "data-reader-scroll": "brief-" + row.id, tabindex: "0",
      "data-focus-key": "brief-" + row.id }, [richBody(row.brief)]),
    row.briefTruncated ? el("div", { class: "brief-truncated", text: "Excerpt on this device. Read the full request on the host." }) : null,
    el("div", { class: "case-agent" }, [row.node, row.clockOrigin != null ? elapsedClock(row, "", " · ") : null])
  ]);
  const canCancel = row.running || raw?.runs?.at(-1)?.blockedOn?.live || (row.done && raw?.runs?.at(-1)?.outcome === "working");
  const main = el("div", { class: "case-outcome" }, [
    terminal ? renderResult(row, detail) : row.halted ? renderHalt(row, accent) : el("div", {}, [
      el("div", { class: "eyebrow", text: row.stateLabel }), el("p", { class: "running-phase", text: row.arg || row.sub }), renderTrack(row, accent)
    ]),
    canCancel ? cancelButton(row.id) : null,
    detail?.checkout?.mode === "isolated" ? el("div", { class: "checkout-notice" }, inlineEls(parseInline(detail.appliedTree ? "Saved isolated result applied to the original workspace." : "Result lives in an isolated checkout. Review the saved patch; use `2f apply` on its host to transfer changes."))) : null
  ]);
  const activity = [
    row.halted ? renderTrack(row, accent) : null,
    row.routed ? el("p", { class: "routed-why", text: "Routed to " + row.routed.provider + " · " + row.routed.reason }) : null,
    renderCapabilityNote(row), renderSections(row), renderProvenance(row, accent),
    detail?.runs ? renderRunsSection(detail, row, accent) : null
  ].filter(Boolean);
  return el("section", { class: "case", "aria-label": "Task " + row.id + ": " + row.title }, [
    el("div", { class: "case-columns" }, [request, main]), renderNoteLine(row),
    terminal ? fullReport(row, detail) : null,
    activity.length ? disclosure("run-details-" + row.id, "Activity & run history", activity) : null
  ]);
}

// --- chrome ----------------------------------------------------------------

function journalCounts(ledger) {
  return el("div", { class: "journal-counts", "aria-label": "Task counts" }, [
    ...[["working", "working"], ["needs_you", "need you"], ["ready", "ready"], ["failed", "failed"]]
      .filter(([status]) => ledger.counts[status] || status === "working" || status === "ready")
      .map(([status, label]) => el("span", { class: "total-" + status }, [
        el("b", { text: two(ledger.counts[status]) }), " " + label
      ]))
  ]);
}

function renderThemeControl(scope) {
  const preference = window.workTheme.preference;
  return el("div", { class: "theme-control", role: "group", "aria-label": "Theme" },
    ["light", "dark", "system"].map(value => el("button", {
      type: "button", class: "theme-option", "data-theme-option": value, "aria-label": value[0].toUpperCase() + value.slice(1),
      "data-focus-key": "theme-" + scope + "-" + value,
      "aria-pressed": String(preference === value),
      text: value[0].toUpperCase() + value.slice(1)
    })));
}

function renderTextSizeControl(scope) {
  const select = el("select", {
    "data-text-size-control": "", "data-focus-key": "text-size-" + scope
  }, window.workTheme.textSizes.map(value => el("option", {
    value, text: value[0].toUpperCase() + value.slice(1)
  })));
  select.value = window.workTheme.textSize;
  return el("label", { class: "text-size-control" }, [el("span", { text: "Text size" }), select]);
}

function renderAppearanceSettings(scope) {
  const notify = renderNotifyControl();
  notify.setAttribute("data-focus-key", "notify-" + scope);
  return el("details", {
    class: "appearance-settings", open: state.appearanceOpen === scope,
    onToggle: event => {
      if (!event.currentTarget.isConnected) return;
      if (event.currentTarget.open) state.appearanceOpen = scope;
      else if (state.appearanceOpen === scope) state.appearanceOpen = null;
    }
  }, [
    el("summary", { class: "appearance-toggle", "data-focus-key": "settings-" + scope, title: "Theme, text size, sound and notifications" }, [
      "Settings", el("span", { class: "appearance-toggle-mark", "aria-hidden": "true", text: "+" })
    ]),
    el("div", { class: "appearance-panel" }, [
      el("div", { class: "appearance-k", text: "THEME" }),
      renderThemeControl(scope),
      el("p", { class: "appearance-hint", text: "System follows your device’s appearance." }),
      renderTextSizeControl(scope),
      el("div", { class: "appearance-alerts" }, [
        el("button", {
          type: "button", class: "setting", "data-focus-key": "sound-" + scope,
          onClick: toggleSound, text: state.soundOn ? "SOUND ON" : "SOUND OFF",
          title: state.soundOn ? "Sounds when you are away; silent while this page has focus" : "Silent — no audio"
        }), notify
      ]),
      el("div", { class: "appearance-host", text: "RUNTIME / " + (state.node || location.host) })
    ])
  ]);
}

function connectionLabel() {
  const mode = state.remote || remoteState ? "Remote" : "Local";
  return mode + " · " + (state.remote && !state.macOnline ? "Host offline" : state.connected ? "Connected" : !state.loaded && !state.loadError ? "Connecting…" : "Disconnected");
}

function brandMark() {
  const pulse = state.pulse;
  const elapsed = pulse ? Date.now() - pulse.at : Infinity;
  const active = pulse && elapsed < PULSE_MS[pulse.type];
  return el("img", { class: "identity-mark" + (active ? " pulse-mark" : ""),
    style: active ? { animationDelay: "-" + elapsed + "ms" } : null, src: "/app/brand/mark.svg", alt: "" });
}

function renderChrome() {
  return el("header", { class: "chrome" }, [el("div", { class: "chrome-inner" }, [
    el("div", { class: "brand" }, [brandMark(), el("b", { class: "brand-mark", text: "0x2F" }),
      el("span", { class: "brand-divider", text: "/" }),
      el("span", { class: "brand-workspace", title: state.workspace?.path || "", text: state.workspace?.label || "Workspace" })]),
    el("span", { class: "connection", title: state.node ?? "", text: connectionLabel(), "data-online": String(state.connected && (!state.remote || state.macOnline)) }),
    renderAppearanceSettings("desktop")
  ])]);
}

// The shortcut bar, as key/label pairs. Kept as data so the two rungs can
// never drift back into one string.
const LEGEND = [
  ["J K", "SELECT"],
  ["\u21b5", "OPEN"],
  ["A", "ALLOW / ACCEPT"],
  ["R", "REJECT"],
  ["S", "SEND BACK"],
  ["I", "INSPECT"],
  ["X", "CLOSE"],
  ["/", "SUBMIT"],
  ["ESC", "COLLAPSE"]
];

let composerInput = null;
let composerNode = null;
let adapterNode = null;
let providerSelect = null;
let providerOptionsLoaded = false;
let composerHint = null;
let refineButton = null;
let startButton = null;
let syncComposerFn = null; // width-dependent visuals (font size) refresh on resize
let cancelRefineFn = null; // lets global ESC cancel BRIEF even when focus left the textarea

// Refinement in flight: buttons are disabled and the hint reads REVISING…
// while the model call is running, so the user cannot double-fire BRIEF or
// submit a task mid-refinement. ESC (or CANCEL) aborts the in-flight call.
// On failure the composer is left untouched — the user retries BRIEF or
// presses START with their original text.
let refining = false;
// The pre-BRIEF note, kept only while that revision stands untouched — this
// is what REVERT TO NOTE (or ⌘Z) restores. Cleared on edit-past-revision,
// revert, or a fresh START.
let refineOriginal = null;
let dirtySinceRefine = false;
let refineError = null;
let refineElapsedSec = 0;
let refineTimer = null;
let refineAbort = null;

// The composer is built ONCE and kept across renders: re-creating it would
// reset the caret and drop a half-typed task every time an event lands.
function buildComposer() {
  let creating = false;
  let previousNarrow = null;
  // A textarea, not a single-line input: BRIEF produces a longer, structured
  // brief and the user must be able to review/edit it in place before START.
  // A single-line note still submits on Enter; a multi-line brief only
  // submits on the mod key (see the keydown handler below) so Enter can add
  // a line to it.
  const input = el("textarea", {
    id: "task-brief",
    "data-focus-key": "task-brief",
    "aria-label": "Task brief",
    placeholder: "what needs doing?",
    autocomplete: "off",
    spellcheck: "false",
    rows: 1
  });
  composerHint = el("span", { class: "composer-hint", text: "BACKGROUND JOB" });
  const composerMeta = el("span", { class: "composer-meta" });
  const composerMetaDivider = el("span", { class: "composer-meta-divider" });
  const composerCaret = el("span", { class: "composer-caret" });

  // Provider selection is deliberately secondary: tasks are first. The
  // select defaults to the runtime default provider and is populated from
  // /api/providers, so adding a provider needs no client change.
  const select = el("select", {
    class: "composer-provider",
    "data-focus-key": "composer-provider",
    "aria-label": "execution provider",
    title: "execution provider"
  });
  const workspaceSelect = el("select", { class: "composer-provider", "data-focus-key": "composer-workspace", "aria-label": "workspace mode", title: "Execution checkout" }, [
    el("option", { value: "auto", text: "AUTO CHECKOUT" }),
    el("option", { value: "isolated", text: "ISOLATED · COMMITTED HEAD" }),
    el("option", { value: "shared", text: "SHARED · INCLUDES DIRTY FILES" })
  ]);
  providerSelect = select;
  populateProviderSelect();

  const refineKey = el("span", { class: "composer-key", text: "⌥↵" });
  const refineLabel = el("span", { text: "BRIEF" });
  const startKeyEl = el("span", { class: "composer-key", text: "↵" });
  const startLabel = el("span", { text: "START" });

  const revertButton = el(
    "button",
    { class: "composer-revert", title: "restore the note this brief replaced (⌘Z)" },
    ["REVERT TO NOTE", el("span", { class: "composer-key", text: "⌘Z" })]
  );

  function two(n) {
    return String(n).padStart(2, "0");
  }

  function mac() {
    return typeof navigator !== "undefined" && /Mac/.test(navigator.platform || "");
  }

  function autosize() {
    input.style.height = "auto";
    input.style.height =
      Math.min(input.scrollHeight, Math.min(320, Math.round(window.innerHeight * 0.4))) + "px";
  }

  document.addEventListener("work-text-size", () => { if (input.isConnected) autosize(); });

  // Every visual in the composer is a pure function of {text, refining,
  // refineOriginal, dirtySinceRefine, refineError, viewport width} -- this
  // recomputes all of it. Called after every state change instead of each
  // caller patching the DOM piecemeal, so no state combination is missed.
  function syncComposer() {
    const text = input.value;
    const multiline = text.includes("\n");
    const armed = text.trim().length > 0;
    const revised = refineOriginal !== null;
    const narrow = window.innerWidth <= 640;
    const startKey = multiline ? (mac() ? "⌘↵" : "^↵") : "↵";
    startKeyEl.textContent = startKey;

    input.placeholder = narrow ? "Describe the change, question or problem…" : "what needs doing?";
    startLabel.textContent = creating ? (narrow ? "Starting…" : "STARTING…") : narrow ? "Start task" : "START";
    workspaceSelect.options[0].textContent = narrow ? "Auto checkout" : "AUTO CHECKOUT";
    workspaceSelect.options[1].textContent = narrow ? "Isolated · committed HEAD" : "ISOLATED · COMMITTED HEAD";
    workspaceSelect.options[2].textContent = narrow ? "Shared · includes dirty files" : "SHARED · INCLUDES DIRTY FILES";
    let hintNodes = narrow ? [] : ["BACKGROUND JOB"];
    let hintClass = "composer-hint";
    if (refining) {
      hintNodes = [narrow ? "Refining brief… 0:" + two(refineElapsedSec) : "REVISING… 0:" + two(refineElapsedSec) + "   ESC CANCEL"];
      hintClass = "composer-hint refining";
    } else if (refineError) {
      hintNodes = [refineError];
      hintClass = "composer-hint error";
    } else if (revised && !dirtySinceRefine) {
      hintNodes = [narrow ? "Brief refined. Review it before starting." : "REVISED · REVIEW AND START"];
    } else if (armed) {
      // §02: the moment right before START is the moment that would have
      // prevented the dogfood incident — the destination read in the same
      // saccade as the intent being typed. This replaces the keyboard tip
      // that used to occupy this slot; the shortcut itself stays visible on
      // the START button (startKeyEl), so nothing is actually lost.
      if (state.workspace?.label) {
        hintClass = "composer-hint workspace";
        hintNodes = [
          narrow ? "Runs in " : "RUNS IN ",
          el("span", { class: "composer-hint-emph", text: state.workspace.label }),
          state.node ? (narrow ? " on " : " ON ") + state.node : ""
        ];
      } else {
        hintClass = "composer-hint armed";
        hintNodes = [narrow ? "Ready to start on this host." : startKey + " START"];
      }
    }
    composerHint.textContent = "";
    composerHint.append(...hintNodes);
    composerHint.className = hintClass;

    const showMeta = !refining && multiline && !narrow;
    composerMetaDivider.style.display = showMeta ? "" : "none";
    composerMeta.style.display = showMeta ? "" : "none";
    if (showMeta) {
      const lines = text ? text.split("\n").length : 0;
      composerMeta.textContent =
        lines + (lines === 1 ? " LINE" : " LINES") +
        (revised ? " · FROM " + refineOriginal.split("\n").length + " LINE NOTE" : "");
    }

    revertButton.style.display = revised && !refining && !narrow ? "" : "none";
    refineLabel.textContent = refineError ? (narrow ? "Retry refinement" : "RETRY") : narrow ? "Refine brief" : "BRIEF";
    if (refineButton) refineButton.disabled = refining;
    if (startButton) startButton.disabled = refining || creating || !state.loaded;

    input.style.color = narrow ? (refining ? "var(--muted)" : "var(--ink)") : refining ? "#7d8892" : "#f2f5f7";
    if (narrow !== previousNarrow) { autosize(); previousNarrow = narrow; }

    const caretBg = refining ? "#2f5fa8" : armed ? "#2f5fa8" : "#4b545c";
    composerCaret.style.background = caretBg;
    composerCaret.style.boxShadow = armed || refining ? "0 0 8px #2f5fa870" : "none";
    composerCaret.style.animation = refining ? "wk-scan 1.1s ease-in-out infinite" : "none";
  }
  syncComposerFn = syncComposer;

  function markEdited() {
    dirtySinceRefine = refineOriginal !== null;
    refineError = null;
    autosize();
    syncComposer();
  }

  // START / Enter: submit the composer's CURRENT text exactly as today -- the
  // brief if BRIEF ran, the rough note otherwise. This is the only path that
  // creates a task; BRIEF never does.
  async function submit() {
    if (refining || creating) return;
    if (remoteBlocked()) return;
    // The composer's whole text is the task: a full engineering brief, not a
    // title. 0x2F derives the short label a ledger row shows (core/title.mjs)
    // -- the user never writes one, and never meets a title-length limit.
    const brief = input.value.trim();
    if (!brief) return;
    const provider = providerSelect?.value || undefined;
    // Convenience guard only -- the action boundary (and therefore the API)
    // enforces availability itself, so a stale select can never submit an
    // unavailable provider. Refuse before clearing the field.
    if (provider && provider !== "auto") {
      const picked = state.providers.find(p => p.id === provider);
      if (picked && !picked.available) {
        flash(
          `Execution provider "${provider}" is unavailable -- install or configure it, then retry.`
        );
        return;
      }
    }
    creating = true;
    syncComposer();
    try {
      const task = await api("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ brief, workspaceMode: workspaceSelect.value, ...(provider ? { provider } : {}) })
      });
      state.openId = task.id;
      state.selectedId = task.id;
      input.value = "";
      refineOriginal = null;
      dirtySinceRefine = false;
      refineError = null;
      autosize();
      syncComposer();
      if (isMobileWidth()) { mobile.showComposer = false; openMobileDetail(task.id); }
    } catch (error) {
      flash(error.message);
      return;
    } finally { creating = false; syncComposer(); }
    await refreshAfterAction();
  }

  // BRIEF: send the composer's current text to the refinement service and
  // replace it with the refined brief IN THE SAME composer. The result stays
  // fully editable and START is never triggered -- BRIEF only rewrites text.
  // The pre-brief note is kept so REVERT TO NOTE (or the mod key + Z) can
  // restore it, and the call is cancelable (ESC) while it is in flight.
  async function refine() {
    if (refining) return;
    const text = input.value.trim();
    if (!text) {
      flash("Nothing to brief -- write your task first.");
      return;
    }
    refineError = null;
    refineElapsedSec = 0;
    refineAbort = new AbortController();
    refining = true;
    syncComposer();
    refineTimer = setInterval(() => {
      refineElapsedSec += 1;
      syncComposer();
    }, 1000);
    try {
      const res = await api("/api/refine", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: refineAbort.signal
      });
      if (!res.refined) {
        throw new Error("The model returned an empty brief -- try again.");
      }
      refineOriginal = text;
      dirtySinceRefine = false;
      input.value = res.refined;
      autosize();
      input.style.animation = "none";
      void input.offsetHeight;
      input.style.animation = "wk-reveal .3s ease both";
      input.focus();
      input.setSelectionRange(0, 0);
    } catch (error) {
      // A deliberate cancel (ESC) leaves no error -- retry BRIEF or press
      // START with what is already in the composer. A real failure leaves
      // the original text untouched and surfaces inline.
      if (error.name !== "AbortError") refineError = error.message;
    } finally {
      clearInterval(refineTimer);
      refineTimer = null;
      refining = false;
      syncComposer();
    }
  }

  function cancelRefine() {
    if (!refining) return;
    refineAbort?.abort();
  }
  cancelRefineFn = cancelRefine;

  // Restore the note a brief replaced. Only reachable while that revision
  // stands: any edit past it clears the option (see markEdited).
  function revert() {
    if (refineOriginal === null) return;
    input.value = refineOriginal;
    refineOriginal = null;
    dirtySinceRefine = false;
    refineError = null;
    autosize();
    syncComposer();
    input.focus();
  }

  input.addEventListener("input", markEdited);

  input.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      if (refining) {
        event.preventDefault();
        cancelRefine();
      } else {
        input.blur();
      }
      return;
    }
    if (event.key === "Enter" && event.altKey) {
      event.preventDefault();
      refine();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
      return;
    }
    // A single-line note still submits on Enter; once BRIEF has grown it
    // into a multi-line brief, Enter is a plain newline -- only the mod key
    // (or the button) submits, or the brief could never be edited past line
    // one.
    if (event.key === "Enter" && !isMobileWidth() && !event.shiftKey && !input.value.includes("\n")) {
      event.preventDefault();
      submit();
      return;
    }
    if (
      event.key.toLowerCase() === "z" &&
      (event.metaKey || event.ctrlKey) &&
      refineOriginal !== null &&
      !dirtySinceRefine
    ) {
      event.preventDefault();
      revert();
    }
  });

  refineButton = el(
    "button",
    {
      class: "composer-btn composer-refine",
      title: "turn this rough note into a clear execution brief (uses a model)"
    },
    [refineLabel, refineKey]
  );
  refineButton.addEventListener("click", refine);

  revertButton.addEventListener("click", revert);

  startButton = el(
    "button",
    { class: "composer-btn composer-start", title: "start this task" },
    [startLabel, startKeyEl]
  );
  startButton.addEventListener("click", submit);

  composerInput = input;
  adapterNode = el("span", { class: "legend-adapter" });
  syncComposer();

  return el("div", { class: "composer" }, [
    el("div", { class: "composer-inner" }, [
      el("div", { class: "composer-row" }, [
        el("label", { class: "composer-prompt", for: "task-brief", text: "What needs doing?" }),
        el("span", { class: "composer-k", text: "SUBMIT" }),
        composerCaret,
        el("label", { class: "composer-field" }, [el("span", { class: "composer-field-label", text: "Provider" }), select]),
        el("label", { class: "composer-field" }, [el("span", { class: "composer-field-label", text: "Workspace" }), workspaceSelect]),
        input
      ]),
      el("div", { class: "composer-acts" }, [
        el("div", { class: "composer-hint-group" }, [composerHint, composerMetaDivider, composerMeta]),
        revertButton,
        refineButton,
        el("span", { class: "composer-divider" }),
        startButton
      ])
    ]),

    el("div", { class: "legend" }, [
      el("div", { class: "legend-inner" }, [
        // The keystroke and what it does are two different things and were
        // one flat value, which made the whole bar a sentence. Split, it is
        // a row of pairs: the eye finds the key first and stops there.
        ...LEGEND.map(([key, label]) =>
          el("span", { class: "legend-pair" }, [
            el("span", { class: "legend-key", text: key }),
            el("span", { class: "legend-label", text: label })
          ])
        ),
        adapterNode
      ])
    ])
  ]);
}

// Populate the composer's provider select. AUTO is the first option (the
// primary choice when routing is configured); the selected default follows
// /api/routing (AUTO when configured, else the runtime default provider).
// Providers that cannot run on this machine are shown as unavailable and
// disabled — they cannot be submitted here, and the server enforces the same
// fact at the action boundary. A failure leaves the select empty and submits
// fall back to the server default, so provider choice never blocks a task.
function populateProviderSelect() {
  if (!providerSelect) return;
  const providers = state.providers;
  const previous = providerOptionsLoaded ? providerSelect.value : null;
  providerSelect.replaceChildren(
    el("option", { value: "auto", text: "AUTO" }),
    ...providers.map(p => el("option", {
      value: p.id, text: (p.displayName ?? p.id) + (p.available ? "" : " — unavailable"),
      disabled: p.available ? undefined : true
    }))
  );
  const available = value => value === "auto" || providers.some(p => p.id === value && p.available);
  const configured = state.routing?.default;
  providerSelect.value = previous && available(previous) ? previous
    : configured && available(configured) ? configured
      : providers.find(p => p.available)?.id || "auto";
  providerOptionsLoaded = state.providersLoaded;
}

async function loadProviders() {
  try {
    state.providers = await api("/api/providers");
    try { state.routing = await api("/api/routing"); } catch { /* server default */ }
    state.providersLoaded = true;
    render();
    populateProviderSelect();
  } catch {
    /* AUTO delegates to the server default even if discovery is unavailable. */
  }
}

// Which harness, on which machine — secondary metadata, read off the tasks
// themselves so a second provider or node needs no client change.
function updateAdapter() {
  if (!adapterNode) return;
  const providers = [...new Set(state.tasks.map(t => t.execution?.provider).filter(Boolean))];
  const nodes = [...new Set(state.tasks.map(t => t.execution?.node).filter(Boolean))];
  adapterNode.textContent =
    "0x2F / NODES " +
    two(nodes.length || 1) +
    (providers.length ? " \u00b7 " + providers.join(" + ").toUpperCase() : "");
}

// --- sound demo (dev only) --------------------------------------------------
// `?sound-demo=1` in the URL shows two audition buttons so the two gestures
// can be compared while tuning. Never rendered in the normal UI.
const SOUND_DEMO = new URLSearchParams(location.search).has("sound-demo");

function renderSoundDemo() {
  if (!SOUND_DEMO) return null;
  return el("div", { class: "sound-demo" }, [
    el("span", { class: "sound-demo-k", text: "SOUND DEMO" }),
    el("button", {
      class: "sound-demo-btn",
      onClick: () => {
        slash.ready();
        pulse("ready");
      },
      text: "READY"
    }),
    el("button", {
      class: "sound-demo-btn",
      onClick: () => {
        slash.needsYou();
        pulse("needs_you");
      },
      text: "NEEDS YOU"
    })
  ]);
}

// --- render loop -----------------------------------------------------------

let scrollTop = 0;


function currentLedger(now = Date.now()) {
  return projectLedger(state.tasks, Object.fromEntries(state.eventsByTask), {
    now,
    openId: state.openId,
    selectedId: state.selectedId,
    wide: state.width >= 1180,
    mid: state.width >= 900,
    accent: COLORS.accent,
    base: state.base,
    // §01: the same machine identity the chrome mark and mobile bar show —
    // threaded through so ledger.mjs (DOM-free, testable) can compose
    // "<provider> is not authenticated on <node>" without importing the DOM.
    node: state.node || location.host,
    // Declared provider capabilities drive progressive fidelity. Keyed by
    // id so a new provider needs no client change.
    providers: Object.fromEntries(state.providers.map(p => [p.id, p]))
  });
}

// Preserve nested reading positions as live events refresh the surrounding ledger.
function keepReaderPositions() {
  const positions = new Map();
  for (const region of document.querySelectorAll("[data-reader-scroll]")) {
    [region, ...region.querySelectorAll(".rich-pre")].forEach((node, index) => {
      positions.set(region.dataset.readerScroll + ":" + index, [node.scrollTop, node.scrollLeft]);
    });
  }
  return () => {
    for (const region of document.querySelectorAll("[data-reader-scroll]")) {
      [region, ...region.querySelectorAll(".rich-pre")].forEach((node, index) => {
        const position = positions.get(region.dataset.readerScroll + ":" + index);
        if (position) {
          if (node.scrollTop !== position[0]) node.scrollTop = position[0];
          if (node.scrollLeft !== position[1]) node.scrollLeft = position[1];
        }
      });
    }
  };
}

// Retain the connected composer subtree while live rows change around it.
// Removing/reinserting a textarea closes the phone keyboard and drops focus.
function replaceChildrenKeepingConnected(parent, children) {
  const next = children.filter(Boolean);
  const retained = new Set(next);
  for (const child of [...parent.childNodes]) if (!retained.has(child)) child.remove();
  next.forEach((child, index) => {
    if (parent.childNodes[index] !== child) parent.insertBefore(child, parent.childNodes[index] ?? null);
  });
}

function keepFocus() {
  const active = document.activeElement;
  const key = active?.getAttribute?.("data-focus-key");
  const selection = typeof active?.selectionStart === "number"
    ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  const scroll = [active?.scrollTop ?? 0, active?.scrollLeft ?? 0];
  return () => {
    if (!key) return;
    const node = document.querySelector('[data-focus-key="' + key + '"]');
    if (!node || node.disabled || node.closest("[inert]")) return;
    if (document.activeElement !== node) node.focus({ preventScroll: true });
    if (selection && typeof node.setSelectionRange === "function") node.setSelectionRange(...selection);
    [node.scrollTop, node.scrollLeft] = scroll;
  };
}

// A live snapshot can replace a result while the reader is copying it. Keep
// both selection endpoints only when the selected passage is still identical.
function keepTextSelection() {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return () => {};
  const range = selection.getRangeAt(0);
  const parent = range.commonAncestorContainer;
  const reader = (parent.nodeType === Node.ELEMENT_NODE ? parent : parent.parentElement)?.closest("[data-text-reader]");
  if (!reader) return () => {};
  const prefix = range.cloneRange();
  prefix.selectNodeContents(reader);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const text = range.toString();
  const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
  const key = reader.dataset.textReader;
  return () => {
    if (reader.isConnected) return;
    const node = Array.from(document.querySelectorAll("[data-text-reader]")).find(el => el.dataset.textReader === key && !el.closest("[inert]"));
    if (!node || node.textContent.slice(start, start + text.length) !== text) return;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let offset = 0, first;
    while (walker.nextNode()) {
      const current = walker.currentNode;
      const end = offset + current.length;
      if (!first && start <= end) first = [current, start - offset];
      if (first && start + text.length <= end) {
        const last = [current, start + text.length - offset];
        selection.setBaseAndExtent(...(backward ? last : first), ...(backward ? first : last));
        return;
      }
      offset = end;
    }
  };
}

function render() {
  if (composing) return;
  const restoreSelection = keepTextSelection();
  traceObserver.disconnect();
  tracePainters.clear();
  const restoreReaders = keepReaderPositions();
  // Below 640px this is the Attention Stack, not the desktop ledger narrowed
  // — a different code path entirely (see "--- mobile: the Attention Stack
  // ---" below). Desktop rendering below this line is untouched by it.
  if (isMobileWidth()) {
    renderMobile();
    connectTraces();
    restoreSelection();
    return;
  }

  const shell = document.getElementById("shell");
  const accent = COLORS.accent;
  const ledger = currentLedger();
  const previousScroll = document.querySelector(".scroll");
  if (previousScroll) scrollTop = previousScroll.scrollTop;
  const restoreFocus = keepFocus();
  const rows = filteredRows(ledger);
  const active = rows.find(row => row.id === state.openId) ?? (!state.search && state.openId === null ? rows.find(row => row.halted) : null);
  const search = el("input", { type: "search", class: "journal-search", placeholder: "Search tasks", "aria-label": "Search tasks",
    "data-focus-key": "task-search", onInput: event => { state.search = event.target.value; render(); } });
  search.value = state.search;
  const newTask = el("button", { class: "new-task", type: "button", "data-focus-key": "new-task",
    text: state.showComposer ? "Close draft" : "+ New task", "aria-expanded": String(state.showComposer),
    onClick: () => { state.showComposer = !state.showComposer; render(); if (state.showComposer) composerInput?.focus(); }
  });
  const journal = el("div", { class: "journal", "data-reader-scroll": "journal" }, [
    el("div", { class: "journal-head", "aria-hidden": "true" }, ["ID", "Task", "Execution", "State"].map(text => el("span", { text }))),
    ...rows.map(row => renderRow(row, active?.id === row.id))
  ]);
  const empty = !state.loaded ? renderWorkspaceStatus() : el("div", { class: "empty" }, [
    el("p", { class: "empty-title", text: state.search ? "No matching tasks" : "No tasks yet" }),
    el("p", { text: state.search ? "Try another title, task ID or state." : "Choose New task to write your first request." })
  ]);
  const sheet = el("main", { class: "sheet" }, [
    el("div", { class: "journal-toolbar" }, [
      el("h1", { text: "Tasks" }), journalCounts(ledger), el("div", { class: "journal-tools" }, [search, newTask])
    ]),
    rows.length ? journal : empty, active ? renderCase(active, accent) : null
  ]);
  const scroll = el("div", { class: "scroll" }, [sheet]);

  if (!composerNode) composerNode = buildComposer();
  updateAdapter();
  // Re-derive composer visuals that depend on viewport width (font size, the
  // narrow-screen chrome it hides) — the composer itself is never rebuilt.
  syncComposerFn?.();

  // Remote + Mac offline: a top banner, and the offline class dims every
  // control that requires the Mac (the guards in the action wrappers are the
  // backstop; this is the visible signal).
  shell.className = state.remote && !state.macOnline ? "offline" : "";
  const parts = [];
  if (state.remote && !state.macOnline) {
    parts.push(
      el("div", {
        class: "mac-offline-bar",
        text: "HOST OFFLINE — showing last known state. Actions are disabled until the execution host reconnects."
      })
    );
  }
  parts.push(
    renderChrome(),
    scroll,
    state.showComposer ? composerNode : null,
    ...(SOUND_DEMO ? [renderSoundDemo()] : []),
    ...(state.flash ? [el("div", { class: "flash", text: state.flash })] : [])
  );
  replaceChildrenKeepingConnected(shell, parts);
  connectTraces();

  scroll.scrollTop = scrollTop;
  restoreReaders();
  restoreFocus();
  restoreSelection();
}

// The selected task's reader shows its written result, which lives outside the
// event log (getWork reads result.md). Fetch it lazily for the open task.
state.details = new Map();
state.detailErrors = new Map();
async function ensureDetail(id) {
  if (id === null || id === undefined) return;
  const reads = state.detailReads ??= new Map();
  const request = Symbol();
  reads.set(id, request);
  if (state.detailErrors.delete(id)) render();
  try {
    const detail = await api("/api/tasks/" + id);
    if (reads.get(id) !== request) return;
    state.details.set(id, detail);
    render();
  } catch (error) {
    if (reads.get(id) !== request) return;
    state.detailErrors.set(id, error.message || "Check the connection and try again.");
    render();
  }
}

// --- keyboard --------------------------------------------------------------

function filteredRows(ledger) {
  const query = state.search.trim().toLowerCase();
  return query ? ledger.rows.filter(row => [row.num, row.brief, row.title, row.stateLabel].some(text => String(text).toLowerCase().includes(query))) : ledger.rows;
}

function visibleRows() {
  return filteredRows(currentLedger());
}

function onKeyDown(event) {
  if (continuationDialog?.open) return;
  // ESC cancels an in-flight BRIEF regardless of where focus landed (a click
  // on the BRIEF button itself moves focus off the textarea, whose own
  // keydown handler would otherwise be the only thing listening for this).
  if (event.key === "Escape" && refining) {
    event.preventDefault();
    cancelRefineFn?.();
    return;
  }
  const target = event.target;
  const settings = target?.closest?.(".appearance-settings");
  if (settings) {
    if (event.key === "Escape") {
      event.preventDefault();
      state.appearanceOpen = null;
      settings.open = false;
      settings.querySelector("summary")?.focus();
    }
    return;
  }
  if (isMobileWidth() || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const focusedRow = target?.closest?.(".journal-row");
  if (!focusedRow && target?.closest?.("button, summary")) return;
  const inField =
    target &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT");
  if (inField) {
    if (target.classList.contains("journal-search") && event.key === "Escape") {
      state.search = ""; render(); return;
    }
    if (event.key === "Escape") {
      target.blur();
      state.openId = null;
      render();
    }
    return;
  }

  const rows = visibleRows();
  const focusedId = focusedRow ? Number(focusedRow.dataset.focusKey.slice(9)) : state.selectedId;
  const index = rows.findIndex(r => r.id === focusedId);
  const row = rows.find(item => item.id === focusedId);

  if (event.key === "j" || event.key === "ArrowDown") {
    event.preventDefault();
    const next = rows[Math.min(rows.length - 1, index + 1)];
    if (next) {
      state.selectedId = next.id;
      if (state.openId !== null) { state.openId = next.id; ensureDetail(next.id); }
      render();
      document.querySelector('[data-focus-key="task-row-' + next.id + '"]')?.focus();
    }
  } else if (event.key === "k" || event.key === "ArrowUp") {
    event.preventDefault();
    const next = rows[Math.max(0, index - 1)];
    if (next) {
      state.selectedId = next.id;
      if (state.openId !== null) { state.openId = next.id; ensureDetail(next.id); }
      render();
      document.querySelector('[data-focus-key="task-row-' + next.id + '"]')?.focus();
    }
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (row) toggleOpen(row.id);
  } else if (event.key === "/") {
    event.preventDefault();
    state.showComposer = true;
    render();
    composerInput?.focus();
  } else if (event.key === "Escape") {
    state.openId = null;
    render();
  } else if (event.key === "i" || event.key === "I") {
    if (row?.halted && row.permDetail) toggleInspect(row.id);
  } else if (event.key === "a" || event.key === "A") {
    // ALLOW/ACCEPT are permission and ready semantics — a decision is
    // answered (in its card), never allowed.
    if (row?.halted && row.permType !== "decision") allow(row.id, row.permDecisionId);
    else if (row?.ready) accept(row.id);
  } else if (event.key === "r" || event.key === "R") {
    if (row?.halted && row.permType !== "decision") reject(row.id, row.permDecisionId);
  } else if (event.key === "s" || event.key === "S") {
    if (row?.ready || row?.failed) sendBack(row.id);
  } else if (event.key === "x" || event.key === "X") {
    // CLOSE: remove the Work from active attention — never a provider call.
    if (row?.halted || row?.ready || row?.failed) close(row.id);
  }
}

// --- live stream -----------------------------------------------------------

let localEventSource = null;
async function connect() {
  if (remoteState) await remoteReady;
  if (remoteClient) {
    remoteConnect();
    return;
  }
  localEventSource?.close();
  const source = new EventSource("/api/events");
  localEventSource = source;

  source.addEventListener("open", () => {
    if (source !== localEventSource) return;
    state.connected = true;
    // Reconnects re-read state: a dropped stream may have lost deltas, and
    // the tailer never replays. Current state + live deltas, never guesses.
    loadAll().catch(error => flash(error.message));
  });

  source.addEventListener("error", () => {
    if (source !== localEventSource) return;
    state.connected = false;
    render();
  });

  for (const type of EVENT_TYPES) {
    source.addEventListener(type, message => {
      let event;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      const added = recordEvent(event);
      policy.observe(event);
      if (STATE_EVENTS.has(event.type)) {
        reloadTasks().catch(() => {});
      } else if (added) {
        render();
      }
    });
  }
}

// Remote live stream: fetch-based SSE (bearer auth — EventSource cannot set
// headers). Every envelope is GCM-verified before use; reconnects re-pull the
// snapshot so the phone reconciles with the Mac's canonical state.
let remoteStreamAbort = null;
let remoteReconnectTimer = null;

async function remoteConnect() {
  if (remoteStreamAbort) return; // a stream is already up
  const controller = new AbortController();
  remoteStreamAbort = controller;
  try {
    await remoteClient.events(handleRemoteEnvelope, {
      signal: controller.signal,
      onOpen: () => {
        state.connected = true;
        render();
        loadAll().catch(error => flash(error.message));
      }
    });
  } catch (error) {
    if (error?.name === "AbortError") return;
  }
  if (remoteStreamAbort !== controller) return;
  remoteStreamAbort = null;
  state.connected = false;
  render();
  clearTimeout(remoteReconnectTimer);
  remoteReconnectTimer = setTimeout(remoteConnect, 2000 + Math.random() * 1000);
}

function handleRemoteEnvelope(plaintext) {
  if (!plaintext || plaintext.cmd !== "event") return;
  const event = plaintext.event;
  if (!event || typeof event.type !== "string") return;
  const added = recordEvent(event);
  policy.observe(event);
  if (STATE_EVENTS.has(event.type)) {
    reloadTasks().catch(() => {});
  } else if (added) {
    render();
  }
}

// --- mobile: the Attention Stack --------------------------------------------
//
// Below 640px this is not the desktop ledger narrowed — it is a different
// surface (see the "Remote — Mobile Pass" handoff): a remote control for
// work that is already running, used ten to thirty seconds at a time. One
// Overview (glance -> understand -> intervene) and one Task Detail (context
// you did not need) — no third screen. It reuses the same row projection
// ledger.mjs already computes and the same actions the desktop ledger calls;
// it only lays them out differently. Task creation is out of scope for
// Remote Control v1 — the composer never mounts at this width.

function isMobileWidth() {
  return state.width <= 640;
}

const mobile = {
  screen: "overview", // "overview" | "detail"
  detailId: null,
  glanceId: null,
  closing: false, // Task Detail is mid slide-out (see closeMobileDetail)
  correctionId: null, // task id whose CORRECTION / ADD A CONSTRAINT sheet is open
  offlineSince: null, // Date.now() captured the moment the Mac went unreachable
  showComposer: false
};

function prefersReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function hhmm(ts) {
  const d = new Date(ts);
  return two(d.getHours()) + ":" + two(d.getMinutes());
}

// Task Detail is a real navigation, not a toggle: it plays its 220ms push
// enter animation once per visit. `mobileDetailMounted` remembers which task
// id already played it so an incoming event never replays the animation.
let mobileDetailMounted = null;

function openMobileDetail(id) {
  mobile.screen = "detail";
  mobile.detailId = id;
  state.appearanceOpen = null;
  ensureDetail(id);
  render();
  document.querySelector('.m-detail .m-back')?.focus({ preventScroll: true });
}

// Back is an edge swipe or the ‹ ALL WORK line — both call this. It plays a
// real 180ms slide-out before the Overview takes over. The timer runs
// independent of the DOM node itself (`mobile.closing` drives the class in
// renderMobileDetail) so that an event arriving mid-animation cannot strand
// the completion listener on a detached node. Reduced motion skips the delay.
function closeMobileDetail() {
  if (mobile.screen !== "detail" || mobile.closing) return;
  const previousId = mobile.detailId;
  mobileDetailMounted = null;
  state.appearanceOpen = null;
  const finish = () => {
    mobile.screen = "overview";
    mobile.detailId = null;
    mobile.closing = false;
    render();
    document.querySelector('[data-focus-key="mobile-task-' + previousId + '"]')?.focus({ preventScroll: true });
  };
  if (prefersReducedMotion()) { finish(); return; }
  mobile.closing = true;
  render();
  setTimeout(finish, 180);
}

function openCorrection(id) {
  mobile.correctionId = id;
  render();
  document.querySelector(".m-sheet-input")?.focus({ preventScroll: true });
}
function closeCorrection() {
  const id = mobile.correctionId;
  mobile.correctionId = null;
  render();
  document.querySelector('[data-focus-key="correct-' + id + '"]')?.focus({ preventScroll: true });
}

// ANSWER & CONTINUE composes the two existing actions: persist the answer
// (the same /answer call SAVE ONLY makes), then rerun through SEND BACK so
// the next run carries it in context — a decision is not resumable in
// place, so "continue" genuinely means starting the next run.
async function answerAndContinue(id) {
  if (remoteBlocked()) return false;
  const answer = (state.answers.get(id) ?? "").trim();
  if (!answer) return false;
  if (!state.remote) return sendBack(id, { kind: "answer", text: answer });
  // Never continue past a failed save: rerunning without the recorded answer
  // would spend a run on the same question the agent already asked.
  if (!(await answerDecision(id))) return false;
  return sendBack(id);
}

// The CORRECTION / ADD A CONSTRAINT sheet shares the desktop NOTE action and
// its half-typed-text map: the constraint sticks to the Task, not the run.
// `rerun` mirrors CORRECTION's SEND BACK (a new run starts with it in
// context); its absence mirrors ADD A CONSTRAINT (recorded without stopping
// the live run).
async function submitCorrection(id, { rerun } = {}) {
  if (remoteBlocked()) return;
  const note = (noteInputs.get(id) ?? "").trim();
  if (!note) return;
  if (rerun && !state.remote) {
    if (await sendBack(id, { kind: "correction", text: note })) closeCorrection();
    return;
  }
  const correction = ["ready", "failed"].includes(state.tasks.find(t => t.id === id)?.status);
  try {
    await api("/api/tasks/" + id + (correction ? "/correct" : "/note"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(correction ? { correction: note } : { note })
    });
    if (noteInputs.get(id)?.trim() === note) noteInputs.delete(id);
  } catch (error) {
    flash(error.message);
    return;
  }
  closeCorrection();
  if (rerun) await sendBack(id);
  else { flash("Note saved for the next run. The current run does not receive it."); await refreshAfterAction(); }
}

// A small static trace: the same cells ledger.mjs already computed for this
// row (mini/trace/provenance geometry, ambient marks included), just laid
// out inline. `frozen` (Mac unreachable) strips the live head/halt-tear
// treatment and mutes every mark to graphite — nothing here is awaiting you.
function mobileTraceEls(cells, frozen) {
  return (cells ?? []).map(cell => traceMark(cell, frozen));
}

// --- mobile chrome -----------------------------------------------------------

function renderMobileBar(frozen) {
  const host = state.node || location.host;
  return el("div", { class: "m-bar" }, [
    el("div", { class: "m-bar-inner" }, [
      el("div", { class: "m-identity" }, [
        el("div", { class: "m-identity-title" }, [
          brandMark(), el("b", { class: "m-mark", text: "0x2F" }),
          el("span", { class: "m-slash", text: "/" }),
          el("span", { class: "m-workspace", title: state.workspace?.path || "", text: state.workspace?.label || "WORKSPACE" })
        ]),
        el("div", { class: "m-identity-runtime" }, [
          el("span", { class: "m-connection", "data-online": String(state.connected && !frozen), title: host, text: connectionLabel() })
        ])
      ]),
      renderAppearanceSettings("overview")
    ])
  ]);
}

function hostOfflineLabel() {
  const since = mobile.offlineSince;
  return since
    ? "HOST OFFLINE · LAST KNOWN " + hhmm(since) + " · " + Math.max(0, Math.round((Date.now() - since) / 60000)) + " MIN AGO"
    : "HOST OFFLINE · LAST KNOWN STATE";
}

function renderMobileOfflineBar() {
  if (!state.remote && state.loaded && !state.connected) return el("div", { class: "m-offline-bar", text: "Disconnected · showing last known tasks" });
  if (state.remote && state.macOnline && !state.connected) return el("div", { class: "m-offline-bar", text: "Disconnected · showing last known tasks" });
  if (!(state.remote && !state.macOnline)) return null;
  return el("div", { class: "m-offline-bar", "data-offline-clock": "", text: hostOfflineLabel() });
}

function renderMobileOverviewToolbar(ledger, frozen) {
  const c = ledger.counts;
  const items = [];
  if (c.needs_you) {
    items.push(el("span", { class: "m-count-needs" + (frozen ? " frozen" : ""), text: "NEEDS YOU " + c.needs_you }));
  }
  if (c.working) items.push(el("span", { class: "m-count", text: "WORKING " + c.working }));
  if (c.ready) items.push(el("span", { class: "m-count", text: "READY " + c.ready }));
  if (c.failed) items.push(el("span", { class: "m-count", text: "FAILED " + c.failed }));
  const children = [el("span", { class: "m-overview-title", text: "Tasks" }), ...items];
  children.push(el("button", { type: "button", class: "m-back", disabled: frozen || undefined,
    "data-focus-key": "new-mobile-task", text: mobile.showComposer ? "Close draft" : "New task",
    onClick: () => { mobile.showComposer = !mobile.showComposer; render(); if (mobile.showComposer) composerInput?.focus(); } }));
  if (frozen) {
    children.push(el("span", { class: "m-toolbar-fill" }));
    children.push(el("span", { class: "m-toolbar-asof", text: "AS OF " + hhmm(mobile.offlineSince ?? Date.now()) }));
  }
  return el("div", { class: "m-toolbar" }, children);
}

// The Task Detail nav bar: back on the left, a quiet "N NEEDS YOU" badge on
// the right when something else needs you (never on the ask's own screen —
// there the tint carries that fact already).
function renderMobileDetailToolbar(row, ledger, frozen) {
  const blue = row.halted;
  const children = [
    el("button", { type: "button", class: "m-back", "data-focus-key": "all-work", onClick: closeMobileDetail, text: "‹ All tasks" })
  ];
  if (!blue && ledger.counts.needs_you) {
    children.push(
      el("span", { class: "m-back-badge", text: ledger.counts.needs_you + " NEEDS YOU" })
    );
  }
  children.push(el("div", { class: "detail-location" }, [
    el("span", { class: "detail-project", text: state.workspace?.label || "Workspace" }),
    el("span", { class: "m-connection", "data-online": String(state.connected && !frozen), text: connectionLabel() })
  ]), renderAppearanceSettings("detail"));
  const cls = "m-toolbar " + (blue ? "blue" : "quiet") + (frozen ? "" : "");
  return el("div", { class: cls }, children);
}

// --- Overview rows -------------------------------------------------------

// The oldest ask, when it is a permission: answerable in place. "The ask is
// answerable where it appears" — opening the Task is for context you did
// not need, not a step on the way to ALLOW.
function mobilePermissionRow(row) {
  const blocked = state.tasks.find(t => t.id === row.id)?.blockedOn;
  if (!blocked || blocked.type !== "permission") return row;
  // Remote scope was assessed on the host from the full recorded request.
  // Local narrow layouts use exactly the same bounded-scope assessment.
  const scope = typeof blocked.scopeIncomplete === "boolean"
    ? { complete: !blocked.scopeIncomplete, reasons: [blocked.scopeNotice] }
    : remotePermissionScope(blocked, state.base);
  return { ...row, permAllowable: row.permAllowable && scope.complete,
    permScopeNotice: scope.complete ? "" : scope.reasons.join(" ") + (blocked.scopeNotice ? "" : " Review and allow on the computer.") };
}

function renderMobileAskCard(row, frozen) {
  row = mobilePermissionRow(row);
  const acts = [];
  if (row.permAllowable) {
    const btn = el("button", { class: "m-btn m-btn-primary", text: "Allow" });
    btn.addEventListener("click", () => {
      btn.disabled = true;
      allow(row.id, row.permDecisionId);
    });
    acts.push(btn);
  }
  if (row.permRejectable) {
    const btn = el("button", { class: "m-btn m-btn-secondary", text: "Reject" });
    btn.addEventListener("click", () => {
      btn.disabled = true;
      reject(row.id, row.permDecisionId);
    });
    acts.push(btn);
  }

  return el("div", { class: "m-ask" + (frozen ? " frozen" : "") }, [
    el("div", { class: "m-ask-head" }, [
      el("span", { class: "m-ask-kind", text: "NEEDS YOU" }),
      elapsedClock(row, "m-ask-t", "held ")
    ]),
    el("div", { class: "m-ask-title" }, inlineEls(parseInline(row.title))),
    row.permLive
      ? el("div", { class: "m-ask-verb", text: "agent requested permission" })
      : row.permPath
        ? el("div", { class: "m-ask-verb", text: "permission target" })
        : null,
    row.permPath ? el("div", { class: "m-ask-path", text: row.permPath }) : null,
    row.permWhy ? el("div", { class: "m-ask-why", text: row.permWhy }) : null,
    row.permOptions.length ? el("div", { class: "m-ask-why", text: "Permission choices: " + row.permOptions.map(o => o.name + " (" + o.kind + ")").join(" · ") }) : null,
    row.permScopeNotice ? el("div", { class: "m-ask-why", text: "INCOMPLETE SCOPE — " + row.permScopeNotice }) : null,
    acts.length ? el("div", { class: "m-ask-acts" }, acts) : null,
    el("div", {
      class: "m-ask-hint" + (frozen ? " offline" : ""),
      onClick: frozen ? null : () => openMobileDetail(row.id),
      text: frozen
        ? "the answer has to reach the execution host · it will still be waiting when it reconnects"
        : "the run continues where it stopped · open for context"
    })
  ]);
}

// Any ask that is not the one expanded card: a single blue line carrying its
// own state and (for a decision) a preview of the question, so two open
// decisions never compete for the same thumb. A decision-type ask always
// renders this way, even when it is the only one — answering it needs more
// room than a line, so it opens Task Detail rather than expanding in place.
function renderMobileAskLine(row, frozen) {
  const isDecision = row.permType === "decision";
  const kind = isDecision ? "NEEDS YOU · DECISION" : "NEEDS YOU";
  // §03: a decision ask promotes the QUESTION's first sentence over the task
  // title — the title is the disambiguator, the question is the decision —
  // and the line wraps to at most two lines instead of clipping mid-sentence
  // (see .m-ask-line-title in app.css). Every other halt is unchanged: the
  // task title stays primary; the recorded target (or description) previews.
  const primaryText = isDecision && row.permQuestionHeading ? row.permQuestionHeading : row.title;
  const preview = isDecision ? row.title : row.permPath ? "permission target " + row.permPath : row.permWhy;
  return el(
    "button",
    { type: "button", class: "m-ask-line", "data-focus-key": "mobile-task-" + row.id, disabled: frozen, onClick: frozen ? null : () => openMobileDetail(row.id) },
    [
      el("div", { class: "m-ask-line-body" }, [
        el("span", { class: "m-ask-line-kind", text: kind }),
        el("div", { class: "m-ask-line-title" }, inlineEls(parseInline(primaryText))),
        preview ? el("div", { class: "m-ask-line-preview", text: preview }) : null
      ]),
      elapsedClock(row, "m-ask-line-t"),
      el("span", { class: "m-ask-line-chev", text: "›" })
    ]
  );
}

function renderMobileWorkingRow(row) {
  const last = row.activitySection?.recent?.at(-1);
  const caption = last ? last.verb + " · " + last.arg : row.arg || row.sub;
  return el("button", { type: "button", class: "m-row-tap", "data-state": row.status,
    "data-focus-key": "mobile-task-" + row.id, onClick: () => openMobileDetail(row.id) }, [
    el("span", { class: "m-row-title" }, inlineEls(parseInline(row.title))),
    el("span", { class: "m-row-caption", text: row.num + " · " + caption }),
    el("span", { class: "journal-state", text: row.stateLabel })
  ]);
}

function selectMobileResult(row) {
  mobile.glanceId = row.id;
  mobile.showComposer = false;
  if (!state.remote || state.macOnline) ensureDetail(row.id);
  render();
}

function renderMobileReadyRow(row) {
  const active = mobile.glanceId === row.id;
  return el("button", { type: "button", class: "m-row-tap", "data-state": row.status,
    "aria-pressed": String(active), "data-focus-key": "mobile-task-" + row.id, onClick: () => selectMobileResult(row)
  }, [
    el("span", { class: "m-row-title" }, inlineEls(parseInline(row.title))),
    el("span", { class: "m-row-caption", text: row.num + " · " + row.sub }),
    el("span", { class: "journal-state", text: row.stateLabel })
  ]);
}

function renderMobileGlance(ledger, frozen) {
  const row = ledger.rows.find(item => item.id === mobile.glanceId && item.ready);
  if (!row || mobile.showComposer) return null;
  const snapshot = state.tasks.find(item => item.id === row.id);
  const detail = state.remote && snapshot?.result ? snapshot : state.details.get(row.id);
  return el("section", { class: "m-glance", "aria-label": "Selected task " + row.num, "data-reader-scroll": "glance-" + row.id }, [
    el("div", { class: "glance-caption" }, [
      el("span", { class: "eyebrow", text: "Task " + row.num }),
      el("button", { type: "button", class: "glance-link", "data-focus-key": "open-glance-" + row.id,
        text: "Open task →", onClick: () => openMobileDetail(row.id) })
    ]),
    readingContent(row, detail), renderMobileActionBar(row, frozen)
  ]);
}

function renderMobileFailedRow(row) {
  // §01: the same one-line auth sentence ledger.mjs composes for the desktop
  // compact row and the status-line `arg` — parameterised identically by
  // provider display name and node, plus " · task kept" (mobile-only, the
  // one thing this row adds).
  const isAuth = row.failureKind === "auth";
  return el("button", { type: "button", class: "m-row-tap", "data-focus-key": "mobile-task-" + row.id, onClick: () => openMobileDetail(row.id) }, [
    el("div", { class: "m-row-head" }, [
      el("span", { class: "m-row-state", text: isAuth ? "FAILED · SIGN IN NEEDED" : "FAILED" }),
      elapsedClock(row, "m-row-t")
    ]),
    el("div", { class: "m-row-title" }, inlineEls(parseInline(row.title))),
    el("div", {
      class: "m-row-sub-muted",
      style: { marginTop: "9px" },
      text: (row.sub || "execution failed") + (isAuth ? " · task kept" : "")
    })
  ]);
}

// The Overview: counts in priority order, the one ask open and answerable in
// place, every running task as one line with a live trace, each finished
// task's single most decision-relevant fact. Closed work is always one line
// — "the screen's emptiest state is its best news" applies to NEEDS YOU
// dropping out entirely, not to hiding what is still open.
function renderMobileOverview(ledger, frozen) {
  if (!state.loaded) return renderWorkspaceStatus();
  const rows = ledger.rows;
  // ledger.mjs orders rows newest-task-first (desktop's own priority order);
  // the Attention Stack needs the OLDEST ask primary — the one that has been
  // waiting on you longest — so needs_you rows are re-sorted by id ascending
  // (the best proxy available: the row projection does not expose a raw
  // halted-since timestamp, only the formatted "held" string).
  const needs = rows.filter(r => r.halted).slice().sort((a, b) => a.id - b.id);
  const rest = rows.filter(r => !r.halted && !r.done);
  const closed = rows.filter(r => r.done);

  const items = [];
  if (needs.length) {
    const oldest = needs[0];
    if (oldest.permType === "decision") items.push(renderMobileAskLine(oldest, frozen));
    else items.push(renderMobileAskCard(oldest, frozen));
    for (const row of needs.slice(1)) items.push(renderMobileAskLine(row, frozen));
  }
  for (const row of rest) {
    if (row.running) items.push(renderMobileWorkingRow(row));
    else if (row.ready) items.push(renderMobileReadyRow(row));
    else if (row.failed) items.push(renderMobileFailedRow(row));
  }
  if (closed.length) {
    items.push(disclosure("mobile-closed", closed.length + " closed", closed.map(row =>
      el("button", { type: "button", class: "m-row-tap", "data-focus-key": "mobile-task-" + row.id,
        onClick: () => openMobileDetail(row.id) }, [el("span", { class: "m-row-title", text: row.title }),
        el("span", { class: "m-row-caption", text: row.num + " · " + row.stateLabel })])
    )));
  }

  if (!items.length) {
    return el("div", { class: "m-empty" }, [
      el("p", { class: "m-empty-title", text: "No tasks yet" }),
      el("p", { text: mobile.showComposer ? "Start with a change, a question or a problem to investigate." : "Create a task to start work on this host." })
    ]);
  }
  return el("div", {}, items);
}

// --- Task Detail content ---------------------------------------------------

// The tool step running when the halt landed — "HELD AT EDIT", not the path
// the halt itself carries. Derived from the same activity units the WHAT IT
// WAS DOING box below already shows; never a second source of truth.
function heldAtVerb(row) {
  const recent = row.activitySection?.recent ?? [];
  const haltIndex = recent.findIndex(u => u.kind === "halt");
  const before = haltIndex > 0 ? recent[haltIndex - 1] : haltIndex === -1 ? recent.at(-1) : null;
  return before?.verb ?? null;
}

function providerDisplayName(id) {
  const p = state.providers.find(p => p.id === id);
  return (p?.displayName ?? id ?? "").toUpperCase();
}

function renderMobileHeldMeta(row) {
  const verb = heldAtVerb(row);
  const detail = state.details.get(row.id);
  const runNum = detail?.runs?.length;
  const parts = [];
  if (verb) parts.push("HELD AT " + verb);
  else parts.push("HELD");
  if (row.providerId) parts.push(providerDisplayName(row.providerId));
  if (runNum) parts.push("RUN " + runNum);
  return el("div", { class: "m-dmeta", text: parts.join(" · ") });
}

// WHAT IT WAS DOING / the WORKING detail's LATEST — the same recent activity
// units the desktop ACTIVITY band shows, in a single mobile-width column
// (the two-column band grid is desktop-only — see the handoff's "NOT ON
// MOBILE"). The "N earlier events" line is informational, matching the
// desktop band's own meta text: neither surface has data beyond the last 5.
function renderMobileActivityBox(row, heading, first) {
  const a = row.activitySection;
  if (!a?.recent?.length) return null;
  return el("div", { class: "m-dsection" + (first ? " first" : "") }, [
    el("div", { class: "m-dsection-k strong", text: heading }),
    ...a.recent.map(unit =>
      el("div", { class: "m-devent" }, [
        el("span", { class: "m-devent-verb", text: unit.verb }),
        el("span", { class: "m-devent-arg", text: unit.arg }),
        el("span", { class: "m-devent-t", text: fmtDuration(unit.t) })
      ])
    ),
    a.earlier ? el("div", { class: "m-disclosure", text: a.earlier + " earlier events ›" }) : null
  ]);
}

function renderMobileFilesBox(row, first) {
  const f = row.filesSection;
  if (!f) return null;
  return el("div", { class: "m-dsection" + (first ? " first" : "") }, [
    el("div", { class: "m-dsection-k", text: "FILES · " + f.paths.length + (f.paths.length === 1 ? " TOUCHED" : " TOUCHED") }),
    ...f.paths.map(path => el("div", { class: "m-dfile" }, [el("span", { class: "m-dfile-path", text: path })]))
  ]);
}

function renderMobileCommandsBox(row, first) {
  const c = row.commandsSection;
  if (!c) return null;
  return el("div", { class: "m-dsection" + (first ? " first" : "") }, [
    el("div", { class: "m-dsection-k", text: "COMMANDS" }),
    ...c.commands.map(cmd => el("div", { class: "m-dfile" }, [el("code", { class: "command-code", text: cmd })]))
  ]);
}

function renderMobileResult(row, detail) {
  const snapshot = state.tasks.find(task => task.id === row.id);
  const current = state.remote && snapshot?.result ? { ...detail, result: snapshot.result } : detail;
  return el("div", {}, [readingContent(row, current), fullReport(row, current)]);
}

// THIS TASK SO FAR — a multi-run Task's own history as lines, each earlier
// run opening its own result/files/trace on tap (reuses the same
// selectRun/renderRunPanel the desktop RUNS strip uses). Side-by-side
// comparison stays on the desktop; the phone opens one run at a time.
function renderMobileRunHistory(row, detail, accent) {
  if (!detail?.runs || detail.runs.length < 2) return null;
  const providerNames = {};
  for (const p of state.providers) providerNames[p.id] = p.displayName;
  const runs = projectRuns(detail.runs, { providers: providerNames });
  const taskId = row.id;
  const events = state.eventsByTask.get(taskId) ?? [];
  const selected = state.runSelection.filter(s => s.taskId === taskId);

  const items = runs.map(run => {
    // The run already shown at the top of this screen (working or held on
    // this ask) is never also a clickable history entry — it has nothing to
    // add that isn't already on screen.
    const isNow = run.run === runs.at(-1).run && (row.running || row.halted);
    const isSelected = selected.some(s => s.run === run.run);
    const head = el(
      "div",
      { class: "m-drun-head", onClick: isNow ? null : () => selectRun(taskId, run.run) },
      [
        el("span", { class: "m-drun-num" + (isNow ? " now" : ""), text: run.num }),
        el("span", { class: "m-drun-provider" + (isNow ? " now" : ""), text: run.provider }),
        el("span", { class: "m-drun-t", text: run.duration ?? "—" }),
        el("span", { class: "m-drun-state" + (isNow ? " now" : ""), style: { color: run.stateColor }, text: isNow ? "NOW" : run.state })
      ]
    );
    const note = isNow
      ? null
      : el("div", {
          class: "m-drun-note",
          text: run.error || (run.state === "READY" ? "completed · " + (run.duration ?? "") : run.state.toLowerCase())
        });
    const panel = !isNow && isSelected ? el("div", { class: "m-drun-panel" }, [renderRunPanel(taskId, run, events, accent)]) : null;
    return el("div", { class: "m-drun" }, [head, note, panel].filter(Boolean));
  });

  return el("div", { class: "m-dsection" }, [el("div", { class: "m-dsection-k strong", text: "THIS TASK SO FAR" }), ...items]);
}

function renderMobileDecisionContent(row) {
  const provider = state.providers.find(p => p.id === row.providerId);
  const resumable = provider?.capabilities?.supportsResume === true;
  const value = state.answers.get(row.id) ?? "";
  const textarea = el("textarea", {
    class: "m-danswer",
    rows: 3,
    placeholder: "your answer…",
    "data-focus-key": "m-answer-" + row.id
  });
  textarea.value = value;
  // ANSWER & CONTINUE / SAVE ONLY live in the fixed bottom bar, a sibling
  // subtree built separately (renderMobileActionBar) — toggle them by the
  // marker they share rather than threading a callback through both.
  textarea.addEventListener("input", () => {
    state.answers.set(row.id, textarea.value);
    const has = textarea.value.trim().length > 0;
    document.querySelectorAll("[data-mobile-answer-gate]").forEach(btn => {
      btn.disabled = (state.remote && !state.macOnline) || !has;
    });
  });

  return el("div", {}, [
    row.permQuestionHeading ? el("div", { class: "m-dquestion" }, [renderDecisionQuestion(row)]) : null,
    !resumable
      ? el("div", {
          class: "m-dlimit",
          text:
            (provider?.displayName ?? "This provider") +
            " cannot resume sessions — continuing starts a new run with your saved answer."
        })
      : null,
    textarea,
    el("div", { class: "m-danswer-note", text: "Your answer is recorded on the Task, so it survives this run and every run after it." })
  ]);
}

// One content order for every status: the Task's identity, then what it is
// doing or what it produced, then the operational detail on demand. Each
// piece gates itself to null when the status does not carry it — the same
// §10 discipline the desktop ledger already follows.
function renderNextHarness(row) {
  if (row.running || row.halted) return null;
  const current = state.tasks.find(t => t.id === row.id);
  const select = el("select", { "aria-label": "Harness for next run", class: "composer-provider", "data-focus-key": "next-harness-" + row.id },
    state.providers.map(p => el("option", { value: p.id, text: p.displayName ?? p.id, disabled: p.available ? undefined : true })));
  select.value = nextProviders.get(row.id) ?? current?.execution?.provider ?? current?.provider ?? "";
  select.addEventListener("change", () => nextProviders.set(row.id, select.value));
  return el("div", { class: "m-dsection" }, [el("label", { text: "NEXT RUN HARNESS · saved notes reach the next run" }), select]);
}

function renderMobileDetailContent(row, detail, accent, frozen) {
  row = mobilePermissionRow(row);
  const parts = [];

  const stateCls = row.halted ? "blue" : row.done ? "dim" : "";
  const stateLabel = row.halted ? row.stateLabel + (row.permType === "decision" ? " · DECISION" : " · PERMISSION") : row.stateLabel;
  parts.push(
    el("div", { class: "m-dtitle-row" }, [
      el("span", { class: "m-dstate " + stateCls, text: stateLabel }),
      elapsedClock(row, "m-dt")
    ])
  );
  parts.push(el("h1", { class: "m-dtitle" }, inlineEls(parseInline(row.title))));
  // The user's own words, under the derived heading — the same component the
  // desktop detail uses, and the reason a long brief is never lost on the
  // phone (the relay carries it in full; see src/relay/project.mjs).
  if (!row.ready && !row.done) parts.push(renderBrief(row));
  if ((detail?.checkout?.mode ?? detail?.workspaceMode) === "isolated") parts.push(el("div", { class: "checkout-notice" }, inlineEls(parseInline("Result lives in an isolated checkout on this host. Review `2f changes` before `2f apply` transfers it to the original workspace."))));

  if (row.trace) {
    parts.push(el("div", { class: "m-dtrace-wrap" }, [renderTrack(row, accent)]));
  }

  if (row.halted) {
    parts.push(renderMobileHeldMeta(row));
    if (row.permScopeNotice) parts.push(el("div", { class: "m-dlimit", text: "INCOMPLETE SCOPE — " + row.permScopeNotice }));
    if (row.permType !== "decision" && row.permOptions.length) parts.push(el("div", { class: "m-dlimit", text: "Permission choices: " + row.permOptions.map(o => o.name + " (" + o.kind + ")").join(" · ") }));
    if (row.permType === "decision") {
      parts.push(renderMobileDecisionContent(row));
    } else {
      parts.push(
        row.permLive
          ? el("div", { class: "m-dmeta", style: { marginTop: "20px" }, text: "agent requested permission" })
          : null
      );
      if (row.permPath) {
        parts.push(
          el("div", { class: "m-dsection first" }, [
            el("div", { class: "m-dresult", style: { marginTop: 0, color: "#5c6771" }, text: "permission target" }),
            el("div", { class: "m-dtitle", style: { fontSize: "1.0625rem", marginTop: "8px" }, text: row.permPath }),
            row.permWhy ? el("div", { class: "m-dlimit", text: row.permWhy }) : null
          ])
        );
      }
    }
    parts.push(renderMobileActivityBox(row, "WHAT IT WAS DOING", !row.permPath && row.permType !== "decision"));
    parts.push(renderMobileRunHistory(row, detail, accent));
  } else if (row.running) {
    if (row.coarse) {
      parts.push(el("div", { class: "m-dmeta", style: { marginTop: "16px" }, text: "process alive" }));
      parts.push(
        el("div", {
          class: "m-dmeta",
          text: providerDisplayName(row.providerId) + (row.note ? " · " + row.note : "")
        })
      );
    } else {
      const last = row.activitySection?.recent?.at(-1);
      if (last) parts.push(el("div", { class: "m-dmeta", style: { marginTop: "16px", fontSize: ".875rem", letterSpacing: "-.008em", color: COLORS.ink }, text: last.verb + " · " + last.arg }));
      const total = (row.activitySection?.earlier ?? 0) + (row.activitySection?.recent?.length ?? 0);
      parts.push(el("div", { class: "m-dmeta", text: providerDisplayName(row.providerId) + (total ? " · " + total + " EVENTS" : "") }));
    }
    parts.push(renderMobileActivityBox(row, "LATEST", true));
    parts.push(renderMobileFilesBox(row, !row.activitySection?.recent?.length));
    parts.push(renderMobileCommandsBox(row));
    parts.push(renderMobileRunHistory(row, detail, accent));
  } else if (row.ready) {
    parts.push(el("div", { class: "m-dsection first" }, [renderMobileResult(row, detail)]));
    if (row.briefBody || row.briefTruncated) parts.push(disclosure("mobile-request-" + row.id, "Original request", [renderBrief(row)]));
    parts.push(renderMobileFilesBox(row));
    parts.push(renderMobileCommandsBox(row));
    // PROVENANCE / BEFORE THE STOP: renderProvenance already labels itself
    // (the same desktop component); an empty trace (nothing happened before
    // the stop) is silence, not an empty box — matching "no empty or
    // not-reported state to render".
    if (row.provenance?.total > 0) {
      parts.push(el("div", { class: "m-dsection" }, [renderProvenance(row, accent)]));
    }
    parts.push(renderMobileRunHistory(row, detail, accent));
  } else if (row.failed && row.failureKind === "auth") {
    // §01: the same generic copy the desktop failure band shows — which
    // provider, where to fix it, what survives, how to continue — instead
    // of the raw vendor text standing in as the whole story.
    const copy = row.failureCopy;
    const said = (row.failureProviderName || "the provider").toUpperCase() + " SAID";
    parts.push(
      el("div", { class: "m-dsection first" }, [
        el("div", { class: "m-dsection-k strong", text: "AUTHENTICATION" }),
        el("div", { class: "m-dmeta", style: { marginTop: "10px", fontSize: ".875rem", color: COLORS.ink }, text: copy.sentence }),
        copy.hintLabel
          ? el("div", { class: "m-dmeta", style: { marginTop: "10px", fontSize: "var(--text-label)", letterSpacing: ".14em", color: COLORS.muted }, text: copy.hintLabel })
          : null,
        copy.hint ? el("div", { class: "m-dpre", style: { marginTop: "6px" }, text: copy.hint }) : null,
        el("div", { class: "m-dmeta", style: { marginTop: "12px", fontSize: ".8125rem" }, text: copy.instruction })
      ].filter(Boolean))
    );
    parts.push(
      el("div", { class: "m-dsection" }, [
        el("div", { class: "m-dsection-k strong", text: said }),
        el("div", { class: "m-dpre", text: row.error || "Execution failed" })
      ])
    );
    parts.push(renderMobileFilesBox(row));
    if (row.provenance?.total > 0) {
      parts.push(el("div", { class: "m-dsection" }, [renderProvenance(row, accent)]));
    }
    parts.push(renderMobileRunHistory(row, detail, accent));
  } else if (row.failed) {
    parts.push(el("div", { class: "m-dmeta", style: { marginTop: "14px", fontSize: ".8125rem" }, text: "Run stopped. The Task is still open — nothing was reverted." }));
    parts.push(
      el("div", { class: "m-dsection first" }, [
        el("div", { class: "m-dsection-k strong", text: "STOPPED AT" }),
        el("div", { class: "m-dpre", text: row.error || "Execution failed" })
      ])
    );
    parts.push(renderMobileFilesBox(row));
    // PROVENANCE / BEFORE THE STOP: renderProvenance already labels itself
    // (the same desktop component); an empty trace (nothing happened before
    // the stop) is silence, not an empty box — matching "no empty or
    // not-reported state to render".
    if (row.provenance?.total > 0) {
      parts.push(el("div", { class: "m-dsection" }, [renderProvenance(row, accent)]));
    }
    parts.push(renderMobileRunHistory(row, detail, accent));
  } else if (row.done) {
    parts.push(el("div", { class: "m-dsection first" }, [renderMobileResult(row, detail)]));
    if (row.briefBody || row.briefTruncated) parts.push(disclosure("mobile-request-" + row.id, "Original request", [renderBrief(row)]));
  }

  parts.push(renderNextHarness(row));
  return parts.filter(Boolean);
}

// Every detail screen ends in a fixed bar: one 52px primary, one secondary.
// Reading scrolls; deciding never does.
function renderMobileActionBar(row, frozen) {
  const bar = buildMobileActionBar(row);
  if (frozen) for (const control of bar.querySelectorAll("button")) control.disabled = true;
  return bar;
}

function buildMobileActionBar(row) {
  row = mobilePermissionRow(row);
  const raw = state.tasks.find(t => t.id === row.id);
  if (row.done && (raw?.runs?.at(-1)?.outcome === "working" || raw?.runs?.at(-1)?.blockedOn?.live))
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-hint", text: "Task closed; execution remains active." }), cancelButton(row.id)]);
  if (row.halted && row.permType !== "decision") {
    const allowBtn = el("button", { class: "m-abar-btn m-abar-primary", text: "Allow", disabled: !row.permAllowable ? true : undefined });
    allowBtn.addEventListener("click", () => {
      allowBtn.disabled = true;
      allow(row.id, row.permDecisionId);
    });
    const rejectBtn = el("button", { class: "m-abar-btn m-abar-secondary", text: "Reject", disabled: !row.permRejectable ? true : undefined });
    rejectBtn.addEventListener("click", () => {
      rejectBtn.disabled = true;
      reject(row.id, row.permDecisionId);
    });
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-row" }, [allowBtn, rejectBtn]),
      el("div", { class: "m-abar-row" }, [cancelButton(row.id)])]);
  }
  if (row.halted && row.permType === "decision") {
    const value = (state.answers.get(row.id) ?? "").trim();
    const continueBtn = el("button", {
      class: "m-abar-btn m-abar-primary",
      text: "Answer & continue",
      "data-mobile-answer-gate": true,
      disabled: !value ? true : undefined
    });
    continueBtn.addEventListener("click", () => {
      continueBtn.disabled = true;
      answerAndContinue(row.id).finally(() => render());
    });
    const saveBtn = el("button", {
      class: "m-abar-btn m-abar-secondary quiet",
      text: "Save only",
      "data-mobile-answer-gate": true,
      disabled: !value ? true : undefined
    });
    saveBtn.addEventListener("click", () => {
      saveBtn.disabled = true;
      answerDecision(row.id).finally(() => render());
    });
    return el("div", { class: "m-abar" }, [
      el("div", { class: "m-abar-row" }, [continueBtn, saveBtn]),
      el("div", { class: "m-abar-hint", text: "a decision is not resumable in place — continuing starts a new run of this Task with your answer in context" })
    ]);
  }
  if (row.running) {
    const btn = el("button", { class: "m-abar-btn m-abar-single", style: { flex: "1" }, text: "Add a constraint" });
    btn.addEventListener("click", () => openCorrection(row.id));
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-row" }, [btn, cancelButton(row.id)])]);
  }
  if (row.ready) {
    const acceptBtn = el("button", { class: "m-abar-btn m-abar-primary", text: "Accept" });
    acceptBtn.addEventListener("click", () => {
      acceptBtn.disabled = true;
      accept(row.id).finally(() => render());
    });
    const correctBtn = el("button", { class: "m-abar-btn m-abar-secondary", "data-focus-key": "correct-" + row.id, text: "Correct" });
    correctBtn.addEventListener("click", () => { if (mobile.screen !== "detail") openMobileDetail(row.id); openCorrection(row.id); });
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-row" }, [acceptBtn, correctBtn])]);
  }
  if (row.failed && row.failureKind === "auth") {
    // §01: RETRY, not RUN AGAIN/CORRECT — the intent hasn't changed, there is
    // nothing to correct, only the provider's own sign-in needs fixing
    // outside 0x2F. CLOSE replaces CORRECT: the same rerun action, honest
    // labels.
    const retryBtn = el("button", { class: "m-abar-btn m-abar-primary", text: "Retry" });
    retryBtn.addEventListener("click", () => {
      retryBtn.disabled = true;
      sendBack(row.id).finally(() => render());
    });
    const closeBtn = el("button", {
      class: "m-abar-btn m-abar-secondary", text: "Close",
      title: "Move to DONE without cancelling the provider",
      "aria-label": "Close task without cancelling the provider"
    });
    closeBtn.addEventListener("click", () => {
      closeBtn.disabled = true;
      close(row.id).finally(() => render());
    });
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-row" }, [retryBtn, closeBtn])]);
  }
  if (row.failed) {
    const runBtn = el("button", { class: "m-abar-btn m-abar-primary", text: "Run again" });
    runBtn.addEventListener("click", () => {
      runBtn.disabled = true;
      sendBack(row.id).finally(() => render());
    });
    const correctBtn = el("button", { class: "m-abar-btn m-abar-secondary", text: "Correct" });
    correctBtn.addEventListener("click", () => openCorrection(row.id));
    return el("div", { class: "m-abar" }, [el("div", { class: "m-abar-row" }, [runBtn, correctBtn])]);
  }
  return null;
}

// CORRECTION / ADD A CONSTRAINT: one field, one button. The sheet's own
// sentence is the whole mental model — the note sticks to the Task, and (for
// READY/FAILED) a new run continues it. A WORKING task saves it for a later
// run; it is not delivered into the current provider session.
function renderMobileCorrectionSheet(row, frozen) {
  if (mobile.correctionId !== row.id) return null;
  const sheetKey = [row.id, row.status, frozen].join("-");
  const mounted = document.querySelector('[data-correction-sheet="' + sheetKey + '"]');
  if (mounted) return mounted;
  const rerunable = row.ready || row.failed;
  const saved = noteInputs.get(row.id) ?? "";
  const textarea = el("textarea", {
    class: "m-sheet-input", "aria-label": rerunable ? "Correction" : "Constraint",
    rows: 3,
    placeholder: rerunable ? "the approach is right, but…" : "a constraint for the next run…",
    "data-focus-key": "m-correction-" + row.id
  });
  textarea.value = saved;
  const submitBtn = el("button", {
    class: "m-abar-btn m-abar-primary",
    text: rerunable ? "Send back" : "Save",
    disabled: frozen || !saved.trim() ? true : undefined
  });
  textarea.addEventListener("input", () => {
    noteInputs.set(row.id, textarea.value);
    submitBtn.disabled = frozen || textarea.value.trim().length === 0;
  });
  submitBtn.addEventListener("click", () => {
    submitBtn.disabled = true;
    submitCorrection(row.id, { rerun: rerunable }).finally(() => render());
  });
  const acts = [submitBtn];
  if (rerunable) {
    const saveOnlyBtn = el("button", { class: "m-abar-btn m-abar-secondary quiet", text: "Save only", disabled: frozen ? true : undefined });
    saveOnlyBtn.addEventListener("click", () => {
      saveOnlyBtn.disabled = true;
      submitCorrection(row.id, { rerun: false }).finally(() => render());
    });
    acts.push(saveOnlyBtn);
  }

  return el("div", { "data-correction-sheet": sheetKey }, [
    el("div", { class: "m-sheet-overlay", onClick: closeCorrection }),
    el("div", { class: "m-sheet" }, [
      el("div", { class: "m-sheet-head" }, [
        el("span", { class: "m-sheet-kind", text: rerunable ? "Correction" : "Constraint" }),
        el("button", { type: "button", class: "m-sheet-cancel", "data-focus-key": "cancel-correction", onClick: closeCorrection, text: "Cancel" })
      ]),
      textarea,
      el("div", {
        class: "m-sheet-note",
        text: rerunable
          ? "Kept on the Task, not on this run. The next run starts from the same task with the correction in context."
          : "Saved for the next run. The current run does not receive this note."
      }),
      el("div", { class: "m-sheet-acts" }, acts)
    ])
  ]);
}

function renderMobileDetail(ledger, accent, frozen) {
  const row = ledger.rows.find(r => r.id === mobile.detailId);
  if (!row) return null;
  const detail = state.details?.get(row.id) ?? null;
  const mounted = document.querySelector('.m-detail[data-mobile-task="' + row.id + '"]');

  const entering = !mobile.closing && mobileDetailMounted !== row.id;
  mobileDetailMounted = row.id;

  const content = renderMobileDetailContent(row, detail, accent, frozen);

  const stickyStrip = mounted?.querySelector(".m-sticky") ?? el("div", { class: "m-sticky" });
  replaceChildrenKeepingConnected(stickyStrip, [
    el("div", { class: "m-sticky-inner" }, [
      el("span", { class: "m-sticky-state", text: row.stateLabel }),
      el("span", { class: "m-sticky-title", text: row.title }),
      elapsedClock(row, "m-sticky-t")
    ])
  ]);

  // Keep the scrolling element connected across live snapshots. Replacing
  // it interrupts iOS momentum and briefly resets its sticky identity strip.
  const dcontent = mounted?.querySelector(".m-dcontent") ?? el("div", { class: "m-dcontent", "data-reader-scroll": "mobile-result-" + row.id });
  replaceChildrenKeepingConnected(dcontent, [stickyStrip, ...content]);
  const panel = mounted ?? el("div", {
    "data-mobile-task": row.id,
    onAnimationEnd: event => {
      if (event.target === event.currentTarget) event.currentTarget.classList.remove("m-detail-enter");
    }
  });
  panel.className =
        "m-detail" +
        (row.halted ? " blue" : "") +
        ((entering || mounted?.classList.contains("m-detail-enter")) ? " m-detail-enter" : "") +
        (mobile.closing ? " m-detail-exit" : "");
  replaceChildrenKeepingConnected(panel,
    [
      renderMobileOfflineBar(),
      renderMobileDetailToolbar(row, ledger, frozen),
      dcontent,
      renderMobileActionBar(row, frozen),
      renderMobileCorrectionSheet(row, frozen)
    ].filter(Boolean)
  );
  return panel;
}

// --- mobile root -------------------------------------------------------------

let mobileOverviewScroll = 0;
let mobileDetailScroll = new Map(); // task id -> scrollTop, so re-opening a screen mid-render keeps its position

function renderMobile() {
  const restoreFocus = keepFocus();
  const restoreReaders = keepReaderPositions();
  const shell = document.getElementById("shell");
  shell.className = "mobile";
  const frozen = !navigator.onLine || (state.remote ? !state.macOnline || !state.connected : state.loaded && !state.connected);
  const now = frozen && mobile.offlineSince ? mobile.offlineSince : Date.now();
  const ledger = currentLedger(now);

  const prevScroll = document.querySelector(".m-scroll");
  if (prevScroll) mobileOverviewScroll = prevScroll.scrollTop;
  const prevDcontent = document.querySelector(".m-dcontent");
  if (prevDcontent && mobile.detailId !== null) mobileDetailScroll.set(mobile.detailId, prevDcontent.scrollTop);

  // The Overview stays mounted underneath a pushed Task Detail — "the list
  // holds still underneath" — Task Detail is simply layered over it via
  // position:absolute (see .m-detail).
  if (!composerNode) composerNode = buildComposer();
  if (mobile.showComposer) {
    syncComposerFn?.();
    for (const control of composerNode.querySelectorAll("button, select, textarea")) {
      control.disabled = frozen || ((control === startButton || control === refineButton) && control.disabled);
    }
  }
  const overview = prevScroll ?? el("div", { class: "m-scroll" });
  const composerSection = mobile.showComposer
    ? (overview.querySelector(".m-new-work") ?? el("div", { class: "m-new-work" }, [composerNode]))
    : null;
  replaceChildrenKeepingConnected(overview, [composerSection, renderMobileOverview(ledger, frozen)]);
  const overviewToolbar = renderMobileOverviewToolbar(ledger, frozen);
  const detail = mobile.detailId !== null ? renderMobileDetail(ledger, COLORS.accent, frozen) : null;
  const bar = renderMobileBar(frozen);
  overview.toggleAttribute("inert", Boolean(detail));
  if (detail) {
    // The overview stays visually still beneath the pushed screen, but must
    // not remain in the keyboard or screen-reader navigation order.
    for (const node of [bar, overviewToolbar, overview]) node.setAttribute("inert", "");
  }

  const app = shell.querySelector(".m-app") ?? el("div", { class: "m-app" });
  replaceChildrenKeepingConnected(app, [
      detail ? null : renderMobileOfflineBar(),
      bar,
      overviewToolbar,
      overview,
      detail ? null : renderMobileGlance(ledger, frozen),
      detail,
      state.flash ? el("div", { class: "flash", text: state.flash }) : null
    ]);
  replaceChildrenKeepingConnected(shell, [app]);

  const scrollEl = document.querySelector(".m-scroll");
  if (scrollEl && scrollEl.scrollTop !== mobileOverviewScroll) scrollEl.scrollTop = mobileOverviewScroll;
  const dcontentEl = document.querySelector(".m-dcontent");
  if (dcontentEl && mobile.detailId !== null) {
    const top = mobileDetailScroll.get(mobile.detailId) ?? 0;
    if (dcontentEl.scrollTop !== top) dcontentEl.scrollTop = top;
    wireMobileStickyDetail(dcontentEl);
  }
  restoreReaders();
  restoreFocus();
}

// The sticky identity strip is the only sticky element inside the scroller.
// Its fixed box overlays the content without changing flow geometry. Showing
// it must not move the title used to decide whether it should be shown.
const mobileStickyScrollers = new WeakSet();
function wireMobileStickyDetail(scrollEl) {
  function update() {
    const sticky = scrollEl.querySelector(".m-sticky");
    const title = scrollEl.querySelector(".m-dtitle");
    if (!sticky || !title) return;
    const hidden = title.getBoundingClientRect().bottom <= scrollEl.getBoundingClientRect().top + 4;
    sticky.classList.toggle("shown", hidden);
  }
  if (!mobileStickyScrollers.has(scrollEl)) {
    scrollEl.addEventListener("scroll", update, { passive: true });
    mobileStickyScrollers.add(scrollEl);
  }
  update();
}

function onViewportResize() {
  // Safari emits height-only resize events as its address bar or keyboard
  // moves. CSS handles that viewport change without rebuilding the reader.
  const width = window.innerWidth;
  if (width === state.width) return;
  state.width = width;
  render();
}

// Back is an edge swipe (from the left 24px) or the ‹ ALL WORK line. This is
// a lightweight gesture detector, not a live-follow-the-finger drag: it
// fires the same closeMobileDetail() the nav line calls once the swipe
// clears a distance-and-directness threshold.
let mobileEdgeSwipe = null;
window.addEventListener("pointerdown", event => {
  if (!isMobileWidth() || mobile.screen !== "detail" || event.pointerType === "mouse") return;
  if (event.clientX > 24) return;
  mobileEdgeSwipe = { x: event.clientX, y: event.clientY };
});
window.addEventListener("pointerup", event => {
  if (!mobileEdgeSwipe) return;
  const dx = event.clientX - mobileEdgeSwipe.x;
  const dy = Math.abs(event.clientY - mobileEdgeSwipe.y);
  mobileEdgeSwipe = null;
  if (dx > 60 && dy < 60) closeMobileDetail();
});

// --- boot ------------------------------------------------------------------

let composing = false;
document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { composing = false; queueMicrotask(render); });
window.addEventListener("offline", () => {
  localEventSource?.close();
  localEventSource = null;
  state.connected = false;
  if (state.remote) state.macOnline = false;
  render();
});
window.addEventListener("online", () => {
  checkStatus();
  if (!remoteClient) connect();
});
window.addEventListener("keydown", onKeyDown);
window.addEventListener("resize", onViewportResize);
// Prime audio after the first real interaction (autoplay policy): a context
// starts suspended until the page has user activation, and only after that
// can background-tab signals sound.
window.addEventListener("pointerdown", () => slash.unlock(), { once: true });
window.addEventListener("keydown", () => slash.unlock(), { once: true });

function elapsedClock(row, className, prefix = "") {
  return el("span", { class: className, "data-clock-origin": row.clockOrigin, "data-clock-prefix": prefix, text: prefix + row.elapsed });
}

// Only clocks and coarse live traces change between events. Keep readers,
// controls and text selections mounted while someone is using the page.
function updateClocks() {
  if (!state.connected || (state.remote && !state.macOnline)) {
    for (const node of document.querySelectorAll("[data-offline-clock]")) {
      const label = hostOfflineLabel();
      if (node.textContent !== label) node.textContent = label;
    }
    return;
  }
  const now = Date.now();
  for (const node of document.querySelectorAll("[data-clock-origin]")) {
    const text = node.dataset.clockPrefix + fmtDuration((now - Number(node.dataset.clockOrigin)) / 1000);
    if (node.textContent !== text) node.textContent = text;
  }
  for (const node of document.querySelectorAll("[data-live-trace]")) tracePainters.get(node)?.(node.clientWidth);
}
setInterval(updateClocks, 1000);

render();
// Remote mode (the relay serves this page) polls /api/status so the Mac's
// presence is live: HOST OFFLINE banner + disabled actions while it is gone.
checkStatus().then(() => {
  if (state.remote) setInterval(checkStatus, 4000);
});
loadAll()
  .then(() => connect())
  .catch(error => {
    state.loadError = error.message;
    render();
    connect();
  });
loadProviders();

// Closing the panel is presentation-only; never forward the click as a task action.
document.addEventListener("pointerdown", event => {
  if (state.appearanceOpen && !event.target.closest(".appearance-settings")) {
    state.appearanceOpen = null;
    document.querySelectorAll(".appearance-settings[open]").forEach(panel => { panel.open = false; });
  }
});
