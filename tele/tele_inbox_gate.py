#!/usr/bin/env python3
"""tele_inbox_gate.py — Telegram wake gate for the opencode session (2026-09-08).

Shared gate used by every watcher of /tmp/clone_inbox.jsonl (oc_wake_watch.sh,
tele_session_monitor.sh, wake_check.sh, tele-monitors monitors.json monitor,
inbox_wake.py, opencode bootstrap.js). One implementation = one semantics.

GATE REMOVED 2026-09-08 (owner directive): the "/main"-only restriction is
dropped. A message now wakes if EITHER:
  1. its `text` starts with "/main" (explicit, back-compat), OR
  2. it is a genuine owner Telegram message (`from` == "Bob") — plain or not.
Machine/bridge/datalake/signup lines (which carry a `source` field and NOT a
real owner `from`) stay gated, so they can never double-fire against the
separate datalake watcher (`oc_datalake_wake.sh`) or re-wake the session.

Consumer contract
-----------------
stdin  : JSONL lines (a watcher's new-line slice, or a live `tail -F` stream).
stdout : one line per ACCEPTED message = its `text` field. For a "/main" line
         the literal "/main" + one following space are stripped (rest kept
         verbatim; a BARE "/main" prints one EMPTY line but still counts as
         accepted). For a plain owner message the full text is returned as-is.
         Rejected lines print NOTHING -> gated lines can never wake a monitor.
stderr : a single `gated (not owner / no /main)` line per rejected line.
exit   : 0 if at least one accepted line, 1 otherwise.

--count: print ONLY the number of accepted lines; no per-line stdout, no
         stderr gated lines. Exit 0. (Used by session-start nudges.)
"""
import json
import os
import re
import sys

# A BARE interrupt must stop the agent and nothing more. It used to be accepted
# like any owner message, so the interrupt text was fed straight back into the
# session and the agent woke up and carried on — the exact "interrupt doesn't
# keep it paused" complaint (owner, 2026-10-16). An interrupt WITH text is still
# delivered, because then the owner is asking for something.
BARE_INTERRUPT = re.compile(r"^/?(interupt|interrupt)$", re.I)


def is_bare_interrupt(text: str) -> bool:
    return bool(BARE_INTERRUPT.match((text or "").strip()))



def _owner_chat_id() -> str:
    """The owner's chat id, read once from the telebridge env file."""
    try:
        with open("/home/roni/Roni_workspace/infra/telegram/telebridge/bot.env", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("TELEGRAM_CHAT_ID="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def parse_text(raw_line):
    """Return (accepted, rest) for one inbox JSONL line.

    accepted = the line is a real owner message (`from` == "Bob") OR its `text`
    starts with "/main". rest = the text with "/main" + one following space
    removed for a "/main" line, the full trimmed text for a plain owner message,
    "" for a bare or empty message.
    """
    try:
        d = json.loads(raw_line)
    except Exception:
        d = None
    if not isinstance(d, dict):
        return False, None
    # ★ AN INTERRUPT LINE IS DELIVERED BY THE INTERRUPT CHANNEL, NOT HERE
    # (owner, 2026-10-24: "/interupt sends 2 messages, its redundant, make it
    # interupt and only send 1 message"). tele_poller marks the line it is about
    # to wake on, so this gate rejects it and the watcher advances its pointer
    # silently — one delivery, always the interrupt one.
    if d.get("interrupt") or d.get("kill"):
        return False, None
    text = d.get("text")
    # 1) "/main"-explicit (back-compat), stripped
    if isinstance(text, str):
        t = text.strip()
        if t.startswith("/main"):
            rest = t[len("/main"):]
            if rest.startswith(" "):
                rest = rest[1:]
            return True, rest
    # 2) plain owner message — the gate removal (2026-09-08)
    # The owner renamed himself in the chat ("Emperor Bob the leader of token
    # rape"), so an exact match on "Bob" gated every plain message and only the
    # /interrupt channel (which carries its own wake) got through. Any sender
    # whose name contains "bob" is the owner; machine lines carry a `source`
    # field and are still gated.
    sender = d.get("from")
    # The display name is not identity: the owner renamed himself "RS SYSTEMS"
    # on 2026-11-15 and every plain message was gated, because the check looked
    # for "bob" in the name. The chat id is stable, so it decides now; the name
    # test stays only as a fallback for older lines that carry no chat_id.
    owner_chat = os.environ.get("TELEGRAM_CHAT_ID") or _owner_chat_id()
    by_chat = bool(owner_chat) and str(d.get("chat_id") or "") == str(owner_chat)
    is_owner = ((by_chat or (isinstance(sender, str) and "bob" in sender.lower()))
                and not d.get("source"))
    if is_owner:
        body = text.strip() if isinstance(text, str) else ""
        # A bare interrupt is a STOP, not a prompt: never feed it back in.
        if is_bare_interrupt(body):
            return False, None
        return True, body
    return False, None


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--count":
        count = 0
        for raw in sys.stdin:
            if not raw.strip():
                continue
            if parse_text(raw)[0]:
                count += 1
        print(count)
        sys.exit(0)
    matched = False
    for raw in sys.stdin:
        if not raw.strip():
            continue
        ok, rest = parse_text(raw)
        if ok:
            matched = True
            print(rest, flush=True)
        else:
            # Distinct wording per cause: a bare interrupt is rejected ON PURPOSE
            # (it must stop the agent, never become a prompt), so lumping it in
            # with "not an owner message" would send the next reader hunting a
            # delivery bug that does not exist.
            text = ""
            try:
                maybe = json.loads(raw)
                if isinstance(maybe, dict):
                    text = maybe.get("text") or ""
            except Exception:
                pass
            if is_bare_interrupt(text):
                print("gated (bare interrupt — stops the agent, never wakes it)", file=sys.stderr, flush=True)
            elif "interrupt" in raw or '"kill"' in raw:
                print("gated (interrupt line — the interrupt channel delivers it)", file=sys.stderr, flush=True)
            else:
                print("gated (not an owner message and no /main)", file=sys.stderr, flush=True)
    sys.exit(0 if matched else 1)


if __name__ == "__main__":
    main()
