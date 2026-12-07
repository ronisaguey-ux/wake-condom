#!/usr/bin/env bash
# oc_oom_watch.sh — wake the main opencode session when this box runs out of
# memory, or is about to.
#
# Requested by the owner 2026-09-14 ("add a monitor that wakes u up on any
# oom"), right after a desktop freeze caused by heavy parallel load — swap hit
# 3919/4095 MB and the machine thrashed for a minute. The existing
# envy-mem-watchdog PAUSES the biggest process and does not tell anyone; this
# one exists purely to WAKE THE AGENT so it can act.
#
# Four signals, cheapest first:
#   1. KERNEL OOM KILL — the literal "any OOM" the owner asked for. Read from
#      the journal (`oom-kill:` / `Killed process`). Each event is reported
#      once, keyed on the kernel timestamp, so restarts never re-fire it.
#   2. MemAvailable under a floor — the honest "about to die" number, not
#      "free" (which is ~0 on a healthy Linux box because of page cache).
#   3. PSI `memory full avg10` — the actual stall signal. `full` counts time
#      when EVERY task was blocked on memory; a high value is the freeze
#      itself, already happening.
#   4. Swap nearly full WITH low available RAM — thrashing, no headroom left.
#
# Delivery reuses the oc_send pattern fixed the same day: `oc_send.js` WITHOUT
# `--no-reply` (with `--no-reply` the message is appended and sits inert until
# something else triggers a turn — a wake that needs someone at the keyboard is
# not a wake), and DETACHED via setsid, because a non-reply send blocks until
# the whole assistant run finishes and would park this watcher inside the run.
#
# Deliberately tiny: bash + awk over /proc. It must never be part of the
# problem it reports.

set -u
PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# ── Tunables ─────────────────────────────────────────────────────────────────
AVAIL_FLOOR_MB="${OOM_AVAIL_FLOOR_MB:-700}"     # MemAvailable below this = act
# PSI 15 is not pressure: swap full of cold pages plus 6.7GB available reads 15-25 on this
# box while nothing is actually waiting. 35 is a real stall (a third of all task time
# blocked on memory). Each wake is a full-context turn, so the cooldown is 1 h, not 4 min.
PSI_FULL_TRIP="${OOM_PSI_FULL:-35}"             # PSI memory full avg10 >= this
SWAP_PCT_TRIP="${OOM_SWAP_PCT:-95}"             # swap used% >= this ...
SWAP_FLOOR_MB="${OOM_SWAP_AVAIL_MB:-1200}"      # ... but only if RAM this tight
POLL_SEC="${OOM_POLL_SEC:-15}"   # 5s burned ~57min CPU over two days for no added safety; 15s x 4 consecutive = 1 min to notice
COOLDOWN_SEC="${OOM_COOLDOWN_SEC:-3600}"        # min gap between wakes (was 240: it woke every 4 min)
NEED_CONSEC="${OOM_CONSEC:-4}"                  # samples in a row before waking (was 2)
# A kernel OOM older than this is history, not news: report only what is happening NOW.
# Without it, any change to the matched set (a filter edit, log rotation) can promote an
# old line to "newest" and fire an alert for a kill the box already survived — measured:
# a 20:37 kill interrupted the owner at 22:13.
OOM_MAX_AGE_S="${OOM_MAX_AGE_S:-600}"

LOG="$HOME/.local/share/opencode/oom_watch.log"
STATE="$HOME/.local/share/opencode/oom_watch.state"
COOLDOWN_FILE="$HOME/.local/share/opencode/oom_watch.last"
# Overridable so the watcher can be exercised without firing a real wake into
# the live session — point OOM_SEND at /bin/echo and OOM_BUN at /bin/echo to
# print instead of send.
SEND="${OOM_SEND:-$HOME/.local/bin/oc_send}"
BUN="${OOM_BUN:-$HOME/.local/bin/bun}"

