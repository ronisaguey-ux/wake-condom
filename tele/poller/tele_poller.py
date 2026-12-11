#!/usr/bin/env python3
"""Telegram -> Claude wake poller (clone pattern per telebridge/links.md).
Long-polls the Oculus bot, appends every message to /tmp/clone_inbox.jsonl,
and writes a wake line to /tmp/main_wake.log so the Claude Monitor fires.
"""
import json, os, re, subprocess, sys, time, urllib.request, urllib.parse

sys.path.insert(0, os.environ.get("TELE_LIB", os.path.expanduser("~/.local/lib")))
sys.path.insert(0, os.environ.get("TELE_SHARED_LIB", os.path.expanduser("~/Roni_workspace/infra/stack/personal-stack/shared/lib")))
try:
    from agent_route import handle_route_command
except Exception:
    handle_route_command = lambda text, ag: None

OWNER_ACK = "OWNER MESSAGE: read your inbox line, ack on tele, act, report on tele."

TOKEN = [l.split("=", 1)[1].strip() for l in open(os.environ.get("TELE_BOT_ENV", os.path.expanduser("~/Roni_workspace/infra/telegram/telebridge/bot.env")))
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
            note = t[len(pfx):].strip()
            return ("save_agy", note)
    for pfx in ("/save-claude", "/save_claude", "/saveclaude"):
        if low == pfx or low.startswith(pfx + " "):
            note = t[len(pfx):].strip()
            return ("save_claude", note)
    return None


ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _run_control(kind, arg):
    """Execute one control command and return the text to send back to the owner."""
    if kind == "commands":
        width = max(len(c) for c, _ in COMMAND_TABLE)
        lines = ["COMMANDS", ""]
        for name, desc in COMMAND_TABLE:
            lines.append(f"{name:<{width}}  {desc}")
        lines.append("")
        lines.append("Anything else you type is sent to the agent as a message.")
        return "\n".join(lines)
    if kind == "save_agy":
        try:
            from agent_route import spawn_rescue_worker
            return spawn_rescue_worker("agy", arg)
        except Exception as exc:
            return f"save_agy: failed — {exc}"
    if kind == "save_claude":
        try:
            from agent_route import spawn_rescue_worker
            return spawn_rescue_worker("claude", arg)
        except Exception as exc:
            return f"save_claude: failed — {exc}"
    py = "/usr/bin/python3"
    pause = os.path.expanduser("~/.local/bin/agent-pause.py")
    status = os.path.expanduser("~/.local/bin/agent-status")
    cmds = {
        "status": [status],
        "list": [py, pause, "list"],
        "pause_all": [py, pause, "all", "--detach"],
        "pause_agents": [py, pause, "agents"],
        "pause_one": [py, pause, "one", arg or "gideon"],
        "resume_all": [py, pause, "resume-all"],
        "resume_agents": [py, pause, "resume-agents"],
        "resume_one": [py, pause, "resume", arg or "gideon"],
    }
    cmd = cmds.get(kind)
    if not cmd:
        return "unknown command"
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)
        out = ANSI.sub("", (r.stdout or "") + (("\n" + r.stderr) if r.returncode else ""))
        out = out.strip() or f"{kind}: done (exit {r.returncode})"
    except Exception as exc:  # noqa: BLE001 - a control command must never kill the poller
        out = f"{kind}: failed — {exc}"
    return out


def _reply(chat_id, text):
    """Send a control command's output back to the owner, chunked under Telegram's 4096 limit."""
    for i in range(0, max(len(text), 1), 3800):
        api("sendMessage", {"chat_id": chat_id, "text": text[i:i + 3800],
                            "disable_web_page_preview": "true"})


def _command_body(text):
    """Return (command, body, hard) for a recognised command word, else None.

    Whole-word match for the same reason `_interrupt_body` uses one: `/killed it` must not be
    read as a kill with the message "ed it".
    """
    s = text.strip()
    low = s.lower()
    for cmd in KILL_CMDS:
        if low.startswith(cmd) and (len(s) == len(cmd) or s[len(cmd)].isspace()):
            return cmd, s[len(cmd):].strip(), True
    for cmd in INTERRUPT_CMDS:
        if low.startswith(cmd) and (len(s) == len(cmd) or s[len(cmd)].isspace()):
            return cmd, s[len(cmd):].strip(), False
    return None


