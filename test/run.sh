#!/usr/bin/env bash
# Contract tests: budget enforcement, activation, repetition.
set -euo pipefail
DIR=$(mktemp -d); export WAKE_CONDOM_DIR="$DIR" WAKE_CONDOM_DRYRUN=1
BIN="$(cd "$(dirname "$0")/.." && pwd)/dist/wake-condom.js"
fail=0
chk(){ if [ "$1" != "$2" ]; then echo "FAIL $3: got [$1] want [$2]"; fail=1; else echo "ok $3"; fi; }
node "$BIN" create --message "short wake" --after 0 >/dev/null
chk "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$DIR/wakes.json','utf8')).wakes.length)")" "1" "create one"
node "$BIN" tick >/dev/null
chk "$(node -e "console.log(JSON.parse(require('fs').readFileSync('$DIR/wakes.json','utf8')).wakes[0].status)")" "done" "once fires and closes"
node "$BIN" create --message "recurring" --after 0 --repeat times --count 2 --every 5 >/dev/null
node "$BIN" tick >/dev/null
chk "$(node -e "const w=JSON.parse(require('fs').readFileSync('$DIR/wakes.json','utf8')).wakes[1];console.log(w.runs+'/'+w.status)")" "1/active" "times stays active after 1"
node "$BIN" create --message "cond" --condition "true" --repeat infinite --every 5 >/dev/null
node "$BIN" tick >/dev/null
chk "$(node -e "const w=JSON.parse(require('fs').readFileSync('$DIR/wakes.json','utf8')).wakes[2];console.log(w.runs)")" "1" "condition wake fires"
# over 100 tokens: filed to a doc, the wake is just a pointer (owner rule 2026-12-15)
DIR2=$(mktemp -d); export WAKE_CONDOM_DIR="$DIR2"
node "$BIN" create --message "$(printf 'x%.0s' $(seq 1 900))" --after 0 >/dev/null
chk "$(node -e "const w=JSON.parse(require('fs').readFileSync('$DIR2/wakes.json','utf8')).wakes[0];console.log(w.message.slice(0,5))")" "read " "long wake is a pointer"
chk "$(node -e "const fs=require('fs');const w=JSON.parse(fs.readFileSync('$DIR2/wakes.json','utf8')).wakes[0];console.log(fs.readFileSync(w.message.slice(5),'utf8').trim().length)")" "900" "overflow doc holds the whole message"
node "$BIN" create --message "$(printf 'y%.0s' $(seq 1 1300))" --after 0 --agent-message 1 >/dev/null && echo "ok agent long wake allowed"
rm -rf "$DIR2"
rm -rf "$DIR"; exit $fail