# ── Interrupt delivery (owner, 2026-10-13): "make memory pressure interrupt u
#    like an interrupt message cuz its highly important".
#
# Before this, `fire()` only queued an `--async` message. A queued wake lands at
# the next TOOL BOUNDARY, so a memory alert sat unread behind whatever long
# command was running — and when the box is thrashing, the long command IS the
# problem. So an OOM/pressure wake now also ends the current turn and its running
# tool, exactly like the Telegram /interrupt:
#
#   POST /session/{id}/abort   (v1 — measured to kill the running tool AND end the
#                               turn; the v2 interrupt stops generation only and
#                               leaves the tool slot busy, so the wake just queues)
#
# The message is still sent through oc_send so its CONTENT lands; the abort is
# what makes it land NOW. A 200 is not the evidence — the turn ending is.
# Session scoped (owner, 2026-11-30: "make EVERYTHING session scoped"): a fixed
# /tmp path let any agent's session read this wake's interrupt record.
INTERRUPT_FILE="${OOM_INTERRUPT_FILE:-$("$HOME/.local/bin/tele-scope" --key interrupt.txt 2>/dev/null)}"
[ -n "$INTERRUPT_FILE" ] || { echo "oc_oom_watch: no session scope" >&2; exit 1; }
SESSION_MARKER="${OOM_SESSION_MARKER:-$HOME/.local/state/opencode/openbot_session}"
SERVE_BASE="${OOM_SERVE:-}"  # v2: see oc2 abort below

_session_id() { tr -d '[:space:]' < "$SESSION_MARKER" 2>/dev/null || true; }

interrupt_wake() {
  local body="$1"
  printf '%s\n' "$body" > "$INTERRUPT_FILE" 2>/dev/null || log "interrupt: file write failed"
  local sid; sid=$(_session_id)
  if [ -z "$sid" ]; then
    log "interrupt: no session pointer at $SESSION_MARKER — delivered as a plain wake"
    return 0
  fi
  # v2: the interrupt endpoint is the Escape-Escape path that ends the turn.
  # oc2 reads the service URL + Basic password from the descriptor, so there is
  # no hardcoded port to go stale.
  local out
  out=$(timeout 15 oc2 abort "$sid" 2>&1 || echo "abort-failed")
  log "interrupt: $out (file: $INTERRUPT_FILE)"
}

mkdir -p "$(dirname "$LOG")"
log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }

if [ "${1:-}" = "--daemon" ]; then
  setsid nohup "$0" run >>"$LOG" 2>&1 < /dev/null &
  echo "oc_oom_watch: daemon pid $!"
  exit 0
fi

# Single instance — two watchers would double every alert.
LOCK="$HOME/.local/share/opencode/oom_watch.lock"
# A probe must not fight the running daemon for the lock.
if [ "${1:-}" != "--probe" ]; then
  exec 9>"$LOCK"
  flock -n 9 || { log "another instance holds the lock, exiting"; exit 0; }
fi

log "start: floor=${AVAIL_FLOOR_MB}MB psi_full=${PSI_FULL_TRIP} swap=${SWAP_PCT_TRIP}% cooldown=${COOLDOWN_SEC}s"

# ── The kernel's own OOM record. Each line carries a monotonic-ish kernel
#    timestamp; remember the last one seen so a restart does not re-report an
#    old kill forever. ─────────────────────────────────────────────────────────
LAST_OOM_TS=""
[ -f "$STATE" ] && LAST_OOM_TS=$(cat "$STATE" 2>/dev/null || true)