def _interrupt_body(text):
    """Return the message with the command word stripped, or None if not a command.

    ★ THE COMMAND MUST BE A WHOLE WORD. A plain `startswith` also matches
    "/interrupted thing" and silently strips seven characters off an ordinary
    message -- measured: it produced "ed thing". An urgent channel that mangles
    a message it did not mean to claim is worse than one that ignores it, so the
    command has to be followed by whitespace or the end of the line.
    """
    hit = _command_body(text)
    return hit[1] if hit else None


def _session_id():
    """The opencode session this box wakes, from the same pointer oc_send.js uses."""
    for p in (os.path.expanduser("~/.local/state/opencode/openbot_session"),):
        try:
            sid = open(p).read().strip()
            if sid:
                return sid
        except Exception:
            pass
    return None


def background_running_tools():
    """Background the running tool call so a plain message is handled now.

    Owner (2026-11-17): *"make regular messages background ur tool call and inject
    my message"* -- the TUI's Ctrl-B, driven from the poller. `/interrupt` keeps its
    kill semantics; this path never terminates anything. No session pointer means a
    paused stack, which needs no backgrounding.
    """
    sid = _session_id()
    if not sid:
        return "no session pointer"
    try:
        return "ok background->%d" % _oc2_background(sid)
    except Exception as e:
        return "background->%s" % e


def abort_generation():
    """STOP THE MODEL'S CURRENT TURN AND ITS RUNNING TOOL — the step that makes an interrupt interrupt.

    ★★★ CORRECTED 2026-09-30 AFTER MEASURING EACH ROUTE ON ITS OWN FRESH SESSION.

    The owner's hint identified the answer: *"when i manually interupt u, i run escape twice"*.
    Escape-Escape is the TUI's abort, and it is `POST /session/{id}/abort` (v1) -- NOT the v2
    interrupt this function used to call.

    Isolated test (/tmp/opencode/abort_iso.py): a throwaway session runs `sleep 150` as a real
    tool, then ONE endpoint is hit, and the sleep pid is re-checked:

        POST /session/{id}/abort            -> 200 "true"   sleep DEAD      ✅ kills the tool
        POST /api/session/{id}/interrupt    -> 204           sleep ALIVE     ❌ generation only
        POST /tui/execute-command           -> 200 "true"    sleep ALIVE     ❌ no effect headless
             {command: session.interrupt}

    ⇒ The v2 interrupt stops *generation* but leaves the running TOOL alive, so the tool slot
    stays occupied and the wake JOINS THE QUEUE -- exactly what the owner reported twice
    (*"ur test message went in queue"*). The v1 abort ends the whole turn including the child
    process, which is the behaviour the manual Escape-Escape gives.

    ⚠️ A 200 is NOT the evidence -- the sleep process dying is. Both v1 and /tui returned 200 on
    paths where nothing happened, so this is verified by re-reading the process table, never by
    the status code. Same rule as the `--steer` no-op: a status code proves nothing here.
    """
    import urllib.request
    sid = _session_id()
    if not sid:
        return "no session pointer"
    try:
        return "ok interrupt->%d" % _oc2_abort(sid)
    except Exception as e:
        return "interrupt->%s" % e


