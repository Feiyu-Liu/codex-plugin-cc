import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import {
  isAuthorized,
  loadToken,
  parseBridgeArgs,
  parseListen,
  parseRoots,
  parseRootDirs,
  normalizeGitRemote,
  resolveWorkspace,
  rewriteMessageCwd
} from "../plugins/codex/scripts/codex-bridge.mjs";
import { bridgeCall, bridgeRequest, getRemoteConfig, shouldBypassProxy } from "../plugins/codex/scripts/lib/remote.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = path.join(ROOT, "plugins", "codex", "scripts");
const COMPANION = path.join(SCRIPTS, "codex-companion.mjs");
const BRIDGE = path.join(SCRIPTS, "codex-bridge.mjs");
const TOKEN = "t".repeat(16) + "0123456789abcdef0123456789abcdef";
const WORKSPACE = "proj";

function commitFile(repo, name, content, message = "init") {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  fs.writeFileSync(path.join(repo, name), content);
  run("git", ["add", name], { cwd: repo });
  run("git", ["commit", "-m", message], { cwd: repo });
}

/**
 * Start a bridge serving a "remote" checkout backed by the fake Codex binary,
 * plus a separate "cloud" checkout whose companion talks to it over HTTP.
 */
async function startBridge(t, { behavior = "review-ok", withOrigin = false, rootDir = false } = {}) {
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);

  let origin = null;
  const parentDir = makeTempDir("codex-parent-");
  const remoteRepo = rootDir ? path.join(parentDir, "mac-checkout") : makeTempDir("codex-remote-root-");
  fs.mkdirSync(remoteRepo, { recursive: true });
  if (withOrigin) {
    origin = makeTempDir("codex-origin-");
    run("git", ["init", "--bare", "-b", "main"], { cwd: origin });
    initGitRepo(remoteRepo);
    commitFile(remoteRepo, "README.md", "hello\n");
    run("git", ["remote", "add", "origin", origin], { cwd: remoteRepo });
    run("git", ["push", "origin", "main"], { cwd: remoteRepo });
    run("git", ["push", "origin", "main:feature/work"], { cwd: remoteRepo });
    run("git", ["remote", "set-head", "origin", "main"], { cwd: remoteRepo });
  } else {
    initGitRepo(remoteRepo);
    commitFile(remoteRepo, "README.md", "hello\n");
  }

  const cloudRepo = makeTempDir("codex-cloud-");
  initGitRepo(cloudRepo);
  commitFile(cloudRepo, "src/app.js", "export const value = 1;\n");

  if (rootDir) {
    run("git", ["remote", "add", "origin", "git@github.com:owner/project.git"], { cwd: remoteRepo });
    run("git", ["remote", "add", "origin", "https://user:secret@github.com/owner/project"], { cwd: cloudRepo });
  }

  const bridgeData = makeTempDir("codex-bridge-data-");
  const child = spawn(
    process.execPath,
    [BRIDGE, "serve", "--listen", "127.0.0.1:0", ...(rootDir ? ["--root-dir", parentDir] : ["--root", `${WORKSPACE}=${remoteRepo}`])],
    {
      env: { ...buildEnv(binDir), CODEX_BRIDGE_TOKEN: TOKEN, CLAUDE_PLUGIN_DATA: bridgeData },
      stdio: ["ignore", "ignore", "pipe"]
    }
  );
  let stderr = "";
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bridge did not start: ${stderr}`)), 10000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code) => reject(new Error(`bridge exited (${code}): ${stderr}`)));
  });

  t.after(async () => {
    child.kill("SIGTERM");
    // Stop the broker the bridge spawned for the remote root.
    const brokerFile = findFile(bridgeData, "broker.json");
    if (brokerFile) {
      const broker = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
      try {
        process.kill(broker.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  });

  const url = `http://127.0.0.1:${port}`;
  const cloudData = makeTempDir("codex-cloud-data-");
  const env = {
    ...process.env,
    CODEX_COMPANION_REMOTE_URL: url,
    CODEX_COMPANION_REMOTE_TOKEN: TOKEN,
    CODEX_COMPANION_REMOTE_WORKSPACE: WORKSPACE,
    CLAUDE_PLUGIN_DATA: cloudData
  };
  if (rootDir) {
    delete env.CODEX_COMPANION_REMOTE_WORKSPACE;
  }
  return { url, env, binDir, remoteRepo, cloudRepo, origin, stateFile: path.join(binDir, "fake-codex-state.json") };
}

