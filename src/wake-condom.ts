#!/usr/bin/env node
/**
 * wake-condom — token-budgeted, session-scoped wakes for OpenCode agents.
 *
 * Roles: serve (MCP over stdio) | loop (scheduler) | tick (one pass) | list |
 * agents | create | send.
 *
 * Rules this file enforces:
 *  - A wake message may NEVER exceed 200 tokens (800 chars). The ONLY exception is
 *    an agent-to-agent wake (`agent_message`), capped at 500 tokens so a hand-off
 *    is not truncated. Budget is checked at creation, on update, and before fire.
 *  - Wakes are session scoped and timeline explicit: `at`, `after_seconds` or a
 *    shell `condition`; repetition is once | times(count) | infinite + every_seconds.
 *  - Single-flight scheduler lock, 500 active-wake ceiling, `ses_...` validation,
 *    5 MB log rotation, 8 s condition timeout.
 */
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const STATE_DIR: string = process.env.WAKE_CONDOM_DIR ?? join(homedir(), ".local/state/wake-condom");
const STORE: string = join(STATE_DIR, "wakes.json");
const LOG: string = join(STATE_DIR, "wake-condom.log");
const OC_SEND: string = process.env.WAKE_CONDOM_SEND ?? join(homedir(), ".local/lib/ocbridge/oc_send.js");
const SESSION_FILE: string = join(homedir(), ".local/state/opencode/openbot_session");
const BUN: string = process.env.WAKE_CONDOM_BUN ?? join(homedir(), ".local/bin/bun");
const TICK_MS: number = Number(process.env.WAKE_CONDOM_TICK_MS ?? 15000);
const MAX_TOKENS = 200;
const MAX_CHARS = 800;
const MAX_TOKENS_AGENT = 500;
const MAX_CHARS_AGENT = 2000;
const MAX_WAKES = 500;
const COND_TIMEOUT = 8000;
const LOCK_FILE: string = join(STATE_DIR, "scheduler.lock");
const LOCK_STALE = 60;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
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

const WORKSPACES: string[] = [join(homedir(), "Roni_workspace"), "/home/roni/Roni_workspace"];
const AGENT_ALIASES: Record<string, string> = {
  felicity: "bugbounty_agent", dave: "george_social_media_assistant",
  rory: "mick_rory_leadgen_agent", mickrory: "mick_rory_leadgen_agent",
  mrkrabs: "mr_krabs_flipper_agent", krabs: "mr_krabs_flipper_agent",
  george: "george_social_media_assistant", gary: "gary_green_data_agent",
  frank: "frank_freelance_agent", jimmy: "jimmy_reddit_agent",
  roz: "roz_flipper_agent", shrek: "shrek_content_agent", gideon: "gideon",
};

function agentPins(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const root of WORKSPACES) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      for (const name of ["session_id", "attach_session"]) {
        try {
          const sid = readFileSync(join(root, ent.name, "state", name), "utf8").trim().split("\n")[0].trim();
          if (sid && SESSION_RE.test(sid)) { out[ent.name] = sid; break; }
        } catch { /* not every dir is an agent */ }
      }
    }
  }
  try {
    const g = readFileSync(SESSION_FILE, "utf8").trim().split("\n")[0].trim();
    if (g) out.gideon = g;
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
  const message = String(input.message ?? "").trim();
  if (!message) throw new Error("message is required");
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

export function fire(w: Pick<Wake, "id" | "message" | "session">): { ok: boolean; reason?: string | null; dry?: boolean } {
  if (!existsSync(OC_SEND)) { log(`send helper missing: ${OC_SEND}`); return { ok: false, reason: "send helper missing" }; }
  if (countTokens(w.message) > MAX_TOKENS_AGENT) { log(`refused ${w.id}: over budget`); return { ok: false, reason: "over token budget" }; }
  const session = w.session || resolveSession();
  if (!session) return { ok: false, reason: "no session" };
  if (process.env.WAKE_CONDOM_DRYRUN === "1") { log(`dry-run ${w.id}: ${w.message.slice(0, 50)}`); return { ok: true, dry: true }; }
  // --raw: a scheduler wake carries its own text and must not gain the owner-ack header.
  const r = spawnSync(BUN, [OC_SEND, w.message, "--session", session, "--async", "--raw"], {
    timeout: 30000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const ok = r.status === 0;
  log(`fire ${w.id} ok=${ok} rc=${r.status} ${(r.stderr ?? "").trim().slice(0, 100)} :: ${w.message.slice(0, 50)}`);
  return { ok, reason: ok ? null : (r.stderr ?? `rc=${r.status}`).trim().slice(0, 200) };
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

// ── MCP server (newline-delimited JSON-RPC over stdio) ───────────────────────
interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }
type ToolResult = { content: Array<{ type: "text"; text: string }>; isError: boolean };

const TOOLS: ToolDef[] = [
  {
    name: "wake_create",
    description: "Create a wake: a short message delivered by a timer or condition. Activation: at (ISO/epoch), after_seconds, or condition (shell command exiting 0). Repetition: once | times(count) | infinite; recurring needs every_seconds. Budget: 200 tokens (500 when agent_message).",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" }, title: { type: "string" },
        at: { type: "string" }, after_seconds: { type: "number" },
        condition: { type: "string" }, every_seconds: { type: "number" },
        repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" },
        agent: { type: "string", description: "Target agent (felicity, jimmy, mick, ...)." },
        session: { type: "string" },
        agent_message: { type: "boolean", description: "Agent-to-agent: 500-token cap." },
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
