#!/usr/bin/env python3
"""Telegram -> Claude wake poller (clone pattern per telebridge/links.md).
Long-polls the Oculus bot, appends every message to /tmp/clone_inbox.jsonl,
and writes a wake line to /tmp/main_wake.log so the Claude Monitor fires.
"""
import json, os, re, subprocess, sys, time, urllib.request, urllib.parse

sys.path.insert(0, "/home/roni-saguey/.local/lib")
sys.path.insert(0, "/home/roni/Roni_workspace/personal-stack/shared/lib")
try:
    from agent_route import handle_route_command
except Exception:
    handle_route_command = lambda text, ag: None

OWNER_ACK = "OWNER MESSAGE: read your inbox line, ack on tele, act, report on tele."

TOKEN = [l.split("=", 1)[1].strip() for l in open("/home/roni/Roni_workspace/telebridge/bot.env")
         if l.strip().startswith("TELEGRAM_BOT_TOKEN=")][0]
API = f"https://api.telegram.org/bot{TOKEN}"
# Pidfile for the monitors dashboard (reads /tmp/tele_poller.pid)
with open("/tmp/tele_poller.pid", "w") as pf:
    pf.write(str(os.getpid()))
offset = 0
_last_wake = 0.0
WAKE_MIN_GAP = 20.0
# ★ 2026-10-18: this lived in /tmp, which is wiped at boot. After every reboot the offset reset to 0,
# so Telegram re-delivered the last 24h of updates — every old "/interupt" replayed and aborted a
# turn the owner never sent ("u got phantom interrupted"). Durable path now, with a one-time migration.
_OFFSET_FILE = os.path.expanduser("~/.local/state/tele_offset")
os.makedirs(os.path.dirname(_OFFSET_FILE), exist_ok=True)
if not os.path.exists(_OFFSET_FILE) and os.path.exists("/tmp/tele_offset"):
    try:
        open(_OFFSET_FILE, "w").write(open("/tmp/tele_offset").read().strip())
    except Exception:
        pass
if os.path.exists(_OFFSET_FILE):
    offset = int(open(_OFFSET_FILE).read().strip() or 0)

# Repo-compatible inbox: the claude-telegram-bridge messaging layer
# (inbox_wake.py / inbox_monitor.py / ack daemon) consumes claude_inbox.json,
# a JSON ARRAY ring buffer under AUDITS_PLANS_DIR.
AUDITS_DIR = os.getenv("AUDITS_PLANS_DIR",
                       os.path.join(os.path.expanduser("~"), ".claude", "channels", "telegram"))
ARRAY_INBOX = os.path.join(AUDITS_DIR, "claude_inbox.json")


def _already_recorded(rec, window=200):
    """True when rec is a duplicate of one of the last `window` inbox lines.

    Identity is (ts, text): a Telegram update keeps its message date on every
    redelivery, so a repeated download of the same photo carries the same pair.
    """
    try:
        with open(INBOX_FILE) as f:
            lines = f.readlines()[-window:]
    except Exception:
        return False
    key = (rec.get("ts"), rec.get("text"))
    for line in lines:
        try:
            prev = json.loads(line)
        except Exception:
            continue
        if (prev.get("ts"), prev.get("text")) == key:
            return True
    return False


def append_array_inbox(rec):
    """Append rec to the array inbox (CREATED empty on first run). Ring-buffer
    cap of 500 like the old stack; atomic replace — this poller is the only
    writer, wake/monitor only read."""
    try:
        with open(ARRAY_INBOX) as f:
            arr = json.load(f)
        if not isinstance(arr, list):
            arr = []
    except Exception:
        arr = []
    arr.append(rec)
    arr = arr[-500:]
    tmp = ARRAY_INBOX + ".tmp"
    with open(tmp, "w") as f:
        json.dump(arr, f)
    os.replace(tmp, ARRAY_INBOX)


