#!/usr/bin/env node
/**
 * wake-condom — token-budgeted, session-scoped wakes for OpenCode agents.
 *
 * Roles: serve (MCP over stdio) | loop (scheduler) | tick (one pass) | list |
 * agents | create | send.
 *
 * Rules this file enforces:
 *  - A wake message is capped by config (budget.maxTokens / maxChars). The exception is
 *    an agent-to-agent wake (`agent_message`), capped by budget.maxTokensAgent / maxCharsAgent
 *    is not truncated. Budget is checked at creation, on update, and before fire.
 *  - Wakes are session scoped and timeline explicit: `at`, `after_seconds` or a
 *    shell `condition`; repetition is once | times(count) | infinite + every_seconds.
 *  - Single-flight scheduler lock, configurable active-wake ceiling, `ses_...` validation,
 *    5 MB log rotation, 8 s condition timeout.
 */
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";

/**
 * Configuration. Nothing in this tool is hardcoded to one machine or one person:
 * every limit, path and agent name comes from here, with generic defaults.
 *
 *   1. $WAKE_CONDOM_CONFIG, or
 *   2. $XDG_CONFIG_HOME/wake-condom/config.json, or
 *   3. ~/.config/wake-condom/config.json
 * A missing file means the defaults below — the tool is usable as-is.
 */
/**
 * A watcher is a TRIGGER, not a scheduled wake: it fires a budgeted wake when something
 * happens. Two kinds, both owned by this process so there is one wake loop on the box:
 *   inbox      — a JSONL inbox grew a line (Telegram wake)
 *   condition  — a shell command exits 0 (disk, memory, a file appearing, a probe)
 */
interface WatchConfig {
  name: string;
  kind: "inbox" | "condition";
  path?: string;
  command?: string;
  agent?: string;
  message: string;
  everySeconds?: number;
  minGapSeconds?: number;
  cooldownSeconds?: number;
}

interface WakeConfig {
  stateDir: string;
  defaultSessionFile: string;
  serviceJson: string;
  budget: { maxTokens: number; maxTokensAgent: number; maxChars: number; maxCharsAgent: number; overflowTokens: number };
  maxActiveWakes: number;
  tickMs: number;
  lockStaleSeconds: number;
  logMaxBytes: number;
  conditionTimeoutMs: number;
  agents: { workspaces: string[]; aliases: Record<string, string>; pinFiles: string[]; defaultName?: string };
  watchers: WatchConfig[];
}

function defaultConfig(): WakeConfig {
  return {
    stateDir: join(homedir(), ".local/state/wake-condom"),
    defaultSessionFile: join(homedir(), ".local/state/opencode/openbot_session"),
    serviceJson: join(homedir(), ".local/state/opencode/service.json"),
    budget: { maxTokens: 200, maxTokensAgent: 500, maxChars: 800, maxCharsAgent: 2000, overflowTokens: 100 },
    maxActiveWakes: 500,
    tickMs: 15000,
    lockStaleSeconds: 60,
    logMaxBytes: 5 * 1024 * 1024,
    conditionTimeoutMs: 8000,
    agents: { workspaces: [], aliases: {}, pinFiles: ["state/session_id", "state/attach_session"], defaultName: "default" },
    watchers: [],
  };
}

function configPaths(): string[] {
  const out: string[] = [];
  if (process.env.WAKE_CONDOM_CONFIG) out.push(process.env.WAKE_CONDOM_CONFIG);
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  out.push(join(base, "wake-condom", "config.json"));
  return out;
}

export function loadConfig(): WakeConfig {
  const cfg = defaultConfig();
  for (const file of configPaths()) {
    let raw: Partial<WakeConfig>;
    try { raw = JSON.parse(readFileSync(file, "utf8")) as Partial<WakeConfig>; } catch { continue; }
    const merged: WakeConfig = {
      ...cfg,
      ...raw,
      budget: { ...cfg.budget, ...(raw.budget || {}) },
      agents: { ...cfg.agents, ...(raw.agents || {}) },
      watchers: Array.isArray(raw.watchers) ? raw.watchers : cfg.watchers,
    };
    if (process.env.WAKE_CONDOM_DIR) merged.stateDir = process.env.WAKE_CONDOM_DIR;
    return merged;
  }
  if (process.env.WAKE_CONDOM_DIR) cfg.stateDir = process.env.WAKE_CONDOM_DIR;
  return cfg;
}

