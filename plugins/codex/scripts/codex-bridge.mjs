#!/usr/bin/env node
/**
 * codex-bridge: exposes the local Codex app-server broker over plain HTTP so a
 * Claude Code session on another machine (for example a cloud session) can
 * drive Codex here through a tunnel such as a Cloudflare named tunnel.
 *
 * Security model:
 * - listens on loopback only; expose it with a tunnel, never directly
 * - every request needs `Authorization: Bearer <token>`
 * - clients name a workspace; only configured roots are reachable, and every
 *   `params.cwd` in a JSON-RPC request is rewritten to that root
 * - git sync runs a fixed command sequence, never arbitrary commands
 *
 * Usage:
 *   node codex-bridge.mjs serve --token-file <path> [--root <name>=<dir> ...] [--root-dir <dir> ...] [--listen 127.0.0.1:8787]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { ensureBrokerSession } from "./lib/broker-lifecycle.mjs";
import { binaryAvailable } from "./lib/process.mjs";
import { REMOTE_TOKEN_ENV, REMOTE_URL_ENV, REMOTE_WORKSPACE_ENV } from "./lib/remote.mjs";

const PLUGIN_MANIFEST = JSON.parse(fs.readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
export const BRIDGE_VERSION = PLUGIN_MANIFEST.version ?? "0.0.0";
const TOKEN_ENV = "CODEX_BRIDGE_TOKEN";
const DEFAULT_LISTEN = "127.0.0.1:8787";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_MESSAGES_PER_BATCH = 100;
const MAX_SESSIONS = 16;
const MAX_LONG_POLL_SECONDS = 50;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 120000;
const BLOCKED_METHODS = new Set(["broker/shutdown", "externalAgentConfig/import"]);
const WORKSPACE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/;
const PROTECTED_BRANCHES = new Set(["main", "master"]);

function usage() {
  return [
    "Usage:",
    "  node codex-bridge.mjs serve --token-file <path> [--root <name>=<dir> ...] [--root-dir <dir> ...] [--listen 127.0.0.1:8787]",
    "",
    `The token may also come from ${TOKEN_ENV}. The token file must not be readable by group or others.`
  ].join("\n");
}

export function parseBridgeArgs(argv) {
  const options = { listen: DEFAULT_LISTEN, roots: [], rootDirs: [], tokenFile: null, idleMs: DEFAULT_IDLE_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const [flag, inline] = token.startsWith("--") ? token.split("=", 2) : [token, undefined];
    const takeValue = () => {
      if (inline !== undefined) {
        return inline;
      }
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      index += 1;
      return value;
    };
    switch (flag) {
      case "--listen":
        options.listen = takeValue();
        break;
      case "--token-file":
        options.tokenFile = takeValue();
        break;
      case "--root":
        options.roots.push(token.startsWith("--root=") ? token.slice("--root=".length) : takeValue());
        break;
      case "--root-dir":
        options.rootDirs.push(token.startsWith("--root-dir=") ? token.slice("--root-dir=".length) : takeValue());
        break;
      case "--idle-minutes": {
        const value = takeValue();
        const minutes = Number(value);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          throw new Error(`Invalid --idle-minutes: ${value}`);
        }
        options.idleMs = minutes * 60 * 1000;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${token}\n${usage()}`);
    }
  }
  return options;
}

export function parseListen(value) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(String(value ?? ""));
  if (!match) {
    throw new Error(`Invalid --listen value: ${value} (expected host:port)`);
  }
  const host = match[1] ?? match[2];
  const port = Number(match[3]);
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new Error(`Refusing to listen on ${host}: the bridge only listens on loopback. Expose it through a tunnel instead.`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port in --listen: ${value}`);
  }
  return { host, port };
}

export function parseRoots(specs, rootDirs = []) {
  const roots = new Map();
  for (const spec of specs) {
    const separator = spec.indexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --root ${spec} (expected <name>=<dir>)`);
    }
    const name = spec.slice(0, separator);
    const dir = spec.slice(separator + 1);
    if (!WORKSPACE_NAME_PATTERN.test(name) || name.includes("..")) {
      throw new Error(`Invalid workspace name: ${name}`);
    }
    if (roots.has(name)) {
      throw new Error(`Duplicate workspace name: ${name}`);
    }
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(dir));
    } catch {
      throw new Error(`Workspace directory does not exist: ${dir}`);
    }
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${dir}`);
    }
    roots.set(name, resolved);
  }
  if (roots.size === 0 && rootDirs.length === 0) {
    throw new Error(`At least one --root <name>=<dir> or --root-dir <dir> is required.\n${usage()}`);
  }
  return roots;
}

export function parseRootDirs(dirs) {
  return dirs.map((dir) => {
    const root = fs.realpathSync(path.resolve(dir));
    if (!fs.statSync(root).isDirectory()) {
      throw new Error(`Workspace parent is not a directory: ${dir}`);
    }
    return root;
  });
}

export function normalizeGitRemote(url) {
  if (typeof url !== "string" || !url.trim() || /\s/.test(url.trim())) {
    return null;
  }
  let value = url.trim();
  if (!value.includes("://")) {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(value);
    if (!scp) {
      return null;
    }
    value = `ssh://${scp[1]}/${scp[2]}`;
  }
  try {
    const parsed = new URL(value);
    const repo = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!parsed.hostname || !repo || repo === "/") {
      return null;
    }
    return `${parsed.hostname}${repo}`.toLowerCase();
  } catch {
    return null;
  }
}

export function resolveWorkspace({ roots, rootDirs = [], workspace, origin }) {
  const unknown = () => Object.assign(new Error("Unknown workspace."), { status: 403, code: "UNKNOWN_WORKSPACE" });
  if (typeof workspace !== "string" || !WORKSPACE_NAME_PATTERN.test(workspace) || workspace.includes("..")) {
    throw unknown();
  }
  if (roots.has(workspace)) {
    return { name: workspace, root: roots.get(workspace) };
  }
  const candidates = [];
  for (const dir of rootDirs) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!WORKSPACE_NAME_PATTERN.test(name) || name.includes("..")) {
        continue;
      }
      try {
        const root = fs.realpathSync(path.join(dir, name));
        const relative = path.relative(dir, root);
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
          || !fs.statSync(root).isDirectory() || !fs.existsSync(path.join(root, ".git"))) {
          continue;
        }
        candidates.push({ name, root });
      } catch {
        // Ignore disappearing or inaccessible children.
      }
    }
  }
  const choose = (matches) => {
    const unique = [...new Map(matches.map((candidate) => [candidate.root, candidate])).values()];
    if (unique.length > 1) {
      throw Object.assign(new Error("Ambiguous workspace."), { status: 409, code: "AMBIGUOUS_WORKSPACE" });
    }
    return unique[0];
  };
  const normalized = normalizeGitRemote(origin);
  if (normalized) {
    const matches = candidates.filter(({ root }) => {
      const result = spawnSync("git", ["remote", "get-url", "origin"], {
        cwd: root, encoding: "utf8", timeout: 3000, windowsHide: true
      });
      return result.status === 0 && normalizeGitRemote(result.stdout) === normalized;
    });
    if (matches.length) {
      const named = matches.filter(({ name }) => name === workspace);
      return choose(named.length ? named : matches);
    }
  }
  const match = choose(candidates.filter(({ name }) => name === workspace));
  if (!match) {
    throw unknown();
  }
  return match;
}

export function loadToken({ tokenFile, env = process.env, platform = process.platform }) {
  let token = null;
  if (tokenFile) {
    const stat = fs.statSync(tokenFile);
    if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new Error(`Token file ${tokenFile} must not be accessible by group or others (chmod 600).`);
    }
    token = fs.readFileSync(tokenFile, "utf8").trim();
  } else if (env[TOKEN_ENV]) {
    token = String(env[TOKEN_ENV]).trim();
  }
  if (!token) {
    throw new Error(`A bearer token is required: pass --token-file or set ${TOKEN_ENV}.`);
  }
  if (token.length < 32) {
    throw new Error("The bearer token must be at least 32 characters (try `openssl rand -hex 32`).");
  }
  return token;
}

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest();
}

export function isAuthorized(header, token) {
  const match = /^Bearer\s+(.+)$/i.exec(String(header ?? "").trim());
  if (!match) {
    return false;
  }
  return crypto.timingSafeEqual(digest(match[1].trim()), digest(token));
}

export function rewriteMessageCwd(message, root) {
  if (message && typeof message === "object" && message.params && typeof message.params === "object" && "cwd" in message.params) {
    return { ...message, params: { ...message.params, cwd: root } };
  }
  return message;
}

function brokerEnv(env = process.env) {
  const next = { ...env };
  for (const name of [REMOTE_URL_ENV, REMOTE_TOKEN_ENV, REMOTE_WORKSPACE_ENV, BROKER_ENDPOINT_ENV, TOKEN_ENV]) {
    delete next[name];
  }
  return next;
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body ?? {});
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  response.end(payload);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large."), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function runGit(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    windowsHide: true
  });
  return {
    command: `git ${args.join(" ")}`,
    exitCode: result.status ?? (result.error ? -1 : 0),
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? result.error?.message ?? "").trim()
  };
}

function resolveDefaultBranch(root) {
  const result = runGit(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (result.exitCode !== 0 || !result.stdout) {
    return null;
  }
  return result.stdout.replace(/^origin\//, "");
}

export function runGitSync(root, { action, branch, message }) {
  const steps = [];
  const fail = (detail) => ({ ok: false, action, branch, steps, detail });
  const step = (args) => {
    const result = runGit(root, args);
    steps.push(result);
    return result;
  };

  if (!BRANCH_PATTERN.test(String(branch ?? ""))) {
    return fail(`Invalid branch name: ${branch}`);
  }
  const defaultBranch = resolveDefaultBranch(root);
  if (PROTECTED_BRANCHES.has(branch) || (defaultBranch && branch === defaultBranch)) {
    return fail(`Refusing to sync the protected/default branch ${branch}. Use a working branch.`);
  }

  if (action === "pull") {
    const status = step(["status", "--porcelain"]);
    if (status.exitCode !== 0) {
      return fail("git status failed.");
    }
    if (status.stdout) {
      return fail("The remote checkout has uncommitted changes. Push or discard them before pulling.");
    }
    if (step(["fetch", "origin", branch]).exitCode !== 0) {
      return fail(`git fetch origin ${branch} failed.`);
    }
    const hasLocal = runGit(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).exitCode === 0;
    const checkout = hasLocal
      ? step(["checkout", branch])
      : step(["checkout", "-b", branch, "--track", `origin/${branch}`]);
    if (checkout.exitCode !== 0) {
      return fail(`git checkout ${branch} failed.`);
    }
    if (step(["pull", "--ff-only", "origin", branch]).exitCode !== 0) {
      return fail("git pull --ff-only failed (the branches have diverged?).");
    }
  } else if (action === "push") {
    const commitMessage = String(message ?? "").trim();
    if (!commitMessage) {
      return fail("A commit message is required for push.");
    }
    const current = step(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current.exitCode !== 0 || current.stdout !== branch) {
      return fail(`The remote checkout is on ${current.stdout || "an unknown branch"}, not ${branch}. Pull ${branch} first.`);
    }
    if (step(["add", "-A"]).exitCode !== 0) {
      return fail("git add failed.");
    }
    const staged = runGit(root, ["diff", "--cached", "--quiet"]);
    if (staged.exitCode === 1) {
      if (step(["commit", "-m", commitMessage]).exitCode !== 0) {
        return fail("git commit failed.");
      }
    } else {
      steps.push({ command: "git commit", exitCode: 0, stdout: "nothing to commit", stderr: "" });
    }
    if (step(["push", "origin", `HEAD:refs/heads/${branch}`]).exitCode !== 0) {
      return fail(`git push origin ${branch} failed.`);
    }
  } else {
    return fail(`Unknown git action: ${action}`);
  }

  const head = runGit(root, ["rev-parse", "HEAD"]);
  return { ok: true, action, branch, head: head.exitCode === 0 ? head.stdout : null, steps };
}

export function createBridgeServer({ token, roots, rootDirs = [], idleMs = DEFAULT_IDLE_MS, env = process.env, log = () => {}, brokerOptions = {} }) {
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    idleMs = DEFAULT_IDLE_MS;
  }
  /** @type {Map<string, any>} */
  const sessions = new Map();

  function wake(session) {
    for (const waiter of session.waiters) {
      waiter();
    }
    session.waiters.clear();
  }

  function pushEvent(session, message) {
    session.events.push({ seq: session.nextSeq, message });
    session.nextSeq += 1;
    wake(session);
  }

  function closeSession(session, error = null) {
    if (session.closed) {
      return;
    }
    session.closed = true;
    session.error = error;
    session.socket?.end();
    wake(session);
  }

  async function createSession(requestedWorkspace, origin) {
    const { name: workspace, root } = resolveWorkspace({ roots, rootDirs, workspace: requestedWorkspace, origin });
    if (sessions.size >= MAX_SESSIONS) {
      return { status: 429, body: { error: "Too many open bridge sessions.", code: "TOO_MANY_SESSIONS" } };
    }
    const broker = await ensureBrokerSession(root, { env: brokerEnv(env), ...brokerOptions });
    if (!broker?.endpoint) {
      return { status: 503, body: { error: "Could not start the local Codex broker.", code: "BROKER_UNAVAILABLE" } };
    }
    const target = parseBrokerEndpoint(broker.endpoint);
    const socket = await new Promise((resolve, reject) => {
      const connection = net.createConnection({ path: target.path });
      connection.once("connect", () => resolve(connection));
      connection.once("error", reject);
    }).catch((error) => error);
    if (socket instanceof Error) {
      return { status: 503, body: { error: `Could not connect to the local Codex broker: ${socket.message}`, code: "BROKER_UNAVAILABLE" } };
    }

    const session = {
      id: crypto.randomUUID(),
      workspace,
      root,
      socket,
      events: [],
      nextSeq: 1,
      lastBatch: 0,
      closed: false,
      error: null,
      waiters: new Set(),
      lastActivity: Date.now(),
      lineBuffer: ""
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      session.lineBuffer += chunk;
      let newline = session.lineBuffer.indexOf("\n");
      while (newline !== -1) {
        const line = session.lineBuffer.slice(0, newline);
        session.lineBuffer = session.lineBuffer.slice(newline + 1);
        newline = session.lineBuffer.indexOf("\n");
        if (!line.trim()) {
          continue;
        }
        try {
          pushEvent(session, JSON.parse(line));
        } catch {
          // Ignore malformed broker output; the broker only writes JSON lines.
        }
      }
    });
    socket.on("error", (error) => closeSession(session, error.message));
    socket.on("close", () => closeSession(session, session.error ?? "local Codex broker connection closed"));
    sessions.set(session.id, session);
    return { status: 200, body: { sessionId: session.id, workspace } };
  }

  function forwardMessages(session, batch, messages) {
    if (Number.isInteger(batch) && batch <= session.lastBatch) {
      return { status: 200, body: { accepted: 0, duplicate: true } };
    }
    if (!Array.isArray(messages) || messages.length > MAX_MESSAGES_PER_BATCH) {
      return { status: 400, body: { error: "messages must be an array of at most 100 JSON-RPC messages." } };
    }
    if (session.closed) {
      return { status: 409, body: { error: "Session is closed.", code: "SESSION_CLOSED" } };
    }
    if (Number.isInteger(batch)) {
      session.lastBatch = batch;
    }
    let accepted = 0;
    for (const raw of messages) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      if (typeof raw.method === "string" && BLOCKED_METHODS.has(raw.method)) {
        if (raw.id !== undefined) {
          pushEvent(session, { id: raw.id, error: { code: -32601, message: `${raw.method} is not allowed through the bridge.` } });
        }
        continue;
      }
      session.socket.write(`${JSON.stringify(rewriteMessageCwd(raw, session.root))}\n`);
      accepted += 1;
    }
    return { status: 200, body: { accepted } };
  }

  function pollEvents(session, after, waitSeconds, request, response) {
    session.events = session.events.filter((event) => event.seq > after);
    const respond = () => {
      session.lastActivity = Date.now();
      const events = session.events.filter((event) => event.seq > after);
      const drained = events.length === 0 && session.closed;
      sendJson(response, 200, { events, closed: drained, error: drained ? session.error : null });
      if (drained) {
        sessions.delete(session.id);
      }
    };
    if (session.events.length > 0 || session.closed || waitSeconds <= 0) {
      respond();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      session.waiters.delete(finish);
      respond();
    };
    const timer = setTimeout(finish, Math.min(waitSeconds, MAX_LONG_POLL_SECONDS) * 1000);
    session.waiters.add(finish);
    void request;
    response.on("close", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        session.waiters.delete(finish);
      }
    });
  }

  async function handle(request, response) {
    const url = new URL(request.url ?? "/", "http://bridge.local");
    const route = url.pathname.replace(/\/+$/, "");

    if (!isAuthorized(request.headers.authorization, token)) {
      return sendJson(response, 401, { error: "Missing or invalid bearer token.", code: "UNAUTHORIZED" });
    }

    if (request.method === "GET" && route === "/v1/health") {
      const codex = binaryAvailable("codex", ["--version"], { cwd: roots.values().next().value ?? rootDirs[0] });
      return sendJson(response, 200, {
        ok: true,
        bridgeVersion: BRIDGE_VERSION,
        codex: { available: codex.available, detail: codex.detail },
        workspaces: [...roots.keys()],
        rootDirs: rootDirs.length
      });
    }

    if (request.method === "POST" && route === "/v1/resolve") {
      const body = await readJsonBody(request);
      const { name } = resolveWorkspace({ roots, rootDirs, workspace: body?.workspace, origin: body?.origin });
      return sendJson(response, 200, { workspace: name, source: roots.has(body?.workspace) ? "root" : "root-dir" });
    }

    if (request.method === "POST" && route === "/v1/sessions") {
      const body = await readJsonBody(request);
      const workspace = String(body?.workspace ?? "");
      if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
        return sendJson(response, 400, { error: "A valid workspace name is required." });
      }
      const result = await createSession(workspace, body?.origin);
      return sendJson(response, result.status, result.body);
    }

    if (request.method === "POST" && route === "/v1/git") {
      const body = await readJsonBody(request);
      const { root } = resolveWorkspace({ roots, rootDirs, workspace: body?.workspace, origin: body?.origin });
      const result = runGitSync(root, { action: body?.action, branch: body?.branch, message: body?.message });
      return sendJson(response, result.ok ? 200 : 422, result);
    }

    const sessionMatch = /^\/v1\/sessions\/([A-Za-z0-9-]+)(\/messages|\/events)?$/.exec(route);
    if (sessionMatch) {
      const session = sessions.get(sessionMatch[1]);
      if (!session) {
        return sendJson(response, 404, { error: "Unknown or expired session.", code: "UNKNOWN_SESSION" });
      }
      session.lastActivity = Date.now();
      const tail = sessionMatch[2] ?? "";
      if (request.method === "DELETE" && tail === "") {
        closeSession(session, null);
        sessions.delete(session.id);
        return sendJson(response, 200, { closed: true });
      }
      if (request.method === "POST" && tail === "/messages") {
        const body = await readJsonBody(request);
        const result = forwardMessages(session, body?.batch, body?.messages);
        return sendJson(response, result.status, result.body);
      }
      if (request.method === "GET" && tail === "/events") {
        const after = Math.max(0, Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0);
        const wait = Math.max(0, Number.parseInt(url.searchParams.get("wait") ?? "0", 10) || 0);
        return pollEvents(session, after, wait, request, response);
      }
    }

    return sendJson(response, 404, { error: "Not found." });
  }

  const server = http.createServer((request, response) => {
    const started = Date.now();
    response.on("finish", () => {
      log(`${request.method} ${(request.url ?? "").split("?")[0]} ${response.statusCode} ${Date.now() - started}ms`);
    });
    handle(request, response).catch((error) => {
      if (!response.headersSent) {
        sendJson(response, error?.status ?? 500, { error: error instanceof Error ? error.message : String(error), ...(error?.code ? { code: error.code } : {}) });
      } else {
        response.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 5000;

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (session.waiters.size === 0 && now - session.lastActivity > idleMs) {
        closeSession(session, "idle timeout");
        sessions.delete(session.id);
      }
    }
  }, Math.min(60000, idleMs)).unref();

  const close = async () => {
    clearInterval(reaper);
    for (const session of sessions.values()) {
      closeSession(session, "bridge shutting down");
    }
    sessions.clear();
    await new Promise((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
  };

  return { server, sessions, close };
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    process.stdout.write(`${usage()}\n`);
    process.exitCode = subcommand ? 1 : 0;
    return;
  }
  const options = parseBridgeArgs(argv);
  const { host, port } = parseListen(options.listen);
  const rootDirs = parseRootDirs(options.rootDirs);
  const roots = parseRoots(options.roots, rootDirs);
  const token = loadToken({ tokenFile: options.tokenFile });
  const log = (line) => process.stderr.write(`[codex-bridge] ${new Date().toISOString()} ${line}\n`);

  const bridge = createBridgeServer({ token, roots, rootDirs, idleMs: options.idleMs, log });
  await new Promise((resolve, reject) => {
    bridge.server.once("error", reject);
    bridge.server.listen(port, host, resolve);
  });
  const address = bridge.server.address();
  log(`listening on ${typeof address === "object" ? `${address.address}:${address.port}` : address}; workspaces: ${[...roots.keys()].join(", ")}`);

  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
