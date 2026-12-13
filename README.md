# wake-condom

Everything that wakes an OpenCode agent: the wake budget tool, the Telegram wake
path, and the watchers — one repo, one place to update.

## Rule zero — the budget

**No wake message may exceed 200 tokens** (800 chars at 4 chars/token). Every fire is
a full-context turn, so a long wake is paid for in uncached input on every fire. The
limit is enforced at creation, re-checked before every fire, and an over-budget wake
is refused with its token count — never truncated.

**The one exception: agent-to-agent messages** (`agent_message: true`) get a
**500-token** cap, so a hand-off between agents is not truncated.

Hardening: a single-flight lock stops two schedulers double-firing, active wakes are
capped at 500, session ids are validated (`ses_...`), the log rotates at 5 MB, and
condition shells are bounded by an 8 s timeout.

## Layout

| path | what |
|---|---|
| `dist/wake-condom.js` | MCP server + scheduler (roles: `serve`, `loop`, `tick`, `list`, `create`) |
| `test/run.sh` | contract tests: budget rejection, activation, repetition |
| `systemd/wake-condom.service` | scheduler, 15 s tick |
| `tele/tele_poller.py` | Telegram long-poll → one inbox line per message → short wake (plain messages background the running tool; only `/interrupt` aborts) |
| `tele/oc_wake_watch.sh` | watches a session inbox and wakes that session |
| `tele/wake-gideon` | wake Gideon instead of messaging the owner |
| `tele/tele-mcp`, `tele/tele-scope`, `tele/tele-report`, `tele/tele_inbox_gate.py` | the session-scoped tele plumbing |

## MCP tools

| tool | what |
|---|---|
| `wake_create` | message + (`at` \| `after_seconds` \| `condition`) + `repeat` (`once` \| `times` \| `infinite`) + `every_seconds` |
| `wake_list` | list wakes, optional `status` filter |
| `wake_cancel` | cancel by id (record kept) |
| `wake_run` | fire now |
| `wake_update` | change message/schedule/repeat/status of an existing wake |
| `wake_agents` | list every agent a wake can target and the session it resolves to |
| `wake_send` | send a budgeted wake to an agent NOW (hand-off/ping) |
| `wake_check` | check a message against the budget |

Wake targets: pass `agent: "felicity"` (aliases: felicity, dave, rory/mick, mrkrabs,
george, gary, frank, jimmy, roz, shrek, gideon) or an explicit `session`. The agent's
own pinned session is re-read on every send.

Consolidated callers: `wake-gideon` is now a shim, `agent-diaries` and `night-loop`
send through `wake-condom send`, so every automated wake is budget-checked in one
place. `mg_ag` stays as the agent message bus.

Registered in the tool-call compactor as `mcp.wake-condom`, group `wake`.

## Invariants (learned the hard way)

- Wakes are session scoped: `~/.local/state/opencode/sessions/<sid>/`.
- One owner message = one inbox line (Telegram redelivers updates).
- A plain owner message never waits for a running tool and never aborts a turn;
  only `/interrupt` does.
- Wake text carries no owner words — it points at the inbox line.
- State: `~/.local/state/wake-condom/wakes.json`, atomic writes, `wake-condom.log`.

## CLI

```
wake-condom serve | loop | tick | list
wake-condom create --message "check the queue" --after 300 --repeat infinite --every 900
```

## Our stack

Built inside our own agent stack and recommended alongside it:

- [tool-call-compactor](https://github.com/ronisaguey-ux/tool-call-compactor) — one MCP entry point for the agent: grouped tools, budgeted results, a single config line.
- [tele-wake](https://github.com/ronisaguey-ux/tele-wake) — the Telegram side of the wake path.
- [commit-condom](https://github.com/ronisaguey-ux/commit-condom) — the pre-push gate these commits go through: file and line caps, conventional subjects, secret scan.

This project still runs standalone, but outside that stack you re-wire delivery, model fallback
and the commit gate yourself.