if not os.path.exists(ARRAY_INBOX):
    try:
        os.makedirs(AUDITS_DIR, exist_ok=True)
        with open(ARRAY_INBOX, "w") as f:
            json.dump([], f)
    except Exception:
        pass

def api(method, params=None, timeout=60):
    url = f"{API}/{method}" + ("?" + urllib.parse.urlencode(params) if params else "")
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read())


# ─────────────────────────────────────────────────────────────────────────────
# /interrupt — an URGENT channel (owner, 2026-09-30)
#
#   "/interrupt <text>"  (also accepts Bob's spelling "/interupt")
#
# Owner: *"build a new telegram command, /interupt make it inteript whatever ur
# doing, then force send a inbox wakw message, so if I need u to see smth
# urgently it will work"*.
#
# WHAT IT DOES, and the one thing it deliberately does not.
#
#  1. BYPASSES THE 300 s BURST COOLDOWN. `oc_wake_watch.sh` collapses a burst of
#     messages into ONE ping via a cooldown file, and while suppressed it HOLDS
#     the lines rather than losing them -- correct for ordinary chatter, exactly
#     wrong for an urgent one, because it can delay a wake by up to five minutes.
#     Clearing the cooldown makes the watcher's next tick (<=2 s) deliver.
#
#  2. FIRES ITS OWN WAKE, carrying the content. The watcher's wake text is the
#     generic "check inbox" signal and its body is deliberately tiny because a
#     long wake does not survive the trip into session.prompt. For an interrupt
#     the CONTENT is the point, so the text is written to a file and the wake
#     names that file -- short enough to arrive, specific enough to act on.
#
#  3. KEEPS THE RAW TEXT ON DISK. /tmp/oc_interrupt.txt is the record, so the
#     message survives even if both wakes are somehow missed; the next turn
#     reads the inbox anyway and the line is in there too.
#
# WHAT IT CANNOT DO, stated so it is not oversold: it cannot inject MID-TURN.
# This serve's v2 `/api/session/*/prompt` family admits and never persists --
# verified 2026-09-30, HTTP 200 with zero messages added -- so `--steer` is a
# silent no-op and `--async` is the only path known to deliver. An interrupt
# therefore lands at the NEXT TURN BOUNDARY, which for an in-flight turn means
# as soon as the current tool call finishes. Delivering durably at a boundary
# beats injecting instantly and losing the message.
# ─────────────────────────────────────────────────────────────────────────────
# ── SESSION SCOPING (owner, 2026-11-30: "make EVERYTHING session scoped") ─────
# Every path below used to be global, and every agent here shares one HOME and
# one opencode server — so a global path is a message bus between agents. That
# is how Felicity's session read Gideon's owner messages and replied to them.
# The state now lives under the session id that owns it. No session id, no state:
# falling back to a shared path is what caused the leak in the first place.
_PIN = os.path.expanduser("~/.local/state/opencode/openbot_session")


def _session_scope(sid=None):
    """Directory holding this session's tele state; empty string when unknown."""
    sid = sid or os.getenv("OC2_SESSION") or ""
    if not sid and os.path.exists(_PIN):
        try:
            sid = open(_PIN).read().strip()
        except OSError:
            sid = ""
    if not sid:
        return ""
    d = os.path.expanduser(f"~/.local/state/opencode/sessions/{sid}")
    os.makedirs(d, exist_ok=True)
    return d


SCOPE_DIR = _session_scope()
INBOX_FILE = os.path.join(SCOPE_DIR, "inbox.jsonl") if SCOPE_DIR else ""
INTERRUPT_FILE = os.path.join(SCOPE_DIR, "interrupt.txt") if SCOPE_DIR else ""
COOLDOWN_FILE = (os.path.join(SCOPE_DIR, "wake.last") if SCOPE_DIR
                  else os.path.expanduser("~/.local/share/opencode/wake.last"))