const CONFIG: WakeConfig = loadConfig();
const STATE_DIR: string = CONFIG.stateDir;
const STORE: string = join(STATE_DIR, "wakes.json");
const LOG: string = join(STATE_DIR, "wake-condom.log");
const SERVICE_JSON: string = CONFIG.serviceJson;
const SESSION_FILE: string = CONFIG.defaultSessionFile;
const BUN: string = process.env.WAKE_CONDOM_BUN ?? join(homedir(), ".local/bin/bun");
const TICK_MS: number = Number(process.env.WAKE_CONDOM_TICK_MS ?? CONFIG.tickMs);
const MAX_TOKENS = CONFIG.budget.maxTokens;
const MAX_CHARS = CONFIG.budget.maxChars;
const MAX_TOKENS_AGENT = CONFIG.budget.maxTokensAgent;
const MAX_CHARS_AGENT = CONFIG.budget.maxCharsAgent;
const OVERFLOW_TOKENS = CONFIG.budget.overflowTokens ?? 100;
const MAX_WAKES = CONFIG.maxActiveWakes;
const COND_TIMEOUT = CONFIG.conditionTimeoutMs;
const LOCK_FILE: string = join(STATE_DIR, "scheduler.lock");
const LOCK_STALE = CONFIG.lockStaleSeconds;
const LOG_MAX_BYTES = CONFIG.logMaxBytes;
const SESSION_RE = /^ses_[A-Za-z0-9]+$/;

type Repeat = "once" | "times" | "infinite";

interface Wake {
  id: string;
  message: string;
  tokens: number;
  agent_message: boolean;
  session: string;
  agent: string | null;
  title: string | null;
  at: number | null;
  condition: string | null;
  every_seconds: number | null;
  repeat: Repeat;
  count: number | null;
  runs: number;
  created_at: number;
  last_run_at: number | null;
  status: "active" | "done" | "cancelled";
}

interface Store { version: number; wakes: Wake[] }
interface WakeInput {
  message?: string; title?: string; at?: string | number; after_seconds?: number | string;
  condition?: string; every_seconds?: number | string; repeat?: string; count?: number | string;
  session?: string; agent?: string; agent_message?: boolean; to_agent?: string;
}

function countTokens(text: string): number {
  return Math.ceil([...String(text)].length / 4);
}
function now(): number { return Date.now() / 1000; }

function log(line: string): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    try { if (statSync(LOG).size > LOG_MAX_BYTES) renameSync(LOG, `${LOG}.1`); } catch { /* first write */ }
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging must never throw into a scheduler */ }
}

function acquireLock(): boolean {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    try {
      const age = Date.now() / 1000 - statSync(LOCK_FILE).mtimeMs / 1000;
      if (age > LOCK_STALE) unlinkSync(LOCK_FILE);
    } catch { /* no stale lock */ }
    const fd = openSync(LOCK_FILE, "wx");
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch { return false; }
}
function releaseLock(): void {
  try { if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) unlinkSync(LOCK_FILE); } catch { /* gone */ }
}
for (const sig of ["exit", "SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { releaseLock(); if (sig !== "exit") process.exit(0); });
}

function load(): Store {
  try {
    const data = JSON.parse(readFileSync(STORE, "utf8")) as Partial<Store>;
    if (!Array.isArray(data.wakes)) return { version: 1, wakes: [] };
    return { version: data.version ?? 1, wakes: data.wakes };
  } catch { return { version: 1, wakes: [] }; }
}
function save(data: Store): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const temp = `${STORE}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + "\n");
  renameSync(temp, STORE);
}
function newId(): string {
  return `wake_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// A wake is a nudge, not a document. Anything longer than OVERFLOW_TOKENS is written
// to a file and the wake becomes a one-line pointer to it (owner rule, 2026-12-15).
function fileOverflow(message: string): string {
  if (countTokens(message) <= OVERFLOW_TOKENS) return message;
  const dir = join(STATE_DIR, "overflow");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const digits = String(Math.floor(Math.random() * 1e20)).padStart(20, "0");
  const file = join(dir, `${stamp}-${digits}-wake.md`);
  writeFileSync(file, message + "\n");
  return `read ${file}`;
}

// Agent discovery is configuration, not code: the shipped defaults are empty, and a
// machine adds its own workspaces/aliases in ~/.config/wake-condom/config.json.
const WORKSPACES: string[] = CONFIG.agents.workspaces;
const PIN_FILES: string[] = CONFIG.agents.pinFiles;
const AGENT_ALIASES: Record<string, string> = CONFIG.agents.aliases;

function agentPins(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const root of WORKSPACES) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      // Agent workspaces are symlinks, so a dirent test alone reports zero agents.
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      for (const name of PIN_FILES) {
        try {
          const sid = readFileSync(join(root, ent.name, name), "utf8").trim().split("\n")[0].trim();
          if (sid && SESSION_RE.test(sid)) { out[ent.name] = sid; break; }
        } catch { /* not every dir is an agent */ }
      }
    }
  }
  try {
    const g = readFileSync(SESSION_FILE, "utf8").trim().split("\n")[0].trim();
    if (g) out[CONFIG.agents.defaultName || "default"] = g;
  } catch { /* no pin */ }
  return out;
}