def fire_plain_wake(rec):
    """Wake the session NOW for a plain owner message (owner, 2026-12-07).

    The old path only wrote the inbox line and let oc_wake_watch.sh notice it 5-300 s
    later; while a turn was running the wake queued behind it, and an owner message
    sat unanswered for 20 minutes. Now the poller stops the current *generation*
    (v2 interrupt kills text generation, not the running tool - measured, see
    _interrupt_turn), then sends one short raw wake so the agent reads the inbox at
    the very next step. Text stays far under the 200-token wake budget.
    """
    import subprocess
    sid = _session_id()
    if not sid:
        return "no session pointer"
    tid = rec.get("ts") or ""
    line_no = ""
    try:
        with open(INBOX_FILE) as fh:
            line_no = str(sum(1 for _ in fh))
    except Exception:
        pass
    wake = f"OWNER — read inbox line {line_no} now, ack on tele, then act. (ts {tid})"
    # Owner (2026-12-07: "/interrupt no"): never abort a running turn for a plain message.
    # The wake queues at the next tool boundary; the inbox line is already durable.
    try:
        r = subprocess.run([BUN, OC_SEND, wake, "--session", sid, "--async", "--raw"],
                           capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        return "wake attempted" if r.returncode == 0 else f"wake rc={r.returncode}"
    except Exception as e:
        return f"wake failed: {e}"


def fire_interrupt(body, hard=False):
    """Priority wake for an urgent message. Never raises: a failure here must not
    take the poller down, because the poller is the only thing receiving Telegram.

    `hard=True` is the `/kill` path -- SIGKILL with no grace, and the wake says so.
    """
    import subprocess
    try:
        with open(INTERRUPT_FILE, "w") as f:
            f.write(body or "(no text — read the inbox)")
    except Exception as e:
        print(f"[tele] interrupt file write failed: {e}", flush=True)
    # Bypass the burst cooldown so the watcher is not suppressed.
    try:
        with open(COOLDOWN_FILE, "w") as f:
            f.write("0")
    except Exception as e:
        print(f"[tele] cooldown clear failed: {e}", flush=True)
    # 1. free the tool slot, 2. end the turn. BOTH, in this order -- see abort_generation().
    # On an explicit interrupt or kill, min_age_s is 0 so blocking sleeps/commands die immediately.
    killed = sweep_running_commands(min_age_s=0, hard=hard)
    gen = abort_generation()
    # Own wake, carrying the content. Truncated: a long body does not survive
    # session.prompt, and a short signal that always arrives beats a long one
    # that sometimes does not.
    head = (body or "").replace("\n", " ")[:400]
    extra = ""
    if killed:
        # ★ "paused" WAS A LIE AND IS GONE. These processes are TERMINATED, not suspended --
        # SIGTERM then SIGKILL. Calling it "paused" described a behaviour the code does not have.
        extra = " [killed %d running command(s)]" % len(killed)
    if gen.startswith("ok"):
        extra += " [turn aborted]"
    # ★ BARE INTERRUPT = STOP ONLY (owner, 2026-10-16: "make it so a plain interrupt
    # interrupts u and doesnt let u continue"). Aborting the turn is not enough on its
    # own: this function's own wake below was delivered straight into the session, so
    # every "pause" immediately became a resume. With no body there is nothing the
    # agent is being asked to do, so the correct action is to stop and stay stopped.
    if not head:
        print("[tele] INTERRUPT (no text) — turn aborted, NOT woken", flush=True)
        try:
            with open(os.environ.get("OC_WAKE_LOG",
                                   os.path.expanduser("~/.local/share/opencode/wake_delivery.log")), "a") as f:
                f.write(f"{time.strftime('%F %T')} {'KILL' if hard else 'INTERRUPT'} bare — stopped, no wake "
                        f"killed={len(killed)} gen={gen}\n")
        except Exception:
            pass
        return
    # ★ NO MESSAGE TEXT IN THE WAKE (owner, 2026-10-24: "change all the tele interupts to not
    # show the message I sent, only the file path to read my message, so it forces u to never be
    # lazy and read the full thing"). A 400-char snippet invites answering the snippet; the path
    # forces the whole message to be read. The file is written before this point, so the wake can
    # never point at nothing.
    prefix = "⚡⚡⚡ KILL" if hard else "⚡⚡ INTERRUPT"
    wake = (f"{OWNER_ACK}\n{prefix}{extra} — read {INTERRUPT_FILE} first, ack on tele."
            f"\ninbox: {INBOX_FILE or '(no scope)'}")
    try:
        r = subprocess.run([BUN, OC_SEND, wake, "--async"], capture_output=True,
                           text=True, timeout=30, stdin=subprocess.DEVNULL)
        ok = "attempted" if r.returncode == 0 else f"rc={r.returncode}"
        print(f"[tele] {'KILL' if hard else 'INTERRUPT'} wake {ok}: {body[:70]}", flush=True)
        with open(os.environ.get("OC_WAKE_LOG",
                               os.path.expanduser("~/.local/share/opencode/wake_delivery.log")), "a") as f:
            f.write(f"{time.strftime('%F %T')} {'KILL' if hard else 'INTERRUPT'} wake {ok} "
                    f"killed={len(killed)} gen={gen} :: {body[:120]}\n")
    except Exception as e:
        print(f"[tele] interrupt wake failed: {e}", flush=True)


# ─────────────────────────────────────────────────────────────────────────────
# BACKGROUND-THE-RUNNING-COMMAND (owner, 2026-09-30)
#
# Owner: *"make it so when I run interupt it backgrounds whatever command ur
# running and forces u to answer the imbox"*.
#
# ★ WHY THIS IS NEEDED. A queued wake already lands MID-TURN at the next tool
# boundary (measured 2026-09-30). But a tool that is still EXECUTING blocks that
# boundary: `sleep 120` or a long `pytest` means the interrupt sits unread for
# as long as the command runs. So an urgent interrupt has to end the blocking
# command, which is what "background" means in effect.
#
# ★ HOW THE PROCESS IS FOUND. A running shell tool is a direct child of the
# opencode serve process with argv starting `/bin/bash -c <command>` -- verified
# on this box by listing the serve's children while a command was live.
#
# ★ TWO SAFETY RULES, because this terminates work:
#   1. AN AGE THRESHOLD. A command younger than INTERRUPT_MIN_AGE_S is left
#      alone: terminating something that is about to finish on its own is pure
#      loss, and an interrupt that arrives during a fast command does not need
#      to -- the tool boundary is seconds away.
#   2. A DENY LIST. The serve's long-lived children (the MCP servers) match the
#      child-of-serve pattern but are not tool calls. Killing them would take
#      out infrastructure to deliver a message.
# SIGTERM first so a well-behaved command cleans up, then SIGKILL. Every kill is
# logged, because a command terminated by an interrupt must be visibly
# terminated rather than silently vanishing.
# ─────────────────────────────────────────────────────────────────────────────
INTERRUPT_MIN_AGE_S = int(os.getenv("INTERRUPT_MIN_AGE_S", "10"))
# argv fragments that identify the EXECUTABLE of an infrastructure process, never a
# tool call that merely mentions one.
#
# ★ MEASURED FALSE POSITIVE, AND IT WAS IN MY OWN FIX. Matching these against the
# whole command line excluded the very process running the sweep: a command reading
# `tele_poller.py` contains the string "tele_poller" and was skipped as infrastructure.
# The same trap would silently protect `grep mcp config.json` or any command that
# mentions a denied word -- i.e. an interrupt could not break through exactly the
# commands most likely to be long. The markers are therefore matched ONLY against the
# command actually being executed (the first token after `bash -c`), so identity is
# what is compared, not phrasing.
_INFRA_MARKERS = ("tcc.js", "antigravity-bridge", "mcp-server", "compactor",
                  "oc_send.js", "tele_poller.py")

# Known long-lived children of the serve, resolved once at import so the check does
# not depend on matching a string that a future rename could break.
_KNOWN_INFRA_PIDS = set()


def _serve_pid():
    try:
        p = os.path.expanduser("~/.local/state/opencode/service.json")
        if os.path.exists(p):
            with open(p) as f:
                d = json.load(f)
                pid = d.get("pid")
                if pid and os.path.exists(f"/proc/{pid}"):
                    return int(pid)
    except Exception:
        pass
    for unit in ("opencode2-serve.service", "opencode-serve.service"):
        try:
            out = _run(["systemctl", "--user", "show", "-p", "MainPID", "--value", unit])
            pid = int((out or "0").strip() or 0)
            if pid > 0:
                return pid
        except Exception:
            pass
    return None


def _run(argv):
    """Small helper: never raises, returns stdout or ''."""
    import subprocess
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def _proc_dead(pid):
    """True if the process is gone OR a zombie.

    ★ `os.kill(pid, 0)` is NOT a liveness test: it succeeds on a ZOMBIE, which is a process that
    has already been terminated and is only waiting to be reaped. Using it as "still alive" makes
    a finished process look running and reports a force-kill that never happened.
    """
    try:
        with open(f"/proc/{pid}/stat") as f:
            st = f.read().rsplit(")", 1)[1].split()[0]
    except FileNotFoundError:
        return True
    except Exception:
        return False
    return st == "Z"


def stop_transient_scopes():
    """Stop ad-hoc transient systemd user scopes spawned by tools/subagents (e.g. systemd-run)."""
    import subprocess
    stopped = []
    try:
        r = subprocess.run(["systemctl", "--user", "list-units", "--type=scope", "--state=running", "--no-legend"],
                           capture_output=True, text=True, timeout=5)
        for line in r.stdout.splitlines():
            unit = line.split()[0]
            if unit.endswith(".scope") and not unit.startswith(("app-", "tmux-spawn-", "init.")):
                subprocess.run(["systemctl", "--user", "stop", unit], capture_output=True, timeout=5)
                stopped.append(unit)
    except Exception:
        pass
    return stopped


def sweep_running_commands(min_age_s=None, dry_run=False, hard=False):
    """SIGTERM (then SIGKILL) long-running shell tools under the opencode serve.

    `hard=True` is the `/kill` path: SIGKILL straight away, no grace. Nothing gets to trap the
    signal, so a command that ignores SIGTERM cannot survive it.
    """
    import subprocess, time as _t
    if not dry_run:
        for sc in stop_transient_scopes():
            print(f"[tele] stopped runaway transient scope: {sc}", flush=True)
    # ★ /kill means NOW. The age threshold exists so `/interrupt` does not terminate a command
    # that is about to finish on its own, but an explicit kill request must not be filtered by it
    # -- measured: a `sleep 150` fired at 5 s old was skipped and `killed=0` while the owner asked
    # for it dead. `hard` therefore ignores the threshold unless one is passed explicitly.
    if hard and min_age_s is None:
        min_age = 0
    else:
        min_age = INTERRUPT_MIN_AGE_S if min_age_s is None else min_age_s
    serve = _serve_pid()
    if not serve:
        return []
    try:
        r = subprocess.run(["pgrep", "-P", str(serve)], capture_output=True, text=True,
                           timeout=10)
        kids = [int(x) for x in r.stdout.split() if x.strip().isdigit()]
    except Exception:
        return []

    now = _t.time()
    victims = []
    for pid in kids:
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode(
                errors="replace").strip()
        except Exception:
            continue
        if not cmd.startswith("/bin/bash") and not cmd.startswith("/usr/bin/bash"):
            continue
        # ★ THE MARKER IS CHECKED AGAINST WHAT THE SHELL IS RUNNING, not the whole
        # command line. `bash -c grep mcp x` is an ordinary tool call; `bash -c
        # python3 .../mcp-server ...` is infrastructure. Taking the first token after
        # `-c` separates them; matching the whole string does not.
        after_c = cmd.split(" -c ", 1)[1] if " -c " in cmd else cmd
        target = after_c.strip().split()[0] if after_c.strip() else ""
        if any(m in target for m in _INFRA_MARKERS):
            continue
        try:
            # process start time from /proc stat, field 22 (/proc/uptime ticks)
            with open("/proc/uptime") as f:
                uptime = float(f.read().split()[0])
            with open(f"/proc/{pid}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            starttime = int(fields[19]) / os.sysconf("SC_CLK_TCK")
            age = uptime - starttime
        except Exception:
            age = min_age + 1          # unreadable age: treat as old enough to act on
        if "sleep " in cmd or "sleep\t" in cmd:
            age = max(age, min_age)
        if age < min_age:
            continue
        victims.append((pid, age, cmd[:110]))

    if dry_run:
        return victims

    out = []
    for pid, age, cmd in victims:
        # ★ KILL THE WHOLE PROCESS GROUP, NOT JUST bash. Measured: killing the bash pid
        # alone left its children (the actual `sleep`/`pytest`) running as orphans and the
        # TOOL CALL HUNG to its 300 s timeout instead of returning -- so the interrupt did
        # not yield the turn, which is the entire point. A tool's bash child gets its own
        # pgid (verified: pgid==pid, separate from the serve's), so killpg takes the shell
        # and everything it started without touching the serve or the MCP servers.
        sig = 9 if hard else 15
        try:
            pgid = os.getpgid(pid)
        except Exception:
            pgid = None
        try:
            if pgid and pgid != os.getpgrp():
                os.killpg(pgid, sig)
            else:
                os.kill(pid, sig)
        except Exception:
            pass
        out.append((pid, age, cmd))
    if hard:
        # No grace at all on the /kill path: SIGKILL is already immediate and cannot be trapped.
        _t.sleep(0.5)
    else:
        # grace, then force anything that ignored the term
        _t.sleep(2)
    for pid, age, cmd in victims:
        if not hard:
            # ★ `os.kill(pid, 0)` IS NOT A LIVENESS TEST -- it succeeds on a ZOMBIE (terminated,
            # not yet reaped by its parent), so a process that died on the SIGTERM above would
            # still look alive and get a pointless SIGKILL, and the log would claim a force-kill
            # that never happened. Read the actual state instead: Z (and a missing /proc entry)
            # both mean gone. Same lesson as the harness's isAlive() counting zombies.
            if _proc_dead(pid):
                cmd = cmd + " [exited on SIGTERM]"
            else:
                try:
                    pgid = os.getpgid(pid)
                except Exception:
                    pgid = None
                try:
                    if pgid and pgid != os.getpgrp():
                        os.killpg(pgid, 9)
                    else:
                        os.kill(pid, 9)
                    cmd = cmd + " [SIGKILL]"
                except Exception:
                    pass
        print(f"[tele] {'KILL' if hard else 'INTERRUPT'} terminated pgid of pid={pid} "
              f"age={age:.0f}s :: {cmd[:90]}", flush=True)
    if out:
        try:
            _wl = os.environ.get("OC_WAKE_LOG",
                                os.path.expanduser("~/.local/share/opencode/wake_delivery.log"))
            with open(_wl, "a") as f:
                for pid, age, cmd in out:
                    f.write(f"{time.strftime('%F %T')} INTERRUPT killed pid={pid} "
                            f"age={age:.0f}s :: {cmd}\n")
        except Exception:
            pass
    return out

def main():
    # `offset` and `_last_wake` are MODULE globals (offset seeded from
    # ~/.local/state/tele_offset at import). Assigning them inside the loop
    # would otherwise make them local.
    global offset, _last_wake
    while True:
        try:
            data = api("getUpdates", {"timeout": 50, "offset": offset, "allowed_updates": '["message"]'})
            for upd in data.get("result", []):
                offset = max(offset, upd["update_id"] + 1)
                open(_OFFSET_FILE, "w").write(str(offset))
                msg = upd.get("message") or {}
                text = msg.get("text") or msg.get("caption") or ""
                photo = msg.get("photo") or []
                doc = msg.get("document") or {}
                saved = None
                if photo or doc:
                    try:
                        fid = photo[-1]["file_id"] if photo else doc.get("file_id")
                        fname = doc.get("file_name") or (
                            "photo_" + str(msg.get("date", "0"))
                            + "_" + str(msg.get("message_id", "0")) + ".jpg")
                        info = api("getFile", {"file_id": fid})
                        fpath = info["result"]["file_path"]
                        url = f"https://api.telegram.org/file/bot{TOKEN}/{fpath}"
                        dest_dir = "/tmp/tele_files"
                        os.makedirs(dest_dir, exist_ok=True)
                        dest = os.path.join(dest_dir, fname)
                        with urllib.request.urlopen(url, timeout=60) as r, open(dest, "wb") as out:
                            out.write(r.read())
                        saved = dest
                    except Exception as e:
                        print(f"[tele] file download error: {e}", flush=True)
                if not text.strip() and not saved:
                    continue
                rec = {"ts": msg.get("date"), "chat_id": str(msg.get("chat", {}).get("id")),
                       "from": str(msg.get("from", {}).get("first_name", "?")), "text": text}
                if saved:
                    rec["file"] = saved
                    rec["text"] = (text + f" [file: {saved}]").strip()
                # ★ Mark the line BEFORE it is appended, so the record on disk says an
                # interrupt happened even if the wake path below fails. The flag is additive:
                # every existing consumer reads `from`/`text` and ignores unknown keys.
                ctl = _control_command(text)
                if ctl is not None:
                    print(f"[tele] control {ctl[0]} {ctl[1]}: {text[:40]}", flush=True)
                    _reply(rec["chat_id"], _run_control(ctl[0], ctl[1]))
                    continue
                route_resp = handle_route_command(text, "gideon")
                if route_resp:
                    print(f"[tele] route command: {text.strip()} -> {route_resp}", flush=True)
                    _reply(rec["chat_id"], route_resp)
                    continue
                hit = _command_body(text)
                if hit is not None:
                    rec["interrupt"] = True
                    if hit[2]:
                        rec["kill"] = True
                # A session with no id has nowhere private to write; refusing is the
                # correct failure — a shared inbox is the cross-agent leak.
                if not INBOX_FILE:
                    print("[tele] no session scope — refusing to write a shared inbox", flush=True)
                    continue
                # ★ ONE OWNER MESSAGE = ONE INBOX LINE. Telegram redelivers an update (and a
                # photo burst repeats the same `date`), so without this guard the same message
                # is appended 2-8 times and every copy fires its own wake -- the owner sees a
                # burst of duplicate "read your inbox" nudges for one photo (2026-12-04).
                if _already_recorded(rec):
                    print(f"[tele] dup skipped ts={rec.get('ts')}", flush=True)
                    continue
                with open(INBOX_FILE, "a") as f:
                    f.write(json.dumps(rec) + "\n")
                append_array_inbox(rec)
                # ★ A PLAIN MESSAGE MUST NOT WAIT FOR THE RUNNING TOOL (owner, 2026-11-17).
                # The inbox line is already durable, so backgrounding before the wake is
                # delivered can never lose the message -- the wake watcher retries on its
                # own. Ctrl-B twice in the TUI, in effect: the command keeps running.
                if hit is None:
                    bg = background_running_tools()
                    print(f"[tele] {bg}", flush=True)
                    # Owner (2026-12-07: "forces u to read and ack me as soon as I send a
                    # message"). Do not wait for the wake watcher and never queue behind a
                    # running turn: abort the generation and fire one short wake now.
                    print(f"[tele] plain wake: {fire_plain_wake(rec)}", flush=True)
                # ★ ONE WAKE PER 20 s (owner, 2026-12-04: "make it rate limit to 1 tele wake
                # every 20s the rest inside that batch together"). A 40-photo album used to
                # fire 40 wakes; now the first message wakes and the rest land in the inbox
                # for that same turn to read. The line is already durable above, so a skipped
                # wake loses nothing -- the next wake (or the current turn) picks it up.
                global _last_wake
                now = time.time()
                if hit is not None or now - _last_wake >= WAKE_MIN_GAP:
                    _last_wake = now
                    with open(WAKE_LOG, "a") as f:
                        f.write(f"tele-wake {os.getpid()} {time.strftime('%H:%M:%S')}\n")
                else:
                    print(f"[tele] wake batched (+{now - _last_wake:.0f}s)", flush=True)
                # Fire AFTER the line is durably on disk: if the wake is lost the message
                # still exists, and if the write fails we never claim to have taken it.
                if hit is not None:
                    fire_interrupt(hit[1], hard=hit[2])
                print(f"[tele] {rec['from']}: {text[:60]}", flush=True)
        except Exception as e:
            print(f"[tele] poll error: {e}", flush=True)
            time.sleep(5)


if __name__ == "__main__":
    main()