WAKE_LOG = os.path.join(SCOPE_DIR, "wake.log") if SCOPE_DIR else "/tmp/main_wake.log"
OC_SEND = os.path.expanduser("~/.local/lib/ocbridge/oc_send.js")
BUN = os.path.expanduser("~/.local/bin/bun")


# --- opencode 2.0 ---------------------------------------------------------
# v2 runs a MANAGED background service described by ~/.local/state/opencode/service.json
# (url + HTTP Basic password). Resolve it lazily so a service restart is picked up.
def _oc2_service():
    import json as _json
    p = os.path.expanduser("~/.local/state/opencode/service.json")
    d = _json.load(open(p))
    return d["url"].rstrip("/"), d["password"]


def _oc2_background(sid):
    """Move a session's running foreground tools into background observation (v2).

    This is the API behind the TUI's Ctrl-B: the running shell command keeps
    executing, but the tool slot frees so the turn can take the next message
    instead of waiting for the command to finish. Idle sessions are a no-op.
    """
    import base64 as _b64, urllib.request as _u
    url, pw = _oc2_service()
    req = _u.Request(f"{url}/api/session/{sid}/background", method="POST")
    req.add_header("Authorization", "Basic " + _b64.b64encode(
        f"opencode:{pw}".encode()).decode())
    with _u.urlopen(req, timeout=10) as r:
        return r.status


def _oc2_abort(sid):
    """Interrupt a session's running turn on the v2 service.

    v2 collapses the old two-step abort: `POST /api/session/{id}/interrupt` is the
    Escape-Escape path that ends the turn (v1's `/session/{id}/abort` no longer exists).
    Auth is HTTP Basic and the service URL is read from the descriptor, never hardcoded.
    """
    import base64 as _b64, urllib.request as _u
    url, pw = _oc2_service()
    req = _u.Request(f"{url}/api/session/{sid}/interrupt", method="POST")
    req.add_header("Authorization", "Basic " + _b64.b64encode(
        f"opencode:{pw}".encode()).decode())
    with _u.urlopen(req, timeout=10) as r:
        return r.status

# --- end opencode 2.0 -----------------------------------------------------


# Bob types it both ways; matching only the correct spelling would silently treat
# a typo as an ordinary message, which is the opposite of what an urgent channel
# must do.
INTERRUPT_CMDS = ("/interrupt", "/interupt")

# ★★★ /kill -- INTERRUPT *AND* FORCE-KILL (owner, 2026-09-30).
#
# Owner: *"add a new command called /kill that interupts and kills whatever ur running and wakes u
# up to look at tele"*.
#
# ★ THE TWO COMMANDS DIFFER IN HOW HARD THEY STOP, and that difference is the whole feature:
#   /interrupt  -- ends the current turn and DELIVERS the message. A long tool is TERMINATED
#                  (SIGTERM, then SIGKILL) because that is the only way to free the turn in this
#                  runtime; see sweep_running_commands(). A command that traps SIGTERM and keeps
#                  running can survive the grace window.
#   /kill       -- SIGKILL ONLY, immediately, and NO grace. Nothing gets to trap or clean up.
#                  Use it when an interrupt did not take, or when the command must stop NOW.
#
# ⚠️ WHAT NEITHER CAN DO, MEASURED AND RESEARCHED, so it is not promised again:
#   A running tool call CANNOT BE DETACHED AND LEFT ALIVE. opencode's bash tool spawns with
#   `detached: true` and its abort finalizer signals the child; there is no mid-flight detach
#   (feature request #33310 adds an opt-in `run_in_background` for commands started that way --
#   it is deliberately NOT a detach). So "pause it and keep it running while you answer" is not
#   available. The free-the-turn action is necessarily a stop.
#   ⇒ The way to have a long command not block the turn at all is to never start it in the
#   foreground: `ocbg "<command>"` runs it under a transient systemd unit and WAKES this session
#   when it finishes. That is the backgrounding the owner asked for, and it is a launcher, not a
#   detacher.
KILL_CMDS = ("/kill",)


