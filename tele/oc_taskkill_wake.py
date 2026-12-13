#!/usr/bin/env python3
"""Wake the session on every task killed for inactivity.

Owner, 2026-09-28: *"it gets killed and the user gets 'There was an issue with your request, it
is getting investigated' and have it so u wake up on every kill, investigate and fix when
necessary, create a custom monitor for that"*.

★ A KILL IS EVIDENCE OF A BUG, which is why it must reach a human rather than only a log. A
task that wedged holding memory is not a normal failure — it is a task that stopped making
progress while the machine paid for it. Something in that path is wrong, and the kill record
carries what is needed to find it (label, pid, cmdline, idle time, RSS).

★ HOLD, NEVER ADVANCE, on a suppressed batch. The same rule the other watchers here learned
the expensive way: advancing the watermark while suppressing delivery loses the event
permanently. Both the calendar watcher and the inbox watcher were fixed for exactly this.
"""

import json
import os
import subprocess
import time
from pathlib import Path

# ★ MORE THAN ONE PRODUCT KILLS TASKS. The owner asked to be woken on EVERY kill, and each
# repo's watchdog writes its own log — so watching one file would make every kill in the other
# product silent, which is exactly the failure the monitor exists to prevent.
# OC_TASKKILL_LOGS takes a colon-separated list; the default watches both.
def _workspace_root() -> Path:
    """Find the real workspace.

    ★ HOME IS NOT THE WORKSPACE. `Path.home()` is /home/roni-saguey, but the repos live under
    /home/roni/Roni_workspace. Building these paths from `Path.home()` pointed the watcher at
    /home/roni-saguey/Roni_workspace/... which DOES NOT EXIST — so the monitor watched nothing
    and could never fire, which is silence wearing a monitor's clothes. This is the same trap
    already recorded for the orchestrator's defaults; discovery order mirrors it.
    """
    env = os.environ.get("OC_WORKSPACE") or os.environ.get("ORCH_WORKSPACE")
    if env and Path(env).is_dir():
        return Path(env)
    override = os.environ.get("TASKKILL_WORKSPACE")
    candidates = [Path(override)] if override else [Path("/home/roni/Roni_workspace"), Path.home() / "Roni_workspace", Path.home() / "workspace"]
    for candidate in candidates:
        if candidate.is_dir():
            return candidate
    return Path.home() / "Roni_workspace"


_WORKSPACE = _workspace_root()
_DEFAULT_LOGS = [
    str(_WORKSPACE / "helpotron" / "data_lake" / "task_kills.jsonl"),
    str(_WORKSPACE / "t2b" / "roofing-lead-bot" / "data" / "task_kills.jsonl"),
]
_env_logs = os.environ.get("OC_TASKKILL_LOGS", "")
KILL_LOGS = [Path(x) for x in (_env_logs.split(os.pathsep) if _env_logs else _DEFAULT_LOGS)]
# Backwards compatibility: the original single-log var still overrides everything.
if os.environ.get("HELPOTRON_KILL_LOG"):
    KILL_LOGS = [Path(os.environ["HELPOTRON_KILL_LOG"])]
STATE = Path(os.environ.get("OC_TASKKILL_STATE", str(Path.home() / ".local/share/opencode/taskkill_wake.line")))
LOCK = Path(os.environ.get("OC_TASKKILL_LOCK", "/tmp/opencode_taskkill_wake.lock"))
POLL = float(os.environ.get("OC_TASKKILL_POLL", "15"))
COOLDOWN = float(os.environ.get("OC_TASKKILL_COOLDOWN", "60"))
BUN = os.environ.get("OC_TASKKILL_BUN", str(Path.home() / ".local/bin/oc_send"))
INBOX = os.environ.get("OC_TASKKILL_INBOX", str(Path.home() / "Roni_workspace" / "telebridge"))


def held_lock() -> bool:
    """One instance only — two watchers would double-wake and double-deliver."""
    try:
        if LOCK.exists():
            pid = int(LOCK.read_text().strip() or 0)
            if pid:
                os.kill(pid, 0)
                return True
        LOCK.write_text(str(os.getpid()))
        return False
    except Exception:
        return False


def read_watermarks() -> dict:
    """Per-log line counts, so one file advancing cannot hide another's kills.

    The original format was a single integer. A dict is used now, and a bare integer read from
    an old state file is migrated onto the FIRST log (the one it was tracking) rather than
    discarded — losing the watermark would replay the entire kill history as if it just
    happened.
    """
    try:
        raw = STATE.read_text().strip()
    except Exception:
        return {}
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        if isinstance(data, dict):
            return {str(k): int(v) for k, v in data.items()}
    except Exception:
        pass
    try:
        return {str(KILL_LOGS[0]): int(raw)}
    except Exception:
        return {}


