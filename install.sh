#!/usr/bin/env bash
# Link wake-condom into ~/.local/bin, install the scheduler unit, register the MCP.
set -euo pipefail
R="$(cd "$(dirname "$0")" && pwd)"
BIN="$HOME/.local/bin"; NODE="$(command -v node)"
mkdir -p "$BIN" "$HOME/.config/systemd/user"

ln -sfn "$R/dist/wake-condom.js" "$BIN/wake-condom"
chmod +x "$R/dist/wake-condom.js"

sed "s#^ExecStart=.*#ExecStart=$NODE $R/dist/wake-condom.js loop#" "$R/systemd/wake-condom.service" \
  > "$HOME/.config/systemd/user/wake-condom.service"
systemctl --user daemon-reload
systemctl --user enable --now wake-condom.service

python3 - "$R" <<'PY'
import json, sys, pathlib
root = sys.argv[1]
p = pathlib.Path.home() / ".config/tool-call-compactor/tcc.config.json"
cfg = json.loads(p.read_text())
cfg.setdefault("mcp", {})["wake-condom"] = {
    "type": "local",
    "command": ["/usr/bin/env", "node", f"{root}/dist/wake-condom.js", "serve"],
}
cfg.setdefault("groups", {})["wake"] = {
    "description": "wake-condom: budgeted wakes (<=200 tokens) fired at a time, after a delay, or on a shell condition; one-shot, N times, or infinite.",
    "tools": ["wake_create", "wake_list", "wake_cancel", "wake_run", "wake_check"],
}
p.write_text(json.dumps(cfg, indent=2) + "\n")
print("registered wake-condom MCP + group wake")
PY
echo "installed. restart agent TUIs to load the MCP."