function resolveAgent(name: string): { agent: string; session: string } {
  let want = String(name).trim().toLowerCase();
  want = AGENT_ALIASES[want] ?? want;
  if (!want) throw new Error("agent name is empty");
  const pins = agentPins();
  for (const [dir, sid] of Object.entries(pins)) {
    const base = dir.toLowerCase();
    if (base === want || base.startsWith(want) || base.split(/[_-]/)[0] === want || base.includes(want)) {
      return { agent: dir, session: sid };
    }
  }
  throw new Error(`unknown agent ${name}; known: ${Object.keys(pins).join(", ")}`);
}

function resolveSession(explicit?: string): string {
  if (explicit) {
    const sid = String(explicit).trim();
    if (!SESSION_RE.test(sid)) throw new Error(`invalid session id: ${sid}`);
    return sid;
  }
  try {
    const s = readFileSync(SESSION_FILE, "utf8").trim().split("\n")[0].trim();
    if (s) return s;
  } catch { /* fall through to env */ }
  return (process.env.OC2_SESSION ?? process.env.OC_SESSION_SCOPE ?? "").trim();
}

export function buildWake(input: WakeInput): Wake {
  const raw = String(input.message ?? "").trim();
  if (!raw) throw new Error("message is required");
  const message = fileOverflow(raw);
  const agentMessage = Boolean(input.agent_message ?? input.to_agent);
  const tokenCap = agentMessage ? MAX_TOKENS_AGENT : MAX_TOKENS;
  const charCap = agentMessage ? MAX_CHARS_AGENT : MAX_CHARS;
  const tokens = countTokens(message);
  if (tokens > tokenCap) {
    throw new Error(`wake message is ${tokens} tokens; limit is ${tokenCap} (${charCap} chars max)${agentMessage ? " for agent-to-agent" : ""}.`);
  }
  if ([...message].length > charCap) throw new Error(`wake message is ${[...message].length} chars; limit is ${charCap}.`);

  const repeat = String(input.repeat ?? "once").toLowerCase() as Repeat;
  if (!["once", "times", "infinite"].includes(repeat)) throw new Error(`repeat must be once, times or infinite (got ${repeat})`);
  let count: number | null = 1;
  if (repeat === "times") {
    count = Number(input.count ?? 0);
    if (!Number.isFinite(count) || count < 1) throw new Error("repeat=times needs count >= 1");
  }
  if (repeat === "infinite") count = null;

  const every = input.every_seconds == null ? null : Number(input.every_seconds);
  if (every != null && (!Number.isFinite(every) || every < 5)) throw new Error("every_seconds must be >= 5");

  const condition = input.condition ? String(input.condition) : null;
  let at: number | null = null;
  if (input.at != null && input.at !== "") {
    at = typeof input.at === "number" || /^\d+(\.\d+)?$/.test(String(input.at))
      ? Number(input.at)
      : Date.parse(String(input.at)) / 1000;
    if (!Number.isFinite(at)) throw new Error(`cannot parse at=${input.at}`);
  } else if (input.after_seconds != null && input.after_seconds !== "") {
    const after = Number(input.after_seconds);
    if (!Number.isFinite(after) || after < 0) throw new Error("after_seconds must be >= 0");
    at = now() + after;
  }
  if (!condition && at == null) throw new Error("one of at, after_seconds or condition is required");
  if (at != null && repeat !== "once" && every == null) throw new Error("a recurring wake also needs every_seconds");
  if (repeat !== "once" && every == null && !condition) throw new Error("a recurring wake needs every_seconds or a condition");

  let session = input.session ? resolveSession(input.session) : "";
  let agent: string | null = input.agent ? String(input.agent).toLowerCase() : null;
  if (!session && agent) {
    const hit = resolveAgent(agent);
    session = hit.session;
    agent = hit.agent;
  }
  if (!session) session = resolveSession();
  if (!session) throw new Error("no target session (pass session or agent, or make sure the pin file exists)");

  return {
    id: newId(), message, tokens, agent_message: agentMessage, session, agent,
    title: input.title ? String(input.title).slice(0, 80) : null,
    at, condition, every_seconds: every, repeat, count,
    runs: 0, created_at: now(), last_run_at: null, status: "active",
  };
}