CONTROL_PREFIXES = ("/status", "/agent-status", "/agentstatus", "/pause", "/pause-agents",
                    "/pauseagents", "/pause-all", "/pauseall", "/resume", "/resume-agents",
                    "/resumeagents", "/resume-all", "/resumeall", "/agents", "/commands", "/help",
                    "/save-agy", "/save_agy", "/saveagy", "/save-claude", "/save_claude", "/saveclaude")

# ★★★ /commands — the whole command surface in one message (owner, 2026-10-30:
# *"add a new command called /commands that shows all the available commands and a 10 word
# description of what it does"*). Keep every description at ten words or fewer, and keep this
# table the single source of truth: if a command is added anywhere else, it gets a line here.
COMMAND_TABLE = [
    ("/commands", "Show every Telegram command, with a ten word description"),
    ("/status", "Fleet health: agents, sessions, timers, browsers"),
    ("/agents", "List which agents are running, paused or locked"),
    ("/pause", "Hard-pause Gideon (or /pause <agent>)"),
    ("/pause <agent>", "Hard-pause one agent: marker, timers, pane, browser"),
    ("/pause-agents", "Hard-pause every agent except Gideon"),
    ("/pause-all", "Hard-pause every agent including Gideon"),
    ("/resume", "Bring Gideon back to life"),
    ("/resume <agent>", "Resume one paused agent"),
    ("/resume-agents", "Resume every unlocked agent"),
    ("/resume-all", "Resume every agent, locked ones stay paused"),
    ("/free", "Route this agent to free AI, stop paying"),
    ("/free <agent>", "Route one named agent to free AI"),
    ("/free-all", "Route every agent to free AI"),
    ("/paid", "Route this agent back to paid DeepSeek"),
    ("/paid <agent>", "Route one named agent back to paid DeepSeek"),
    ("/paid-all", "Route every agent back to paid DeepSeek"),
    ("/route", "Show every agent's current free or paid route"),
    ("/save-agy", "Spawn Antigravity session to investigate and save failing agents"),
    ("/save-claude", "Spawn Claude worker session to investigate and save failing agents"),
    ("/interrupt", "Stop the current turn, then deliver the message"),
    ("/kill", "SIGKILL the running command now, no grace"),
]


def _control_command(text):
    """Owner's tele controls (2026-10-21): /status, /pause, /pause-all, /resume, /resume-all.

    These run HERE and answer immediately — they must not wait for a session turn, and a
    paused agent cannot be woken to answer. Returns (kind, arg) or None.
    """
    t = (text or "").strip()
    low = t.lower()
    if low in ("/commands", "/help"):
        return ("commands", "")
    if low in ("/status", "/agent-status", "/agentstatus"):
        return ("status", "")
    if low in ("/agents", "/agents-list", "/agentslist", "/list"):
        return ("list", "")
    if low in ("/pause-all", "/pauseall"):
        return ("pause_all", "")
    if low in ("/pause-agents", "/pauseagents"):
        return ("pause_agents", "")
    if low.startswith("/pause "):
        return ("pause_one", t.split(None, 1)[1].strip())
    if low == "/pause":
        return ("pause_one", "gideon")
    if low.startswith("/pause") and len(low) > len("/pause"):
        target = low[len("/pause"):].lstrip(" _-")
        if target:
            return ("pause_one", target)
    if low in ("/resume-all", "/resumeall"):
        return ("resume_all", "")
    if low in ("/resume-agents", "/resumeagents"):
        return ("resume_agents", "")
    if low.startswith("/resume "):
        return ("resume_one", t.split(None, 1)[1].strip())
    if low == "/resume":
        return ("resume_one", "gideon")
    if low.startswith("/resume") and len(low) > len("/resume"):
        target = low[len("/resume"):].lstrip(" _-")
        if target:
            return ("resume_one", target)
    for pfx in ("/save-agy", "/save_agy", "/saveagy"):
        if low == pfx or low.startswith(pfx + " "):