function findFile(dir, name) {
  if (!fs.existsSync(dir)) {
    return null;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) {
      return full;
    }
    if (entry.isDirectory()) {
      const found = findFile(full, name);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function runCompanion(ctx, args, cwd = ctx.cloudRepo) {
  return run("node", [COMPANION, ...args], { cwd, env: ctx.env, keepRemoteEnv: true });
}

async function waitFor(predicate, { timeoutMs = 10000, intervalMs = 100 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition.");
}

test("bridge args require finite positive idle minutes", () => {
  assert.equal(parseBridgeArgs(["--idle-minutes", "5"]).idleMs, 300000);
  assert.equal(parseBridgeArgs(["--idle-minutes", "0.5"]).idleMs, 30000);
  for (const value of ["abc", "0", "-3", "", "NaN", "Infinity", "-Infinity"]) {
    assert.throws(() => parseBridgeArgs(["--idle-minutes", value]), /Invalid --idle-minutes/);
  }
});

test("bridge config helpers enforce loopback, workspaces, token strength and cwd rewriting", () => {
  assert.deepEqual(parseListen("127.0.0.1:8787"), { host: "127.0.0.1", port: 8787 });
  assert.throws(() => parseListen("0.0.0.0:8787"), /only listens on loopback/);

  const dir = makeTempDir();
  const roots = parseRoots([`proj=${dir}`]);
  assert.equal(roots.get("proj"), fs.realpathSync(dir));
  assert.throws(() => parseRoots(["../x=/tmp"]), /Invalid workspace name/);
  assert.throws(() => parseRoots([]), /At least one --root/);

  assert.equal(isAuthorized(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(isAuthorized("Bearer nope", TOKEN), false);
  assert.equal(isAuthorized(undefined, TOKEN), false);

  assert.throws(() => loadToken({ env: { CODEX_BRIDGE_TOKEN: "short" } }), /at least 32/);
  if (process.platform !== "win32") {
    const tokenFile = path.join(makeTempDir(), "token");
    fs.writeFileSync(tokenFile, TOKEN, { mode: 0o644 });
    fs.chmodSync(tokenFile, 0o644);
    assert.throws(() => loadToken({ tokenFile }), /chmod 600/);
    fs.chmodSync(tokenFile, 0o600);
    assert.equal(loadToken({ tokenFile }), TOKEN);
  }

  assert.deepEqual(rewriteMessageCwd({ id: 1, method: "thread/start", params: { cwd: "/cloud/x", model: null } }, "/mac/proj"), {
    id: 1,
    method: "thread/start",
    params: { cwd: "/mac/proj", model: null }
  });
  const untouched = { id: 2, method: "account/read", params: {} };
  assert.equal(rewriteMessageCwd(untouched, "/mac/proj"), untouched);
});

test("remote config requires https except for loopback and honors NO_PROXY", () => {
  assert.equal(getRemoteConfig("/tmp", {}), null);
  assert.throws(() => getRemoteConfig("/tmp", { CODEX_COMPANION_REMOTE_URL: "http://codex.example.com" }), /must use https/);
  const config = getRemoteConfig("/tmp", {
    CODEX_COMPANION_REMOTE_URL: "https://codex.example.com/",
    CODEX_COMPANION_REMOTE_WORKSPACE: "proj"
  });
  assert.equal(config.url, "https://codex.example.com");
  assert.equal(config.workspace, "proj");
  assert.equal(config.token, null);

  assert.equal(shouldBypassProxy("codex.example.com", { NO_PROXY: "localhost,.internal" }), false);
  assert.equal(shouldBypassProxy("a.internal", { NO_PROXY: "localhost,.internal" }), true);
  assert.equal(shouldBypassProxy("svc.cluster.local", { NO_PROXY: "*.cluster.local" }), true);
  assert.equal(shouldBypassProxy("127.0.0.1", {}), true);
});

test("https bridge requests go through the HTTPS_PROXY CONNECT tunnel instead of connecting directly", async (t) => {
  const connects = [];
  const proxy = http.createServer();
  proxy.on("connect", (request, socket) => {
    connects.push(request.url);
    // Accept the tunnel, then drop it: the TLS handshake fails, but the CONNECT proves the route.
    socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());

  const config = getRemoteConfig("/tmp", {
    CODEX_COMPANION_REMOTE_URL: "https://codex.bridge.invalid",
    CODEX_COMPANION_REMOTE_WORKSPACE: "proj",
    HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`,
    NO_PROXY: "localhost"
  });
  await assert.rejects(bridgeRequest(config, "GET", "/health", undefined, { timeoutMs: 5000 }), (error) => {
    // A direct connection would fail DNS resolution for the .invalid host instead.
    assert.doesNotMatch(String(error?.code ?? error?.message), /ENOTFOUND|EAI_AGAIN/);
    return true;
  });
  assert.deepEqual(connects, ["codex.bridge.invalid:443"]);
});

test("bridge rejects missing or wrong tokens and unknown workspaces", async (t) => {
  const ctx = await startBridge(t);
  const base = getRemoteConfig(ctx.cloudRepo, ctx.env);

  const anonymous = await bridgeRequest({ ...base, token: null }, "GET", "/health");
  assert.equal(anonymous.status, 401);
  const wrong = await bridgeRequest({ ...base, token: "x".repeat(40) }, "GET", "/health");
  assert.equal(wrong.status, 401);

  const health = await bridgeCall(base, "GET", "/health");
  assert.equal(health.ok, true);
  assert.deepEqual(health.workspaces, [WORKSPACE]);
  assert.equal(health.rootDirs, 0);
  assert.deepEqual(await bridgeCall(base, "POST", "/resolve", { workspace: WORKSPACE }), {
    workspace: WORKSPACE, source: "root"
  });
  assert.equal((await bridgeRequest(base, "POST", "/resolve", { workspace: "other" })).status, 403);

  const unknown = await bridgeRequest(base, "POST", "/sessions", { workspace: "other" });
  assert.equal(unknown.status, 403);
});

test("bridge event log survives a lost poll response and blocks broker shutdown", async (t) => {
  const ctx = await startBridge(t);
  const config = getRemoteConfig(ctx.cloudRepo, ctx.env);
  const { sessionId } = await bridgeCall(config, "POST", "/sessions", { workspace: WORKSPACE });

  await bridgeCall(config, "POST", `/sessions/${sessionId}/messages`, {
    batch: 1,
    messages: [
      { id: 1, method: "initialize", params: { clientInfo: { name: "t", title: "t", version: "0" }, capabilities: {} } },
      { id: 2, method: "broker/shutdown", params: {} }
    ]
  });
  // Re-sending the same batch must not forward the messages twice.
  const duplicate = await bridgeCall(config, "POST", `/sessions/${sessionId}/messages`, { batch: 1, messages: [{ id: 3, method: "x" }] });
  assert.equal(duplicate.duplicate, true);

  const first = await waitFor(async () => {
    const polled = await bridgeCall(config, "GET", `/sessions/${sessionId}/events?after=0&wait=2`);
    return polled.events.length >= 2 ? polled : null;
  });
  // Polling again from the same cursor (as after a lost response) replays the events.
  const replay = await bridgeCall(config, "GET", `/sessions/${sessionId}/events?after=0&wait=0`);
  assert.deepEqual(
    replay.events.map((event) => event.seq),
    first.events.map((event) => event.seq)
  );
  const shutdownReply = first.events.find((event) => event.message.id === 2);
  assert.match(shutdownReply.message.error.message, /not allowed/);

  const lastSeq = first.events.at(-1).seq;
  const acked = await bridgeCall(config, "GET", `/sessions/${sessionId}/events?after=${lastSeq}&wait=0`);
  assert.deepEqual(acked.events, []);

  await bridgeCall(config, "DELETE", `/sessions/${sessionId}`);
  const gone = await bridgeRequest(config, "GET", `/sessions/${sessionId}/events?after=0&wait=0`);
  assert.equal(gone.status, 404);
});

test("setup falls back only when an older bridge has no resolve route", async (t) => {
  let resolveStatus = 404;
  const server = http.createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (!isAuthorized(request.headers.authorization, TOKEN)) {
      response.writeHead(401).end(JSON.stringify({ error: "Unauthorized" }));
    } else if (request.method === "GET" && request.url === "/v1/health") {
      response.end(JSON.stringify({
        ok: true, bridgeVersion: "1.0.6",
        codex: { available: true, detail: "codex-cli x" }, workspaces: ["proj"]
      }));
    } else if (request.url === "/v1/resolve" && resolveStatus === null) {
      request.socket.destroy();
    } else {
      response.writeHead(request.url === "/v1/resolve" ? resolveStatus : 404).end(JSON.stringify({ error: "Unavailable" }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const [status, workspace, known] of [
    [404, "proj", true], [404, "nope", false],
    [403, "proj", false], [409, "proj", false],
    [500, "proj", false], [null, "proj", false]
  ]) {
    resolveStatus = status;
    // run() is synchronous; keep the test thread free to serve HTTP requests.
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        import(${JSON.stringify(new URL("./helpers.mjs", import.meta.url).href)}).then(({ run }) => {
          parentPort.postMessage(run(process.execPath, [workerData.script, "setup", "--json"], {
            cwd: workerData.cwd, env: workerData.env, keepRemoteEnv: true
          }));
        });
      `, { eval: true, workerData: {
        script: COMPANION, cwd,
        env: {
          ...process.env,
          CODEX_COMPANION_REMOTE_URL: `http://127.0.0.1:${server.address().port}`,
          CODEX_COMPANION_REMOTE_TOKEN: TOKEN,
          CODEX_COMPANION_REMOTE_WORKSPACE: workspace,
          CLAUDE_PLUGIN_DATA: makeTempDir()
        }
      } });
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    const report = JSON.parse(result.stdout);
    assert.equal(report.remote.reachable, status !== null);
    assert.equal(report.remote.workspaceKnown, known);
    assert.equal(report.remote.workspace, workspace);
    if (status === 409) {
      assert.match(report.remote.codex.detail, /ambiguous/);
      assert.ok(report.nextSteps.some((step) => /ambiguous/.test(step)));
    }
  }
});

test("setup reports the remote bridge as ready without a local codex binary", async (t) => {
  const ctx = await startBridge(t);
  const result = runCompanion(ctx, ["setup", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true, JSON.stringify(report, null, 2));
  assert.equal(report.remote.reachable, true);
  assert.equal(report.remote.workspaceKnown, true);
  assert.equal(report.sessionRuntime.mode, "remote");

  const misnamed = run("node", [COMPANION, "setup", "--json"], {
    cwd: ctx.cloudRepo,
    env: { ...ctx.env, CODEX_COMPANION_REMOTE_WORKSPACE: "nope" },
    keepRemoteEnv: true
  });
  const misnamedReport = JSON.parse(misnamed.stdout);
  assert.equal(misnamedReport.ready, false);
  assert.ok(misnamedReport.nextSteps.some((step) => /--root nope=/.test(step)));
});

test("task runs on the remote Codex with the cwd rewritten to the bridge root", async (t) => {
  const ctx = await startBridge(t);
  const result = runCompanion(ctx, ["task", "--write", "fix the failing test"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);

  const state = JSON.parse(fs.readFileSync(ctx.stateFile, "utf8"));
  assert.ok(state.threads.length > 0);
  for (const thread of state.threads) {
    assert.equal(thread.cwd, fs.realpathSync(ctx.remoteRepo));
  }
});

test("review runs through the remote bridge", async (t) => {
  const ctx = await startBridge(t);
  fs.writeFileSync(path.join(ctx.cloudRepo, "src", "app.js"), "export const value = 2;\n");
  const result = runCompanion(ctx, ["review"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No material issues found/);
});

test("background task completes through the bridge and exposes status and result", async (t) => {
  const ctx = await startBridge(t, { behavior: "slow-task" });
  const launched = runCompanion(ctx, ["task", "--background", "--json", "investigate the regression"]);
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);

  const waited = runCompanion(ctx, ["status", jobId, "--wait", "--timeout-ms", "20000", "--json"]);
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(JSON.parse(waited.stdout).job.status, "completed");

  const result = runCompanion(ctx, ["result", jobId, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).storedJob.rendered, /Handled the requested task/);
});

test("cancel interrupts a remote background task from a second connection", async (t) => {
  const ctx = await startBridge(t, { behavior: "interruptible-slow-task" });
  const launched = runCompanion(ctx, ["task", "--background", "--json", "long running work"]);
  assert.equal(launched.status, 0, launched.stderr);
  const { jobId } = JSON.parse(launched.stdout);

  await waitFor(() => {
    const status = runCompanion(ctx, ["status", jobId, "--json"]);
    const job = status.status === 0 ? JSON.parse(status.stdout).job : null;
    return job?.status === "running" && job.turnId ? job : null;
  });

  const cancelled = runCompanion(ctx, ["cancel", jobId, "--json"]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).status, "cancelled");

  const state = await waitFor(() => {
    const value = JSON.parse(fs.readFileSync(ctx.stateFile, "utf8"));
    return value.lastInterrupt ? value : null;
  });
  assert.ok(state.lastInterrupt.turnId);
});

test("transfer is rejected in remote mode", async (t) => {
  const ctx = await startBridge(t);
  const result = runCompanion(ctx, ["transfer", "--source", path.join(ctx.cloudRepo, "x.jsonl")]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not supported with a remote Codex bridge/);
});

test("remote-sync pulls and pushes a working branch but refuses the default branch", async (t) => {
  const ctx = await startBridge(t, { withOrigin: true });

  const refused = runCompanion(ctx, ["remote-sync", "--pull", "main", "--json"]);
  assert.notEqual(refused.status, 0);
  assert.match(JSON.parse(refused.stdout).detail, /protected\/default branch/);

  const invalid = runCompanion(ctx, ["remote-sync", "--pull", "bad..name"]);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid branch name/);

  const pulled = runCompanion(ctx, ["remote-sync", "--pull", "feature/work", "--json"]);
  assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
  assert.equal(JSON.parse(pulled.stdout).ok, true);
  assert.equal(run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ctx.remoteRepo }).stdout.trim(), "feature/work");

  fs.writeFileSync(path.join(ctx.remoteRepo, "codex-change.txt"), "made by codex\n");
  const pushed = runCompanion(ctx, ["remote-sync", "--push", "feature/work", "-m", "Codex: add change", "--json"]);
  assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
  const payload = JSON.parse(pushed.stdout);
  assert.equal(payload.ok, true);
  const originHead = run("git", ["rev-parse", "refs/heads/feature/work"], { cwd: ctx.origin }).stdout.trim();
  assert.equal(originHead, payload.head);

  // Dirty checkout blocks pull.
  fs.writeFileSync(path.join(ctx.remoteRepo, "dirty.txt"), "x\n");
  const blocked = runCompanion(ctx, ["remote-sync", "--pull", "feature/work", "--json"]);
  assert.notEqual(blocked.status, 0);
  assert.match(JSON.parse(blocked.stdout).detail, /uncommitted changes/);
});


test("remote origins normalize across HTTPS and SSH", () => {
  for (const origin of [
    "https://github.com/Feiyu-Liu/codex-plugin-cc",
    "https://user:tok@github.com/Feiyu-Liu/codex-plugin-cc.git",
    "git@github.com:Feiyu-Liu/codex-plugin-cc.git",
    "ssh://git@github.com:22/Feiyu-Liu/codex-plugin-cc",
    "https://github.com/Feiyu-Liu/codex-plugin-cc.git/"
  ]) {
    assert.equal(normalizeGitRemote(origin), "github.com/feiyu-liu/codex-plugin-cc");
  }
  for (const origin of [null, "", "invalid", "https://", "https://github.com/"]) {
    assert.equal(normalizeGitRemote(origin), null);
  }
});

test("parent workspaces resolve only direct, contained repos and reject ambiguity", () => {
  const dir = makeTempDir();
  const rootDirs = parseRootDirs([dir]);
  const roots = new Map();
  const origin = "https://github.com/owner/project";
  const repo = (name, remote = origin) => {
    const root = path.join(dir, name);
    fs.mkdirSync(root, { recursive: true });
    initGitRepo(root);
    run("git", ["remote", "add", "origin", remote], { cwd: root });
    return fs.realpathSync(root);
  };
  const first = repo("mac-name");
  const resolve = (workspace, remote = null) => resolveWorkspace({ roots, rootDirs, workspace, origin: remote });
  assert.deepEqual(resolve("cloud-name", origin), { name: "mac-name", root: first });
  assert.equal(resolve("mac-name").root, first);
  assert.equal(resolve("mac-name", "https://github.com/other/repo").root, first);
  repo("second");
  assert.throws(() => resolve("cloud-name", origin), { status: 409 });
  assert.equal(resolve("mac-name", origin).root, first);
  roots.set("cloud-name", first);
  assert.equal(resolve("cloud-name", origin).root, first);
  repo("nested/grandchild", "https://github.com/owner/nested");
  const outside = makeTempDir();
  initGitRepo(outside);
  run("git", ["remote", "add", "origin", "https://github.com/owner/outside"], { cwd: outside });
  fs.symlinkSync(outside, path.join(dir, "escape"), "dir");
  for (const name of ["unknown", "escape", "grandchild", "../mac-name", "a..b", "a/b", "a\\b"]) {
    assert.throws(() => resolve(name), { status: 403 });
  }
  assert.throws(() => resolve("unknown", "https://github.com/owner/outside"), { status: 403 });
  assert.throws(() => resolve("unknown", "https://github.com/owner/nested"), { status: 403 });
  assert.deepEqual(parseBridgeArgs(["--root-dir", dir, `--root-dir=${dir}`]).rootDirs, [dir, dir]);
  assert.equal(parseRoots([], rootDirs).size, 0);
  assert.throws(() => parseRootDirs([path.join(dir, "missing")]));
});

test("parent-only bridge resolves a differently named cloud checkout by origin", async (t) => {
  const ctx = await startBridge(t, { rootDir: true });
  const config = getRemoteConfig(ctx.cloudRepo, ctx.env);
  assert.equal(config.origin, "https://github.com/owner/project");
  assert.notEqual(config.workspace, "mac-checkout");
  const health = await bridgeCall(config, "GET", "/health");
  assert.deepEqual(health.workspaces, []);
  assert.equal(health.rootDirs, 1);
  const resolved = await bridgeCall(config, "POST", "/resolve", { workspace: config.workspace, origin: config.origin });
  assert.deepEqual(resolved, { workspace: "mac-checkout", source: "root-dir" });
  const session = await bridgeCall(config, "POST", "/sessions", { workspace: config.workspace, origin: config.origin });
  assert.equal(session.workspace, "mac-checkout");
  await bridgeCall(config, "DELETE", `/sessions/${session.sessionId}`);
  const result = runCompanion(ctx, ["task", "--write", "fix the failing test"]);
  assert.equal(result.status, 0, result.stderr);
  const state = JSON.parse(fs.readFileSync(ctx.stateFile, "utf8"));
  assert.ok(state.threads.length > 0);
  for (const thread of state.threads) {
    assert.equal(thread.cwd, fs.realpathSync(ctx.remoteRepo));
  }
  const setup = runCompanion(ctx, ["setup", "--json"]);
  assert.equal(setup.status, 0, setup.stderr);
  const report = JSON.parse(setup.stdout);
  assert.equal(report.remote.workspaceKnown, true);
  assert.equal(report.remote.workspace, "mac-checkout");
  const git = await bridgeRequest(config, "POST", "/git", { workspace: config.workspace, origin: config.origin, action: "pull", branch: "main" });
  assert.equal(git.status, 422);
  assert.match(git.body.detail, /protected/);
  const sync = runCompanion(ctx, ["remote-sync", "--pull", "main", "--json"]);
  assert.match(JSON.parse(sync.stdout).detail, /protected/);
  const sibling = path.join(path.dirname(ctx.remoteRepo), "duplicate");
  fs.mkdirSync(sibling);
  initGitRepo(sibling);
  run("git", ["remote", "add", "origin", "https://github.com/owner/project"], { cwd: sibling });
  const ambiguous = await bridgeRequest(config, "POST", "/resolve", { workspace: config.workspace, origin: config.origin });
  assert.equal(ambiguous.status, 409);
  assert.doesNotMatch(JSON.stringify(ambiguous.body), /\/Users\/|\/tmp\//);
});
