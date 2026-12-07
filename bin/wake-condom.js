#!/usr/bin/env node
// wake-condom — token-budgeted, session-scoped wakes for OpenCode agents.
// Roles: serve (MCP stdio) | loop (scheduler) | tick (one pass) | list | create
// Owner rule (2026-12-07): a wake message may NEVER exceed 200 tokens. Every fire is
// a full-context turn, so budget is enforced at creation and re-checked before firing.
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, appendFileSync, existsSync, openSync, closeSync, unlinkSync, statSync } from "node:fs";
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
// Owner (2026-12-07): the ONLY exception to the 200-token rule is agent-to-agent
// messaging, so a hand-off is not truncated. Those wakes get a 500-token cap.
const MAX_TOKENS_AGENT = 500;
const MAX_CHARS_AGENT = 2000;
const COND_TIMEOUT = 8000;
const MAX_WAKES = 500;
const LOCK_FILE = join(STATE_DIR, "scheduler.lock");
const LOCK_STALE = 60;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

function countTokens(t) { return Math.ceil([...String(t)].length / 4); }
function now() { return Date.now() / 1000; }
function log(l) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    try {
      if (statSync(LOG).size > LOG_MAX_BYTES) renameSync(LOG, `${LOG}.1`);
    } catch {}
    appendFileSync(LOG, `${new Date().toISOString()} ${l}\n`);
  } catch {}
}

