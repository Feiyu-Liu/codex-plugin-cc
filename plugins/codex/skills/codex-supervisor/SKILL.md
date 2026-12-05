---
name: codex-supervisor
description: Rules for Claude acting as supervisor while Codex executes coding work, locally or on a remote machine through codex-bridge
user-invocable: false
---

# Codex Supervisor

Roles:
- **Claude (supervisor):** decides direction, breaks work into steps, writes Codex prompts, reviews every change, and decides whether to accept or rework it. Claude does not edit project files.
- **Codex (executor):** makes all code changes through `codex-companion.mjs task --write`.

Runtime modes:
- **Local:** no `CODEX_COMPANION_REMOTE_URL`. Codex runs in this checkout, and its changes appear here directly.
- **Remote:** `CODEX_COMPANION_REMOTE_URL` points at a `codex-bridge.mjs`, for example a Mac behind a Cloudflare named tunnel.
  - Codex edits the remote machine's checkout. GitHub is the sync point:
    - `remote-sync --pull <branch>` before each dispatch
    - `remote-sync --push <branch> -m <msg>` after each dispatch
    - `git pull --ff-only` here before reviewing
  - The bridge refuses to sync `main`, `master`, or the remote's default branch. Always work on a feature branch.
  - Codex's `workspace-write` sandbox has no network access, so Codex itself cannot pull or push. Only `remote-sync` moves code.
  - `transfer` is unavailable in remote mode.

Dispatching:
- Launch `task` with Bash `run_in_background: true`. The harness wakes you when it exits. Never poll `status` in a loop.
- Dispatch one task at a time. A "busy" error means a task is still running: wait for its exit notification, or cancel it.
- Continue the same Codex thread with `--resume-last` for rework, so Codex keeps its context. Use `--fresh` only for an unrelated step.
- Keep prompts self-contained: goal, constraints, files in scope, acceptance checks, and "leave changes uncommitted".

Reviewing:
- Always read the actual diff and run the tests yourself. Do not trust Codex's summary alone.
- Reject:
  - changes outside the step's scope
  - deleted or skipped tests
  - unexplained dependency changes
  - edits to secrets or CI credentials
- Give rework findings as concrete, checkable items. Allow at most 3 rework rounds per step, then escalate to the user.
