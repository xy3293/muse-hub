---
name: muse-control
description: >-
  Use this skill whenever the user wants you to send an instruction to a Muse
  session (the director/controller account or one of the three worker nodes),
  read its reply, inspect pending approval cards, approve one, or watch a long
  running session for its reply. Drives real Muse chat sessions on this machine
  through local HTTP bridges that wrap Chrome/Edge DevTools (CDP). Do not guess
  the mechanism — just call the CLI.
---

# Muse Control

Four real Muse chat sessions run in browsers on this machine. You can type into
them and read their replies through one CLI.

| Target | Port | What it is |
|---|---|---|
| `director` | 8790 | 总控 (controller / orchestrator) |
| `node-1` | 8788 | worker node 1 (research) |
| `node-2` | 8789 | worker node 2 (long browser tasks) |
| `node-3` | 8787 | worker node 3 (mechanical verification) |

Under the hood each port is a small HTTP bridge that talks to the dedicated
browser window over CDP and types for you. You never touch the browser directly.

## Commands (Windows)

```bat
set MUSE=%USERPROFILE%\.gemini\config\skills\muse-control\scripts\muse.cmd

%MUSE% doctor
%MUSE% director "报 BOARD 未完成项，只回三行"
%MUSE% node-3 "复核 T-084 的 diff，只回结论"
%MUSE% watch director
%MUSE% cards director
%MUSE% approve director "GitHub"
```

Linux/macOS: `node scripts/muse.mjs <same args>`.

## Exit codes

| Code | Meaning | What to do |
|---|---|---|
| 0 | got a reply | print it |
| 3 | blocked by an approval card | `cards <target>` → `approve <target> "<keyword>"` |
| 4 | delivered but no reply within timeout | do **not** resend; run `watch <target>` or ask "刚才那件事进度如何" later |

## Timeouts

- Default wait: 180 s (`MUSE_TIMEOUT_MS`).
- Long jobs (dispatch, build, verify): `set MUSE_TIMEOUT_MS=600000`.
- A no-reply does **not** mean it failed. The director regularly needs
  2–3 minutes to dispatch work (task book + BOARD + Issue + push). Exit code 4
  usually means "still working".

## Procedure

1. `doctor` first when unsure — prints `OK/DOWN`, `login=`, `composer=`, `working=`.
2. **One instruction at a time** to one target; wait for the reply before the next.
   Concurrent sends interleave and produce garbage.
3. Keep instructions short and imperative ("派下去"、"复核"、"只回三行"). These are
   chat sessions, not RPC.
4. If `doctor` says `working=true`, the session is mid-task: wait, or use `watch`.
5. `watch <director>` polls every 5 s (`MUSE_WATCH_MS`) and prints new replies —
   use it instead of re-sending when you expect a slow answer.

## Rules

- **Never put secrets in an instruction.** These sessions keep full chat history;
  tokens, keys, cookies and passwords must never go through them.
- Prefer `director` for planning, dispatch, acceptance and BOARD changes; use
  `node-1/2/3` for bounded read-only checks and short tasks.
- Replies are extracted by diffing the chat feed before/after your message. If
  the user was typing in the same window at the same time, the reply may include
  their message — strip it and report only what you asked for.
- Do not try to "fix" the bridge by editing browser state. If a channel looks
  broken, run `doctor`, then `GET /debug` on port 8790 for diagnostics.

## Direct CDP (advanced)

The windows are also reachable over CDP on loopback:

| Session | CDP endpoint |
|---|---|
| director | `http://127.0.0.1:9225` |
| node-1 | `http://127.0.0.1:9223` |
| node-2 | `http://127.0.0.1:9224` |
| node-3 | `http://127.0.0.1:9222` |

`playwright-core`'s `chromium.connectOverCDP()` works against these. Prefer the
CLI: it already handles typing, Enter, reply extraction and card approval.
