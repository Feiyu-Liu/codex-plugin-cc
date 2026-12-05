# Remote Codex bridge (cloud Claude Code → Codex on your Mac)

This setup lets Claude Code run in a cloud session while Codex runs on your own machine. Claude acts as the supervisor and Codex as the executor. You only talk to Claude.

```
cloud Claude Code ── codex-companion.mjs ── HTTPS (long-poll) ──▶ Cloudflare named tunnel
                                                                   │  https://codex.<your-domain>
                                                                   ▼
                                     your Mac: codex-bridge.mjs (127.0.0.1:8787)
                                                 └─ local broker ─ codex app-server
```

**Why HTTPS long-polling and not WebSockets?** Cloud sessions reach the internet through an egress proxy. That proxy only supports HTTPS/1.1 on port 443. WebSocket upgrades, raw TCP and HTTP/2-only traffic are blocked. The bridge therefore uses plain request/response calls with a sequence-numbered event log, so a dropped poll resumes without losing events.

## 1. On the Mac

1. Install and log in to Codex:

   ```bash
   npm install -g @openai/codex
   ```

   ```bash
   codex login
   ```

2. Clone your fork of this plugin, for example to `~/codex-plugin-cc`. Clone the project Codex will work on as well, for example to `~/src/myproj`. The project checkout must have an `origin` on GitHub that the cloud session can also reach.

3. Create a bearer token. Keep it out of chat, logs and git:

   ```bash
   mkdir -p ~/.config/codex-bridge && (umask 077 && openssl rand -hex 32 > ~/.config/codex-bridge/token)
   ```

4. Start the bridge with a parent directory. Each Mac repository must already be cloned as a direct child; the bridge does not clone repositories.

   ```bash
   node ~/codex-plugin-cc/plugins/codex/scripts/codex-bridge.mjs serve --token-file ~/.config/codex-bridge/token --root-dir "$HOME/src"
   ```

   - Repeat `--root-dir <dir>` for more parent directories, or use `--root name=dir` for explicit mappings.
   - Matching order: explicit workspace name, then normalized Git `origin`, then a direct child repository with the workspace name. HTTPS and SSH origins match regardless of credentials, port, case or `.git` suffix. If multiple repositories share an origin, the directory matching the workspace name wins; unresolved ambiguity returns HTTP 409.
   - The workspace defaults to the cloud checkout basename and can be overridden with `CODEX_COMPANION_REMOTE_WORKSPACE`. Only direct children with a `.git` entry qualify; nested repositories and symlinks escaping the parent are excluded.
   - The bridge refuses to listen on anything but loopback.
   - The bridge refuses token files that group or others can read.

5. Create a Cloudflare named tunnel on your domain (one-time setup):

   ```bash
   cloudflared tunnel login
   ```

   ```bash
   cloudflared tunnel create codex-bridge
   ```

   ```bash
   cloudflared tunnel route dns codex-bridge codex.<your-domain>
   ```

   Then put this in `~/.cloudflared/config.yml`:

   ```yaml
   tunnel: codex-bridge
   credentials-file: /Users/<you>/.cloudflared/<tunnel-id>.json
   ingress:
     - hostname: codex.<your-domain>
       service: http://127.0.0.1:8787
     - service: http_status:404
   ```

   Run the tunnel:

   ```bash
   cloudflared tunnel run codex-bridge
   ```

6. Optional: keep the bridge running with launchd. Create `~/Library/LaunchAgents/com.example.codex-bridge.plist` with `ProgramArguments` set to `node`, the bridge path, `serve`, `--token-file …` and `--root-dir …`. Set `KeepAlive` to `true`, and set `EnvironmentVariables.PATH` so that `node` and `codex` resolve. Load it with:

   ```bash
   launchctl load ~/Library/LaunchAgents/com.example.codex-bridge.plist
   ```

   You can install cloudflared as a service with `sudo cloudflared service install`.

## 2. In the cloud environment

- **Token.** Save the bearer token as a network secret for `codex.<your-domain>`. Use the environment's network secrets: Claude can open a secure form for it. The egress proxy then adds `Authorization: Bearer …` to every request to that host. The token never appears in chat, files or environment variables. Do not paste it into the conversation.
- **Bridge URL.** Set the environment variable `CODEX_COMPANION_REMOTE_URL=https://codex.<your-domain>`. The client sends its Git origin automatically, so cloud and Mac checkout names may differ. Set `CODEX_COMPANION_REMOTE_WORKSPACE` when using an explicit mapping or disambiguating duplicate clones.
- **Plugin.** Install the plugin in the cloud session, for example from your fork's marketplace.

## 3. Verify

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" setup
```

The output should report `remote bridge: reachable`, the workspace, and a ready status. Then try a dispatch:

```
/codex:delegate --branch feature/try-bridge add a --version flag to the CLI
```

## How a supervised step runs

1. `remote-sync --pull <branch>`: the bridge runs `git fetch`, `checkout` and `pull --ff-only` on the Mac.
2. `task --write …` starts in a background Bash command. It streams Codex events through the bridge and exits when the Codex turn finishes, which wakes Claude. Claude does not poll.
3. `remote-sync --push <branch> -m …`: the bridge runs `git add -A`, `commit` and `push` with the Mac's own GitHub credentials.
4. Claude pulls the branch in the cloud, reviews the diff, runs the tests, and either accepts the step or sends rework with `task --resume-last`.

## Security notes

- **The bridge is code execution on your Mac.** Anyone holding the token can make Codex edit files in the exposed roots. Rotate the token by rewriting the file and restarting the bridge.
- **Path rewriting.** Every JSON-RPC request with a `cwd` is rewritten to the configured root. Unknown workspaces are rejected. `broker/shutdown` and session import are blocked.
- **Restricted git sync.** Git sync runs a fixed command sequence. It validates branch names, refuses `main`, `master` and the remote's default branch, never force-pushes, and refuses to pull over uncommitted changes.
- **Log contents.** The bridge logs only the method, path, status and duration, never tokens or message bodies.

## Limits

- **One task at a time.** One streaming Codex task runs per workspace. A second dispatch gets a "busy" error.
- **No `/codex:transfer`.** It is unavailable in remote mode, because the Claude transcript lives in the cloud.
- **Mac must stay up.** If the Mac sleeps or the tunnel drops, the client retries for about 2 minutes and then fails the call. Background jobs record the error, and `/codex:status` shows it.