kernel_oom_since() {
  # Print any BOX-level OOM-kill lines newer than LAST_OOM_TS.
  #
  # ★ BOUND THE WINDOW. This used to read the WHOLE kernel journal (`journalctl -k`)
  # every POLL_SEC. Measured on this box: the unbounded call costs ~1.4s of CPU, and
  # at a 5s poll that is a permanent ~28% of a core — the watcher was helping cause the
  # very pressure it exists to report, on a 12-day journal with thousands of sandbox-OOM
  # lines. A 10-minute window returns the same useful data in 0.086s (16x cheaper),
  # because a 5-second poll can never need more history than that.
  #
  # ★ A CONTAINER hitting its own memory cap is NOT the box running out of memory.
  # The Vultr Aegis sandbox deliberately caps each task at 256MB, so an OOM-kill inside
  # a `docker-*` cgroup is the product working, not a threat — and it fires many times a
  # minute during a test run. Those lines carry `constraint=CONSTRAINT_MEMCG`,
  # `Memory cgroup`, or a `cpuset=docker-….scope`. Excluding them stops the watcher from
  # interrupting the owner for the sandbox doing its job.
  journalctl -k --no-pager -o short-iso --since "-10 min" 2>/dev/null \
    | grep -iE "oom-kill:|Out of memory: Killed process" \
    | grep -vE "Memory cgroup|constraint=CONSTRAINT_MEMCG|cpuset=docker-[0-9a-f]+\.scope|oom_memcg=/system\.slice/docker-" \
    | tail -n 20
}

memory_snapshot() {
  # Prints: <totalMB> <availMB> <swapTotalMB> <swapUsedPct>
  awk '
    /^MemTotal:/     { t=$2 }
    /^MemAvailable:/ { a=$2 }
    /^SwapTotal:/    { st=$2 }
    /^SwapFree:/     { sf=$2 }
    END {
      printf "%d %d %d %d\n", t/1024, a/1024, st/1024, (st>0 ? (st-sf)*100/st : 0)
    }' /proc/meminfo
}

psi_full_avg10() {
  # PSI reports `full avg10=0.00`; take the avg10 of the `full` line. The value
  # is a FLOAT, and bash arithmetic only speaks integers — so floor it here
  # rather than handing `[` a decimal and getting "integer expression expected".
  awk '/^full/ { for (i=1;i<=NF;i++) if ($i ~ /^avg10=/) { sub(/avg10=/,"",$i); printf "%d\n", $i } }' \
    /proc/pressure/memory 2>/dev/null || echo 0
}

top_consumers() {
  ps -eo rss,comm --sort=-rss 2>/dev/null | awk 'NR>1 && NR<=7 { printf "    %s %dMB\n", $2, $1/1024 }'
}

fire() {
  local kind="$1" detail="$2"
  local now; now=$(date +%s)
  local last=0
  [ -f "$COOLDOWN_FILE" ] && last=$(cat "$COOLDOWN_FILE" 2>/dev/null || echo 0)
  if [ "$((now - last))" -lt "$COOLDOWN_SEC" ]; then
    log "cooldown active ($((now-last))s < ${COOLDOWN_SEC}s), suppressed: $kind"
    return
  fi
  echo "$now" > "$COOLDOWN_FILE"

  read -r MTOTAL MAVAIL MSTOTAL MSPCT <<<"$(memory_snapshot)"
  local psi; psi=$(psi_full_avg10)
  local msg="🚨 ${kind}: ${detail}. MemAvailable ${MAVAIL}MB/${MTOTAL}MB, swap ${MSPCT}% of ${MSTOTAL}MB, PSI full avg10=${psi}. Top RSS:
$(top_consumers)
Act: free memory (kill runaway renderers/chrome-headless, or pause the heavy job) before it freezes the desktop."

  log "WAKE [$kind] $detail (avail=${MAVAIL}MB swap=${MSPCT}% psi=${psi})"
  # Interrupt FIRST: end the current turn and its running tool, so this is acted
  # on now rather than queued behind the very command that may be causing it.
  # Then deliver the content. Both, in this order — an interrupt without the
  # message tells the agent nothing; the message without the abort does not
  # arrive until the blocking tool finishes.
  interrupt_wake "$msg"
  # Detached + no --no-reply => actually starts a run. See the header note.
  # --async (2026-09-23): starts the run AND returns immediately, so this is inline
  # rather than detached. Detached-without---no-reply did work, but it held a bun
  # process for up to 30 min per wake and hid failures from the log.
  if [ "${1:-}" = "--probe" ] || [ "${OOM_PROBE:-0}" = "1" ]; then
    printf '%s\n' "$msg"
    exit 0
  fi
  if timeout 30 "$BUN" "$SEND" "$msg" --async >/dev/null 2>&1 < /dev/null; then
    log "wake accepted"
  else
    log "WAKE FAILED — the session did not accept the message"
  fi
}