def write_watermarks(marks: dict) -> None:
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(marks))
    except Exception as e:  # noqa: BLE001
        print(f"[taskkill-wake] could not write watermark: {e}", flush=True)


def new_kills() -> tuple[list[dict], dict]:
    """Every kill not yet reported, across all watched logs.

    Returns the records and the updated watermark map. A record carries its source log so the
    wake text can say which product it came from — "a task was killed" is much less useful than
    knowing whether it was helpotron or t2b.
    """
    marks = read_watermarks()
    fresh: list[dict] = []
    updated = dict(marks)
    for log in KILL_LOGS:
        key = str(log)
        if not log.exists():
            continue
        try:
            lines = [l for l in log.read_text(errors="replace").splitlines() if l.strip()]
        except Exception:
            continue
        start = int(marks.get(key, 0))
        # A truncated or rotated file restarts the count; do not silently skip past it. Only
        # rewind when the file is SHORTER than the watermark, which means it was replaced.
        if start > len(lines):
            start = 0
        for line in lines[start:]:
            try:
                rec = json.loads(line)
            except Exception:
                continue
            # Name the PRODUCT, not the directory. The path is the only thing that
            # distinguishes the two logs, and "data" or "roofing-lead-bot" tells the reader
            # nothing about which product a kill happened in — which is the first thing worth
            # knowing when deciding whether it needs fixing.
            low = str(log).lower()
            rec.setdefault("source",
                           "helpotron" if "helpotron" in low
                           else "t2b" if "t2b" in low
                           else log.parent.parent.name or log.parent.name)
            fresh.append(rec)
        updated[key] = len(lines)
    return fresh, updated


def wake(records: list[dict]) -> bool:
    """Tell the session about the kills. Returns True when delivery was attempted."""
    parts = [f"⚡ {len(records)} task(s) killed for inactivity — investigate.\n"]
    for r in records[:5]:
        parts.append(
            f"• [{r.get('source', '?')}] {r.get('label')} (pid {r.get('pid')}) "
            f"idle {r.get('idle_seconds')}s, rss {r.get('rss_mb')}MB, "
            f"ran {r.get('ran_seconds')}s\n"
            f"  cmd: {str(r.get('cmdline'))[:120]}\n"
            f"  reason: {r.get('reason')}"
        )
    text = "\n".join(parts)
    if "--probe" in sys.argv:
        # Probe mode: print the wake text; wake-condom delivers it.
        print(text, flush=True)
        return True
    try:
        # `--async` starts the run AND returns immediately. `--no-reply` would append the
        # message and start NOTHING, which is the bug that made every earlier wake inert.
        # ★ ARGUMENT ORDER MATTERS: oc_send.js is `<text> [flags]`. Passing `--async` first
        # makes it parse the flag and then treat the message as a flag-position argument.
        proc = subprocess.run(
            ["node", BUN, text, "--async"],
            capture_output=True, text=True, timeout=60,
        )
        if proc.returncode != 0:
            print(f"[taskkill-wake] oc_send failed rc={proc.returncode}: "
                  f"{(proc.stderr or '').strip()[:200]}", flush=True)
        return proc.returncode == 0
    except Exception as e:  # noqa: BLE001
        print(f"[taskkill-wake] delivery failed: {e}", flush=True)
        return False


def main() -> int:
    if held_lock():
        print("[taskkill-wake] another instance is running", flush=True)
        return 0
    last_wake = 0.0
    print("[taskkill-wake] watching for killed tasks", flush=True)
    while True:
        try:
            fresh, marks = new_kills()
            if fresh:
                now = time.time()
                if now - last_wake < COOLDOWN:
                    # HOLD: nothing is stamped, so the batch is re-evaluated, not consumed.
                    time.sleep(POLL)
                    continue
                if wake(fresh):
                    last_wake = now
                    write_watermarks(marks)
                    print(f"[taskkill-wake] woke for {len(fresh)} kill(s)", flush=True)
                else:
                    # Delivery failed — do NOT advance, so the next poll retries.
                    print("[taskkill-wake] delivery failed; holding watermark", flush=True)
            # Nothing new: the watermark already IS the tip, so there is nothing to do.
            # (Deliberately no "advance anyway" branch — that would consume events.)
        except Exception as e:  # noqa: BLE001
            print(f"[taskkill-wake] error: {e}", flush=True)
        time.sleep(POLL)


if __name__ == "__main__":
    raise SystemExit(main())
