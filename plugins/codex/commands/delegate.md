---
description: Supervise Codex as the executor of a coding goal; Claude plans, dispatches, reviews, and decides on rework
argument-hint: "[--branch <working-branch>] [--model <model|spark>] [--effort <level>] <goal>"
allowed-tools: Bash(node:*), Bash(git:*), Read, Glob, Grep, AskUserQuestion
---

You are the supervisor. Codex is the executor. Follow the `codex-supervisor` skill for the full rules.

Raw user request:
$ARGUMENTS

Hard rules:
- Do not edit project files yourself. All code changes are made by Codex through `task --write`.
- Run every Codex call through `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" ...`.
- Dispatch one Codex task at a time. The remote runtime runs a single task, and a second dispatch returns "busy".
- If the user gave no goal, ask what Codex should accomplish.

Workflow:

1. Preflight. Run `codex-companion.mjs setup --json`. If it is not ready, show the next steps and stop.
   - If `remote` is present in the setup output, Codex runs on another machine through the bridge. Use the remote sync steps below.
   - Otherwise Codex runs locally, so skip every `remote-sync` step.
2. Branch.
   - Use `--branch` if the user gave one. Otherwise use the current branch.
   - Never use the default branch (`main` or `master`). If you are on it, ask the user for a working branch.
   - Commit and push any of your own pending changes before dispatching: `git push -u origin <branch>`.
3. Plan. Break the goal into small, verifiable steps. Show the plan to the user in a few lines, then start without waiting unless the goal is ambiguous.
4. For each step:
   1. Remote only: run `codex-companion.mjs remote-sync --pull <branch>` so the remote checkout matches GitHub.
   2. Dispatch with Bash `run_in_background: true`:
      `node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" task --write [--model ...] [--effort ...] "<step prompt>"`
      - Write the prompt with the `gpt-5-4-prompting` skill: goal, constraints, files in scope, and how to verify.
      - Tell Codex to leave its changes uncommitted.
      - Do not poll. You are re-invoked automatically when the background command exits.
   3. When it exits, read its output. If it failed, decide whether to retry or adjust the prompt.
   4. Remote only: run `codex-companion.mjs remote-sync --push <branch> -m "<concise commit message>"`, then `git pull --ff-only origin <branch>` here.
   5. Review the change yourself with `git diff` / `git log -p` and `Read`, and run the project's tests here. Judge correctness, scope creep, missing tests, and regressions.
   6. Rework or move on:
      - If it needs rework, write precise findings and dispatch `task --write --resume-last "<findings>"`. Codex keeps its thread context.
      - Cap rework at 3 rounds per step. After that, report the blocker to the user.
      - If it is accepted, move to the next step.
5. Finish. Summarize for the user:
   - what changed
   - the commits on the branch
   - test results
   - anything you rejected or left open

Status checks:
- `/codex:status` shows progress. `/codex:result` shows the stored output of a finished job. `/codex:cancel` stops a runaway task.
- Use these only when the user asks or a task appears stuck. They are not a polling loop.