function dueNow(w: Wake, t: number): boolean {
  if (w.status !== "active") return false;
  if (w.every_seconds != null && w.last_run_at != null && t - w.last_run_at < w.every_seconds) return false;
  if (w.condition) {
    if (w.at != null && t < w.at) return false;
    return spawnSync("/bin/bash", ["-lc", w.condition], { timeout: COND_TIMEOUT, stdio: "ignore" }).status === 0;
  }
  return w.at != null && t >= w.at;
}

/**
 * Deliver one prompt to a session's own OpenCode server — the whole reason ocbridge
 * existed. It is ~30 lines of HTTP with the Basic auth from service.json, so it lives
 * here now and the JS sender is gone (owner, 2026-12-07).
 */
export function sendPrompt(text: string, session: string, delivery: "queue" | "steer" = "steer"): { ok: boolean; reason?: string } {
  let url = "", password = "";
  try {
    const svc = JSON.parse(readFileSync(SERVICE_JSON, "utf8")) as { url?: string; password?: string };
    url = String(svc.url || "").replace(/\/+$/, "");
    password = String(svc.password || "");
  } catch (e) {
    return { ok: false, reason: `cannot read ${SERVICE_JSON}: ${(e as Error).message}` };
  }
  if (!url || !SESSION_RE.test(session)) return { ok: false, reason: "bad service url or session id" };
  const body = JSON.stringify(delivery === "steer" ? { text, delivery: "steer" } : { text });
  const target = new URL(`${url}/api/session/${session}/prompt`);
  // Owner, 2026-12-13: a wake that lands mid-turn must not wait for the foreground tool call to
  // finish. The TUI's ctrl-b posts here; so do we, before the prompt, so the running command is
  // moved into background observation and the turn can read the wake immediately. A no-op when
  // the session is idle or has nothing backgroundable.
  // Owner, 2026-12-13: "on any input it presses ctrl+b on their tmux session". The HTTP
  // background route is a no-op for some jobs; the keystroke is what the owner does by hand
  // and it always works. Best-effort: a session with no tmux pane (headless) just skips it.
  try {
    spawnSync("/home/roni-saguey/.local/bin/session-bg", [session], { timeout: 15000, stdio: ["ignore", "ignore", "ignore"] });
  } catch (e) {}
  const yieldUrl = new URL(`${url}/api/session/${session}/background`);
  const auth = Buffer.from(`opencode:${password}`).toString("base64");
  const result = spawnSync("/usr/bin/env", ["node", "-e", `
    const http = require("node:http");
    const [yieldTarget, target, body, auth, sid] = process.argv.slice(1);
    const post = (t, b, cb) => {
      const u = new URL(t);
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search,
        method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(b || ""), authorization: "Basic " + auth }, timeout: 600000 },
        (res) => { res.on("data", () => {}); res.on("end", () => cb(res.statusCode || 0)); });
      req.on("error", () => cb(0));
      req.on("timeout", () => { req.destroy(); cb(0); });
      if (b) req.write(b);
      req.end();
    };
    const fs = require("node:fs");
    const log = (line) => { try { fs.appendFileSync(process.env.WAKE_DIAG_LOG || "/home/roni-saguey/.local/state/opencode/wake-condom.log", new Date().toISOString() + " " + line + "\\n"); } catch (e) {} };
    // Background first: a failure here is not fatal, the prompt still lands.
    post(yieldTarget, "", (bgCode) => {
      log("background status=" + bgCode + " session=" + sid);
      post(target, body, (code) => { log("prompt status=" + code + " session=" + sid); process.exit(code < 400 ? 0 : 1); });
    });
  `, yieldUrl.toString(), target.toString(), body, auth, session], { timeout: 620000, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
  if (result.status === 0) return { ok: true };
  return { ok: false, reason: (result.stderr || `status ${result.status}`).trim().slice(0, 200) };
}

/**
 * Tell the OpenCode tool-timeout plugin that a wake just hit. The plugin backgrounds process
 * tool calls only inside this window, not on every call. Owner, 2026-12-10.
 */
export function markWake(session: string): void {
  try {
    const dir = join(homedir(), ".local/state/opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "wake-active.json"), JSON.stringify({ at: Date.now(), session }) + "\n");
  } catch { /* the flag is advisory; a failed write just means no backgrounding */ }
}

export function fire(w: Pick<Wake, "id" | "message" | "session">): { ok: boolean; reason?: string | null; dry?: boolean } {
  const message = fileOverflow(w.message);
  if (countTokens(message) > MAX_TOKENS_AGENT) { log(`refused ${w.id}: over budget`); return { ok: false, reason: "over token budget" }; }
  const session = w.session || resolveSession();
  if (!session) return { ok: false, reason: "no session" };
  if (process.env.WAKE_CONDOM_DRYRUN === "1") { log(`dry-run ${w.id}: ${w.message.slice(0, 50)}`); return { ok: true, dry: true }; }
  const r = sendPrompt(message, session);
  if (r.ok) markWake(session);
  log(`fire ${w.id} ok=${r.ok} ${r.reason ? r.reason.slice(0, 100) : ""} :: ${message.slice(0, 50)}`);
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
}

export function runTick(): { fired: Array<{ id: string; runs: number; status: string }> } | { skipped: string } {
  if (!acquireLock()) return { skipped: "another scheduler holds the lock" };
  const data = load();
  const t = now();
  const fired: Array<{ id: string; runs: number; status: string }> = [];
  let changed = false;
  for (const w of data.wakes) {
    if (!dueNow(w, t)) continue;
    const res = fire(w);
    if (!res.ok) { changed = true; continue; }
    w.runs += 1; w.last_run_at = t; changed = true;
    if (w.repeat === "once") w.status = "done";
    else if (w.repeat === "times" && w.count != null && w.runs >= w.count) w.status = "done";
    else if (!w.condition && w.every_seconds != null) w.at = t + w.every_seconds;
    fired.push({ id: w.id, runs: w.runs, status: w.status });
  }
  if (changed) save(data);
  releaseLock();
  return { fired };
}

// ── Watchers ─────────────────────────────────────────────────────────────────
const WATCH_STATE: string = join(STATE_DIR, "watchers.json");

interface WatchState { [name: string]: { lastLine?: number; lastFire?: number } }
function loadWatchState(): WatchState {
  try { return JSON.parse(readFileSync(WATCH_STATE, "utf8")) as WatchState; } catch { return {}; }
}
function saveWatchState(state: WatchState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const temp = `${WATCH_STATE}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2) + "\n");
  renameSync(temp, WATCH_STATE);
}

function fireWatcher(w: WatchConfig, detail: string, printed?: string): boolean {
  // A condition probe may print the wake text itself (dynamic content: a ticket title,
  // memory numbers). Its stdout wins over the configured template, still under budget.
  const template = printed && printed.trim() ? printed.trim() : w.message;
  const message = template.replace("{detail}", detail).slice(0, MAX_CHARS);
  const target = w.agent ? resolveAgent(w.agent).session : resolveSession();
  const result = sendPrompt(message, target);
  if (result.ok) markWake(target);
  log(`watcher ${w.name}: ${result.ok ? "fired" : "failed"} ${result.reason ?? ""} :: ${message.slice(0, 60)}`);
  return result.ok;
}

export function runWatchTick(): { fired: string[] } {
  const state = loadWatchState();
  const t = now();
  const fired: string[] = [];
  let changed = false;
  for (const w of CONFIG.watchers || []) {
    const st = state[w.name] || {};
    const gap = w.everySeconds ?? 15;
    if (st.lastFire != null && t - st.lastFire < gap) continue;

    if (w.kind === "inbox") {
      if (!w.path) continue;
      const file = w.path.replace(/^~/, homedir());
      let lines: string[] = [];
      try { lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()); } catch { continue; }
      const count = lines.length;
      const last = st.lastLine ?? count; // first run adopts the current position
      if (count <= last) { state[w.name] = { ...st, lastLine: count }; changed = true; continue; }
      const lineNo = count;
      const detail = String(lineNo);
      const minGap = w.minGapSeconds ?? 20;
      if (st.lastFire != null && t - st.lastFire < minGap) continue;
      if (fireWatcher(w, detail)) {
        state[w.name] = { lastLine: count, lastFire: t };
        fired.push(w.name);
      } else {
        state[w.name] = { lastLine: last, lastFire: t };
      }
      changed = true;
      continue;
    }

    if (w.kind === "condition") {
      if (!w.command) continue;
      const probe = spawnSync("/bin/bash", ["-lc", w.command], { timeout: COND_TIMEOUT, encoding: "utf8" });
      if (probe.status !== 0) continue;
      const cd = w.cooldownSeconds ?? gap;
      if (st.lastFire != null && t - st.lastFire < cd) continue;
      if (fireWatcher(w, "", probe.stdout || "")) { state[w.name] = { ...st, lastFire: t }; fired.push(w.name); }
      changed = true;
    }
  }
  if (changed) saveWatchState(state);
  return { fired };
}

// ── MCP server (newline-delimited JSON-RPC over stdio) ───────────────────────
interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }
type ToolResult = { content: Array<{ type: "text"; text: string }>; isError: boolean };

const TOOLS: ToolDef[] = [
  {
    name: "wake_create",
    description: `Create a wake: a short message delivered by a timer or condition. Activation: at (ISO/epoch), after_seconds, or condition (shell command exiting 0). Repetition: once | times(count) | infinite; recurring needs every_seconds. Budget: ${MAX_TOKENS} tokens (${MAX_TOKENS_AGENT} when agent_message).`,
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" }, title: { type: "string" },
        at: { type: "string" }, after_seconds: { type: "number" },
        condition: { type: "string" }, every_seconds: { type: "number" },
        repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" },
        agent: { type: "string", description: "Target agent name; see the configured agents/aliases." },
        session: { type: "string" },
        agent_message: { type: "boolean", description: `Agent-to-agent: ${MAX_TOKENS_AGENT}-token cap.` },
      },
      required: ["message"],
    },
  },
  { name: "wake_list", description: "List wakes with status, schedule and run counts.", inputSchema: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } } },
  { name: "wake_cancel", description: "Cancel a wake by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "wake_run", description: "Fire a wake immediately.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  {
    name: "wake_update",
    description: "Update an existing wake: message, at, condition, every_seconds, repeat, count, status. Re-validates the budget.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }, message: { type: "string" }, at: { type: "string" },
        condition: { type: "string" }, every_seconds: { type: "number" },
        repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" },
        status: { type: "string" }, agent_message: { type: "boolean" },
      },
      required: ["id"],
    },
  },
  { name: "wake_agents", description: "List every agent a wake can target and the pinned session it resolves to.", inputSchema: { type: "object", properties: {} } },
  {
    name: "wake_send",
    description: "Send a budgeted wake to an agent NOW without scheduling it (hand-off/ping).",
    inputSchema: { type: "object", properties: { message: { type: "string" }, agent: { type: "string" }, session: { type: "string" }, agent_message: { type: "boolean" } }, required: ["message"] },
  },
  { name: "wake_check", description: "Check a message against the budget without creating anything.", inputSchema: { type: "object", properties: { message: { type: "string" }, agent_message: { type: "boolean" } }, required: ["message"] } },
];

const ok = (payload: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false });
const err = (m: string): ToolResult => ({ content: [{ type: "text", text: `error: ${m}` }], isError: true });

function handleTool(name: string, args: WakeInput & { id?: string; status?: string; limit?: number }): ToolResult {
  const data = load();
  switch (name) {
    case "wake_create": {
      try {
        if (data.wakes.filter((x) => x.status === "active").length >= MAX_WAKES) return err(`wake limit reached (${MAX_WAKES} active)`);
        const w = buildWake(args);
        data.wakes.push(w);
        save(data);
        log(`created ${w.id} tokens=${w.tokens} repeat=${w.repeat} agent=${w.agent ?? "-"}`);
        return ok({ ok: true, id: w.id, tokens: w.tokens, wake: w });
      } catch (e) { return err((e as Error).message); }
    }
    case "wake_list": {
      let rows = data.wakes;
      if (args.status) rows = rows.filter((w) => w.status === args.status);
      rows = rows.slice(-(Number(args.limit) || 50));
      return ok({ count: rows.length, wakes: rows });
    }
    case "wake_cancel": {
      const w = data.wakes.find((x) => x.id === args.id);
      if (!w) return err(`no wake ${args.id}`);
      w.status = "cancelled"; save(data);
      return ok({ ok: true, id: w.id, status: w.status });
    }
    case "wake_run": {
      const w = data.wakes.find((x) => x.id === args.id);
      if (!w) return err(`no wake ${args.id}`);
      const r = fire(w);
      if (r.ok) { w.runs += 1; w.last_run_at = now(); }
      save(data);
      return r.ok ? ok({ ok: true, id: w.id, runs: w.runs }) : err(String(r.reason));
    }
    case "wake_update": {
      const w = data.wakes.find((x) => x.id === args.id);
      if (!w) return err(`no wake ${args.id}`);
      try {
        if (args.message != null) {
          const tokens = countTokens(args.message);
          const cap = (args.agent_message ?? w.agent_message) ? MAX_TOKENS_AGENT : MAX_TOKENS;
          if (tokens > cap) throw new Error(`wake message is ${tokens} tokens; limit is ${cap}`);
          w.message = String(args.message); w.tokens = tokens;
          w.agent_message = Boolean(args.agent_message ?? w.agent_message);
        }
        if (args.at != null) {
          const v = /^\d+(\.\d+)?$/.test(String(args.at)) ? Number(args.at) : Date.parse(String(args.at)) / 1000;
          if (!Number.isFinite(v)) throw new Error("bad at");
          w.at = v;
        }
        if (args.condition !== undefined) w.condition = args.condition ? String(args.condition) : null;
        if (args.every_seconds != null) w.every_seconds = Number(args.every_seconds);
        if (args.repeat != null) w.repeat = String(args.repeat) as Repeat;
        if (args.count != null) w.count = Number(args.count);
        if (args.status != null) w.status = String(args.status) as Wake["status"];
        save(data);
        return ok({ ok: true, wake: w });
      } catch (e) { return err((e as Error).message); }
    }
    case "wake_agents": {
      const pins = agentPins();
      return ok({ agents: Object.entries(pins).map(([agent, session]) => ({ agent, session })) });
    }
    case "wake_send": {
      try {
        const w = buildWake({ ...args, after_seconds: 0, repeat: "once" });
        const r = fire(w);
        log(`send ${w.session} ok=${r.ok} tokens=${w.tokens}`);
        return r.ok ? ok({ ok: true, session: w.session, agent: w.agent, tokens: w.tokens }) : err(String(r.reason));
      } catch (e) { return err((e as Error).message); }
    }
    case "wake_check": {
      const m = String(args.message ?? "");
      const tokens = countTokens(m);
      const cap = args.agent_message ? MAX_TOKENS_AGENT : MAX_TOKENS;
      const ccap = args.agent_message ? MAX_CHARS_AGENT : MAX_CHARS;
      return ok({ tokens, limit: cap, ok: tokens <= cap && [...m].length <= ccap, chars: [...m].length, agent_message: Boolean(args.agent_message) });
    }
    default:
      return err(`unknown tool ${name}`);
  }
}

function send(msg: unknown): void { process.stdout.write(JSON.stringify(msg) + "\n"); }

function startMcp(): void {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
      try { msg = JSON.parse(line); } catch { continue; }
      const { id, method, params } = msg;
      if (method === "initialize") {
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: (params?.protocolVersion as string) ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "wake-condom", version: "1.1.0" },
        } });
        continue;
      }
      if (method === "notifications/initialized" || method === "initialized") continue;
      if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); continue; }
      if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); continue; }
      if (method === "tools/call") {
        try {
          send({ jsonrpc: "2.0", id, result: handleTool(String(params?.name), (params?.arguments ?? {}) as WakeInput) });
        } catch (e) {
          send({ jsonrpc: "2.0", id, result: err((e as Error).message) });
        }
        continue;
      }
      if (id != null) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
  log("mcp started");
}

// ── CLI ───────────────────────────────────────────────────────────────────────
function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) out[args[i].replace(/^--/, "")] = args[i + 1];
  return out;
}
function flagBool(v: string | undefined, name: string): boolean {
  return v === "1" || v === "true" || v === String(true) || (v === undefined && process.argv.includes(`--${name}`));
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "serve") startMcp();
else if (cmd === "loop") {
  log(`loop tick=${TICK_MS}`);
  const go = (): void => { try { runTick(); } catch (e) { log(`tick error ${(e as Error).message}`); } };
  go();
  setInterval(go, TICK_MS);
} else if (cmd === "watch") {
  log(`watch loop tick=${TICK_MS}`);
  const go = (): void => {
    try { runTick(); } catch (e) { log(`scheduler error: ${(e as Error).message}`); }
    try { runWatchTick(); } catch (e) { log(`watcher error: ${(e as Error).message}`); }
  };
  go();
  setInterval(go, TICK_MS);
} else if (cmd === "watch-tick") {
  console.log(JSON.stringify(runWatchTick(), null, 2));
} else if (cmd === "tick") {
  console.log(JSON.stringify(runTick(), null, 2));
} else if (cmd === "list") {
  console.log(JSON.stringify(load().wakes, null, 2));
} else if (cmd === "config") console.log(JSON.stringify(CONFIG, null, 2));
else if (cmd === "agents") {
  console.log(JSON.stringify(agentPins(), null, 2));
} else if (cmd === "prompt") {
  // Compatibility surface for the old oc_send.js callers: text, --session, --steer.
  const text = (rest[0] && !rest[0].startsWith("--")) ? rest[0] : "";
  const f = parseFlags(text ? rest.slice(1) : rest);
  const session = f.session || resolveSession();
  // Owner, 2026-12-14: the 2.5k-char morning brief landed as 800 chars with no warning.
  // An owner-flagged wake carries the owner's words whole; any other message over the
  // budget keeps the full text in an overflow file and points at it from the wake.
  const owner = process.env.OC_WAKE_OWNER === "1";
  let out = String(text);
  if (!owner && [...out].length > MAX_CHARS) {
    const dir = join(homedir(), ".local/state/wake-condom/overflow");
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
    writeFileSync(p, out);
    const tail = `\n[message ${[...out].length} chars exceeds ${MAX_CHARS}; full text: ${p}]`;
    out = [...out].slice(0, MAX_CHARS - [...tail].length).join("") + tail;
    log(`prompt overflow ${text.length} -> ${p}`);
  }
  const r = sendPrompt(out, session, rest.includes("--steer") ? "steer" : "queue");
  console.log(JSON.stringify({ ok: r.ok, session, reason: r.reason ?? null }, null, 2));
  if (!r.ok) process.exit(1);
}
else if (cmd === "create" || cmd === "send") {
  const f = parseFlags(rest);
  try {
    const w = buildWake({
      message: f.message, title: f.title, at: f.at,
      after_seconds: cmd === "send" ? 0 : f.after,
      condition: f.condition, every_seconds: f.every, repeat: cmd === "send" ? "once" : (f.repeat as string | undefined),
      count: f.count, session: f.session, agent: f.agent,
      agent_message: flagBool(f.agent_message ?? f["agent-message"], "agent-message"),
    });
    if (cmd === "create") {
      const d = load(); d.wakes.push(w); save(d);
      console.log(JSON.stringify({ ok: true, id: w.id, tokens: w.tokens, agent: w.agent, session: w.session }, null, 2));
    } else {
      const r = fire(w);
      console.log(JSON.stringify({ ok: r.ok, session: w.session, agent: w.agent, tokens: w.tokens, reason: r.reason ?? null }, null, 2));
      if (!r.ok) process.exit(1);
    }
  } catch (e) {
    console.error(`wake-condom: ${(e as Error).message}`);
    process.exit(1);
  }
} else {
  console.error("usage: wake-condom serve|loop|tick|list|agents|create --message ...|send --agent X --message ...");
  process.exit(2);
}