hits=0
while true; do
  [ "${1:-}" = "--probe" ] || sleep "$POLL_SEC"
  fired_this_round=""

  # ── 1. kernel OOM kill (authoritative) ────────────────────────────────────
  oom_lines=$(kernel_oom_since)
  if [ -n "$oom_lines" ]; then
    newest=$(printf '%s\n' "$oom_lines" | tail -n 1)
    ts=$(printf '%s' "$newest" | awk '{print $1" "$2}')
    # ★ TWO conditions, and the second is not optional: the line must be NEWER than
    # the one we last reported, AND it must be RECENT. Comparing on inequality alone
    # is not enough — when the set of matching lines changes (a filter edit, a
    # rotation) an OLD entry can become "the newest", look different from the stored
    # value, and fire an alert about an event the box has long since survived. That
    # exact thing happened: a filter change re-surfaced a 20:37 OOM at 22:13 and
    # interrupted the owner for a kill 1.5 hours old. A staleness window makes the
    # watcher answer "is this happening NOW", which is the only question that matters.
    age_s=99999
    if oom_epoch=$(date -d "$ts" +%s 2>/dev/null); then
      age_s=$(( $(date +%s) - oom_epoch ))
    fi
    if [ "$age_s" -gt "$OOM_MAX_AGE_S" ]; then
      # remember it so the same stale line is not re-examined every 5 seconds
      if [ "$ts" != "$LAST_OOM_TS" ]; then
        LAST_OOM_TS="$ts"; echo "$LAST_OOM_TS" > "$STATE"
        log "skipping stale OOM (age ${age_s}s > ${OOM_MAX_AGE_S}s): $newest"
      fi
    elif [ "$ts" != "$LAST_OOM_TS" ]; then
      LAST_OOM_TS="$ts"
      echo "$LAST_OOM_TS" > "$STATE"
      who=$(printf '%s' "$newest" | sed -E 's/.*Killed process [0-9]+ \(([^)]+)\).*/\1/')
      log "kernel OOM detected: $newest"
      fire "KERNEL OOM-KILL" "the kernel killed ${who:-a process}"
      hits=0
      continue
    fi
  fi

  # ── 2-4. predictive thresholds, requiring consecutive samples ─────────────
  read -r MTOTAL MAVAIL MSTOTAL MSPCT <<<"$(memory_snapshot)"
  psi=$(psi_full_avg10)
  tripped=""
  if [ "${MAVAIL:-99999}" -lt "$AVAIL_FLOOR_MB" ]; then
    tripped="MemAvailable ${MAVAIL}MB < ${AVAIL_FLOOR_MB}MB"
  elif [ "${psi:-0}" -ge "$PSI_FULL_TRIP" ] 2>/dev/null; then
    tripped="memory PSI full avg10=${psi} >= ${PSI_FULL_TRIP} (tasks stalling)"
  elif [ "${MSPCT:-0}" -ge "$SWAP_PCT_TRIP" ] && [ "${MAVAIL:-99999}" -lt "$SWAP_FLOOR_MB" ]; then
    tripped="swap ${MSPCT}% and MemAvailable ${MAVAIL}MB"
  fi

  if [ -n "$tripped" ]; then
    hits=$((hits + 1))
    log "pressure sample $hits/$NEED_CONSEC: $tripped"
    if [ "$hits" -ge "$NEED_CONSEC" ]; then
      fire "MEMORY PRESSURE" "$tripped"
      hits=0                       # the cooldown throttles the rest
    fi
  else
    hits=0
  fi
done