// Single-flight: two schedulers (a restarted unit plus a stray process) must not
// fire the same wake twice. O_EXCL create; a lock older than LOCK_STALE is broken.
function acquireLock() {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    try {
      const age = Date.now() / 1000 - statSync(LOCK_FILE).mtimeMs / 1000;
      if (age > LOCK_STALE) unlinkSync(LOCK_FILE);
    } catch {}
    const fd = openSync(LOCK_FILE, "wx");
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}
function releaseLock() {
  try { if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) unlinkSync(LOCK_FILE); } catch {}
}
for (const sig of ["exit", "SIGINT", "SIGTERM"]) process.on(sig, () => { releaseLock(); if (sig !== "exit") process.exit(0); });
function load() { try { const d = JSON.parse(readFileSync(STORE, "utf8")); return Array.isArray(d?.wakes) ? d : { version: 1, wakes: [] }; } catch { return { version: 1, wakes: [] }; } }
function save(d) { mkdirSync(STATE_DIR, { recursive: true }); const t = `${STORE}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(d, null, 2) + "\n"); renameSync(t, STORE); }
function newId() { return `wake_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`; }
const SESSION_RE = /^ses_[A-Za-z0-9]+$/;

// Agent registry: every agent's own pinned session, resolved from its workspace.
// Owner (2026-12-07): "allow to send wakes to other agents". Naming the agent is
// enough; the pin file is the source of truth and it is re-read on every send.
const WORKSPACES = [
  join(homedir(), "Roni_workspace"),
  "/home/roni/Roni_workspace",
];
function agentPins() {
  const out = {};
  for (const root of WORKSPACES) {
    let entries = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      for (const name of ["session_id", "attach_session"]) {
        try {
          const sid = readFileSync(join(root, ent.name, "state", name), "utf8").trim().split("\n")[0].trim();
          if (sid && SESSION_RE.test(sid)) { out[ent.name] = sid; break; }
        } catch {}
      }
    }
  }
  try {
    const g = readFileSync(join(homedir(), ".local/state/opencode/openbot_session"), "utf8").trim().split("\n")[0].trim();
    if (g) out.gideon = g;
  } catch {}
  return out;
}
const AGENT_ALIASES = {
  felicity: "bugbounty_agent", dave: "george_social_media_assistant",
  rory: "mick_rory_leadgen_agent", mickrory: "mick_rory_leadgen_agent",
  mrkrabs: "mr_krabs_flipper_agent", krabs: "mr_krabs_flipper_agent",
  george: "george_social_media_assistant", gary: "gary_green_data_agent",
  frank: "frank_freelance_agent", jimmy: "jimmy_reddit_agent",
  roz: "roz_flipper_agent", shrek: "shrek_content_agent", gideon: "gideon",
};
function resolveAgent(name) {
  let want = String(name || "").trim().toLowerCase();
  want = AGENT_ALIASES[want] || want;
  if (!want) throw new Error("agent name is empty");
  const pins = agentPins();
  for (const [dir, sid] of Object.entries(pins)) {
    const base = dir.toLowerCase();
    if (base === want || base.startsWith(want) || base.split(/[_-]/)[0] === want || base.includes(want)) return { agent: dir, session: sid };
  }
  throw new Error(`unknown agent ${name}; known: ${Object.keys(pins).join(", ")}`);
}
function resolveSession(explicit) {
  if (explicit) {
    const sid = String(explicit).trim();
    if (!SESSION_RE.test(sid)) throw new Error(`invalid session id: ${sid}`);
    return sid;
  }
  try { const s = readFileSync(SESSION_FILE, "utf8").trim().split("\n")[0].trim(); if (s) return s; } catch {}
  return (process.env.OC2_SESSION || process.env.OC_SESSION_SCOPE || "").trim();
}

export function buildWake(input) {
  const message = String(input?.message ?? "").trim();
  if (!message) throw new Error("message is required");
  const agentMessage = Boolean(input?.agent_message || input?.to_agent);
  const tokenCap = agentMessage ? MAX_TOKENS_AGENT : MAX_TOKENS;
  const charCap = agentMessage ? MAX_CHARS_AGENT : MAX_CHARS;
  const tokens = countTokens(message);
  if (tokens > tokenCap) throw new Error(`wake message is ${tokens} tokens; limit is ${tokenCap} (${charCap} chars max)${agentMessage ? " for agent-to-agent" : ""}.`);
  if ([...message].length > charCap) throw new Error(`wake message is ${[...message].length} chars; limit is ${charCap}.`);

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

  let session = input?.session ? resolveSession(input.session) : null;
  let agent = input?.agent ? String(input.agent).toLowerCase() : null;
  if (!session && agent) {
    const hit = resolveAgent(agent);
    session = hit.session;
    agent = hit.agent;
  }
  if (!session) session = resolveSession(null) || null;
  if (!session) throw new Error("no target session (pass session or agent, or make sure the pin file exists)");
  return {
    id: newId(), message, tokens, agent_message: agentMessage, session, agent,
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
  if (!existsSync(OC_SEND)) { log("send helper missing: " + OC_SEND); return { ok: false, reason: "send helper missing" }; }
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
  if (!acquireLock()) return { skipped: "another scheduler holds the lock" };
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
  releaseLock();
  return fired;
}

// ── MCP server (newline-delimited JSON-RPC over stdio) ───────────────────────
const TOOLS = [
  { name: "wake_create", description: "Create a wake: a short (<=200 token) message delivered by a timer or condition. Activation: at (ISO/epoch), after_seconds, or condition (shell command exiting 0). Repetition: once | times(count) | infinite, recurring needs every_seconds.", inputSchema: { type: "object", properties: { message: { type: "string" }, title: { type: "string" }, at: { type: "string" }, after_seconds: { type: "number" }, condition: { type: "string" }, every_seconds: { type: "number" }, repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" }, session: { type: "string" } }, required: ["message"] } },
  { name: "wake_list", description: "List wakes with status, schedule and run counts.", inputSchema: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } } },
  { name: "wake_cancel", description: "Cancel a wake by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "wake_run", description: "Fire a wake immediately.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "wake_update", description: "Update an existing wake: message, at, condition, every_seconds, repeat, count, status(active|cancelled). Re-validates the token budget.", inputSchema: { type: "object", properties: { id: { type: "string" }, message: { type: "string" }, at: { type: "string" }, condition: { type: "string" }, every_seconds: { type: "number" }, repeat: { type: "string", enum: ["once", "times", "infinite"] }, count: { type: "number" }, status: { type: "string" }, agent_message: { type: "boolean" } }, required: ["id"] } },
  { name: "wake_agents", description: "List the agents a wake can target, with the pinned session each name resolves to.", inputSchema: { type: "object", properties: {} } },
  { name: "wake_send", description: "Send a budgeted wake to an agent NOW without scheduling it (hand-off/ping). 200 tokens, or 500 when agent_message.", inputSchema: { type: "object", properties: { message: { type: "string" }, agent: { type: "string" }, session: { type: "string" }, agent_message: { type: "boolean" } }, required: ["message"] } },
  { name: "wake_check", description: "Check a message against the 200-token budget (500 for agent_message) without creating anything.", inputSchema: { type: "object", properties: { message: { type: "string" }, agent_message: { type: "boolean" } }, required: ["message"] } },
];

function ok(payload) { return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false }; }
function err(m) { return { content: [{ type: "text", text: `error: ${m}` }], isError: true }; }

function handleTool(name, args) {
  const data = load();
  if (name === "wake_create") {
    try {
      if (data.wakes.filter((x) => x.status === "active").length >= MAX_WAKES) return err(`wake limit reached (${MAX_WAKES} active)`);
      const w = buildWake(args || {}); data.wakes.push(w); save(data); log(`created ${w.id} tokens=${w.tokens} repeat=${w.repeat}`); return ok({ ok: true, id: w.id, tokens: w.tokens, wake: w });
    }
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
  if (name === "wake_update") {
    const w = data.wakes.find((x) => x.id === args?.id); if (!w) return err(`no wake ${args?.id}`);
    try {
      if (args.message != null) {
        const tokens = countTokens(args.message);
        const cap = (args.agent_message ?? w.agent_message) ? MAX_TOKENS_AGENT : MAX_TOKENS;
        if (tokens > cap) throw new Error(`wake message is ${tokens} tokens; limit is ${cap}`);
        w.message = String(args.message); w.tokens = tokens; w.agent_message = Boolean(args.agent_message ?? w.agent_message);
      }
      if (args.at != null) { const v = /^\d+(\.\d+)?$/.test(String(args.at)) ? Number(args.at) : Date.parse(String(args.at)) / 1000; if (!Number.isFinite(v)) throw new Error("bad at"); w.at = v; }
      if (args.condition != null) w.condition = args.condition ? String(args.condition) : null;
      if (args.every_seconds != null) w.every_seconds = Number(args.every_seconds);
      if (args.repeat != null) w.repeat = String(args.repeat);
      if (args.count != null) w.count = Number(args.count);
      if (args.status != null) w.status = String(args.status);
      save(data);
      return ok({ ok: true, wake: w });
    } catch (e) { return err(e.message); }
  }
  if (name === "wake_agents") {
    const pins = agentPins();
    return ok({ agents: Object.entries(pins).map(([agent, session]) => ({ agent, session })) });
  }
  if (name === "wake_send") {
    try {
      const w = buildWake({ message: args?.message, session: args?.session, agent: args?.agent, agent_message: args?.agent_message, after_seconds: 0, repeat: "once" });
      const res = fire(w);
      log(`send ${w.session} ok=${res.ok} tokens=${w.tokens}`);
      return res.ok ? ok({ ok: true, session: w.session, agent: w.agent, tokens: w.tokens }) : err(res.reason);
    } catch (e) { return err(e.message); }
  }
  if (name === "wake_check") {
    const m = String(args?.message ?? ""); const tokens = countTokens(m);
    const cap = args?.agent_message ? MAX_TOKENS_AGENT : MAX_TOKENS;
    const ccap = args?.agent_message ? MAX_CHARS_AGENT : MAX_CHARS;
    return ok({ tokens, limit: cap, ok: tokens <= cap && [...m].length <= ccap, chars: [...m].length, agent_message: Boolean(args?.agent_message) });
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
else if (cmd === "agents") console.log(JSON.stringify(agentPins(), null, 2));
else if (cmd === "send") {
  const f = {}; for (let i = 0; i < rest.length; i += 2) f[rest[i].replace(/^--/, "")] = rest[i + 1];
  const w = buildWake({ message: f.message, session: f.session, agent: f.agent, agent_message: f.agent_message === "1" || f["agent-message"] === "1", after_seconds: 0, repeat: "once" });
  const r = fire(w);
  console.log(JSON.stringify({ ok: r.ok, session: w.session, agent: w.agent, tokens: w.tokens, reason: r.reason || null }, null, 2));
  if (!r.ok) process.exit(1);
}
else if (cmd === "create") {
  const f = {}; for (let i = 0; i < rest.length; i += 2) f[rest[i].replace(/^--/, "")] = rest[i + 1];
  const w = buildWake({ message: f.message, title: f.title, at: f.at, after_seconds: f.after, condition: f.condition, every_seconds: f.every, repeat: f.repeat, count: f.count, session: f.session, agent: f.agent, agent_message: f.agent_message === "1" || f.agent_message === "true" || f["agent-message"] === "1" });
  const d = load(); d.wakes.push(w); save(d); console.log(JSON.stringify({ ok: true, id: w.id, tokens: w.tokens }, null, 2));
} else { console.error("usage: wake-condom.js serve|loop|tick|list|create --message ... --after N"); process.exit(2); }
