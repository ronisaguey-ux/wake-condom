#!/usr/bin/env node
// wake-condom — token-budgeted, session-scoped wakes for OpenCode agents.
// Roles: serve (MCP stdio) | loop (scheduler) | tick (one pass) | list | create
// Owner rule (2026-12-07): a wake message may NEVER exceed 200 tokens. Every fire is
// a full-context turn, so budget is enforced at creation and re-checked before firing.
import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const STATE_DIR = process.env.WAKE_CONDOM_DIR || join(homedir(), ".local/state/wake-condom");
const STORE = join(STATE_DIR, "wakes.json");
const LOG = join(STATE_DIR, "wake-condom.log");
const OC_SEND = process.env.WAKE_CONDOM_SEND || join(homedir(), ".local/lib/ocbridge/oc_send.js");
const SESSION_FILE = join(homedir(), ".local/state/opencode/openbot_session");
const BUN = process.env.WAKE_CONDOM_BUN || join(homedir(), ".local/bin/bun");
const TICK_MS = Number(process.env.WAKE_CONDOM_TICK_MS || 15000);
const MAX_TOKENS = 200;
const MAX_CHARS = 800;
const COND_TIMEOUT = 8000;

function countTokens(t) { return Math.ceil([...String(t)].length / 4); }
function now() { return Date.now() / 1000; }
function log(l) { try { mkdirSync(STATE_DIR, { recursive: true }); appendFileSync(LOG, `${new Date().toISOString()} ${l}\n`); } catch {} }
function load() { try { const d = JSON.parse(readFileSync(STORE, "utf8")); return Array.isArray(d?.wakes) ? d : { version: 1, wakes: [] }; } catch { return { version: 1, wakes: [] }; } }
function save(d) { mkdirSync(STATE_DIR, { recursive: true }); const t = `${STORE}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(d, null, 2) + "\n"); renameSync(t, STORE); }
function newId() { return `wake_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`; }
function resolveSession(explicit) {
  if (explicit) return String(explicit).trim();
  try { const s = readFileSync(SESSION_FILE, "utf8").trim().split("\n")[0].trim(); if (s) return s; } catch {}
  return (process.env.OC2_SESSION || process.env.OC_SESSION_SCOPE || "").trim();
}

export function buildWake(input) {
  const message = String(input?.message ?? "").trim();
  if (!message) throw new Error("message is required");
  const tokens = countTokens(message);
  if (tokens > MAX_TOKENS) throw new Error(`wake message is ${tokens} tokens; limit is ${MAX_TOKENS} (${MAX_CHARS} chars max).`);
  if ([...message].length > MAX_CHARS) throw new Error(`wake message is ${[...message].length} chars; limit is ${MAX_CHARS}.`);

  const repeat = String(input?.repeat ?? "once").toLowerCase();
  if (!["once", "times", "infinite"].includes(repeat)) throw new Error(`repeat must be once, times or infinite (got ${repeat})`);
  let count = 1;
  if (repeat === "times") { count = Number(input?.count ?? 0); if (!Number.isFinite(count) || count < 1) throw new Error("repeat=times needs count >= 1"); }
  if (repeat === "infinite") count = null;

  const every = input?.every_seconds == null ? null : Number(input.every_seconds);
  if (every != null && (!Number.isFinite(every) || every < 5)) throw new Error("every_seconds must be >= 5");

  const condition = input?.condition ? String(input.condition) : null;
  let at = null;
  if (input?.at != null && input.at !== "") {
    at = (typeof input.at === "number" || /^\d+(\.\d+)?$/.test(String(input.at))) ? Number(input.at) : Date.parse(String(input.at)) / 1000;
    if (!Number.isFinite(at)) throw new Error(`cannot parse at=${input.at}`);
  } else if (input?.after_seconds != null && input.after_seconds !== "") {
    const after = Number(input.after_seconds);
    if (!Number.isFinite(after) || after < 0) throw new Error("after_seconds must be >= 0");
    at = now() + after;
  }
  if (!condition && at == null) throw new Error("one of at, after_seconds or condition is required");
  if (at != null && repeat !== "once" && every == null) throw new Error("a recurring wake also needs every_seconds");
  if (repeat !== "once" && every == null && !condition) throw new Error("a recurring wake needs every_seconds or a condition");

  return {
    id: newId(), message, tokens, session: resolveSession(input?.session) || null,
    title: input?.title ? String(input.title).slice(0, 80) : null,
    at, condition, every_seconds: every, repeat, count,
    runs: 0, created_at: now(), last_run_at: null, status: "active",
  };
}

function dueNow(w, t) {
  if (w.status !== "active") return false;
  if (w.every_seconds != null && w.last_run_at != null && t - w.last_run_at < w.every_seconds) return false;
  if (w.condition) {
    if (w.at != null && t < w.at) return false;
    return spawnSync("/bin/bash", ["-lc", w.condition], { timeout: COND_TIMEOUT, stdio: "ignore" }).status === 0;
  }
  return w.at != null && t >= w.at;
}

export function fire(w) {
  if (countTokens(w.message) > MAX_TOKENS) { log(`refused ${w.id}: over budget`); return { ok: false, reason: "over token budget" }; }
  const session = w.session || resolveSession(null);
  if (!session) return { ok: false, reason: "no session" };
  if (process.env.WAKE_CONDOM_DRYRUN === "1") { log(`dry-run ${w.id}: ${w.message.slice(0, 50)}`); return { ok: true, dry: true }; }
  // --raw: no owner-ack header; a wake is a timer, not a Telegram message.
  const r = spawnSync(BUN, [OC_SEND, w.message, "--session", session, "--async", "--raw"], { timeout: 30000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const ok = r.status === 0;
  log(`fire ${w.id} ok=${ok} rc=${r.status} ${(r.stderr || "").trim().slice(0, 100)} :: ${w.message.slice(0, 50)}`);
  return { ok, reason: ok ? null : (r.stderr || `rc=${r.status}`).trim().slice(0, 200) };
}

export function runTick() {
  const data = load(); const t = now(); const fired = []; let changed = false;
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
  return fired;
}

// ── MCP server (newline-delimited JSON-RPC over stdio) ───────────────────────
const TOOLS = [
  { name: "wake_create", description: "Create a wake: a short (<=200 token) message delivered by a timer or condition. Activation: at (ISO/epoch), after_seconds, or condition (shell command exiting 0). Repetition: once | times(count) | infinite, recurring needs every_seconds.", inputSchema: { type: "object", properties: { message: { type: "string" }, title: { type: "string" }, at: { type: "string" }, after_seconds: { type: "number" }, condition: { type: "string" }, every_seconds: { type: "number" }, repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" }, session: { type: "string" } }, required: ["message"] } },
  { name: "wake_list", description: "List wakes with status, schedule and run counts.", inputSchema: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } } },
  { name: "wake_cancel", description: "Cancel a wake by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "wake_run", description: "Fire a wake immediately.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "wake_check", description: "Check a message against the 200-token budget without creating anything.", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] } },
];

function ok(payload) { return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false }; }
function err(m) { return { content: [{ type: "text", text: `error: ${m}` }], isError: true }; }

function handleTool(name, args) {
  const data = load();
  if (name === "wake_create") {
    try { const w = buildWake(args || {}); data.wakes.push(w); save(data); log(`created ${w.id} tokens=${w.tokens} repeat=${w.repeat}`); return ok({ ok: true, id: w.id, tokens: w.tokens, wake: w }); }
    catch (e) { return err(e.message); }
  }
  if (name === "wake_list") {
    let rows = data.wakes; if (args?.status) rows = rows.filter((w) => w.status === args.status);
    rows = rows.slice(-(Number(args?.limit) || 50));
    return ok({ count: rows.length, wakes: rows });
  }
  if (name === "wake_cancel") {
    const w = data.wakes.find((x) => x.id === args?.id); if (!w) return err(`no wake ${args?.id}`);
    w.status = "cancelled"; save(data); return ok({ ok: true, id: w.id, status: w.status });
  }
  if (name === "wake_run") {
    const w = data.wakes.find((x) => x.id === args?.id); if (!w) return err(`no wake ${args?.id}`);
    const r = fire(w); if (r.ok) { w.runs += 1; w.last_run_at = now(); }
    save(data); return r.ok ? ok({ ok: true, id: w.id, runs: w.runs }) : err(r.reason);
  }
  if (name === "wake_check") {
    const m = String(args?.message ?? ""); const tokens = countTokens(m);
    return ok({ tokens, limit: MAX_TOKENS, ok: tokens <= MAX_TOKENS && [...m].length <= MAX_CHARS, chars: [...m].length });
  }
  return err(`unknown tool ${name}`);
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }

function startMcp() {
  let buf = ""; process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk; let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const { id, method, params } = msg;
      if (method === "initialize") { send({ jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "wake-condom", version: "1.0.0" } } }); continue; }
      if (method === "notifications/initialized" || method === "initialized") continue;
      if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); continue; }
      if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); continue; }
      if (method === "tools/call") {
        try { send({ jsonrpc: "2.0", id, result: handleTool(params?.name, params?.arguments || {}) }); }
        catch (e) { send({ jsonrpc: "2.0", id, result: err(e.message) }); }
        continue;
      }
      if (id != null) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
  log("mcp started");
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "serve") startMcp();
else if (cmd === "loop") { log(`loop tick=${TICK_MS}`); const go = () => { try { runTick(); } catch (e) { log(`tick error ${e.message}`); } }; go(); setInterval(go, TICK_MS); }
else if (cmd === "tick") console.log(JSON.stringify({ fired: runTick() }, null, 2));
else if (cmd === "list") console.log(JSON.stringify(load().wakes, null, 2));
else if (cmd === "create") {
  const f = {}; for (let i = 0; i < rest.length; i += 2) f[rest[i].replace(/^--/, "")] = rest[i + 1];
  const w = buildWake({ message: f.message, title: f.title, at: f.at, after_seconds: f.after, condition: f.condition, every_seconds: f.every, repeat: f.repeat, count: f.count, session: f.session });
  const d = load(); d.wakes.push(w); save(d); console.log(JSON.stringify({ ok: true, id: w.id, tokens: w.tokens }, null, 2));
} else { console.error("usage: wake-condom.js serve|loop|tick|list|create --message ... --after N"); process.exit(2); }
