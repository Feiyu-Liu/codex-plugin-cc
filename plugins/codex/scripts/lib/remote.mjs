/**
 * Remote bridge support: lets the companion talk to a `codex-bridge.mjs`
 * running on another machine (for example a Mac exposed through a Cloudflare
 * named tunnel) over plain HTTPS/1.1 request/response calls.
 *
 * The transport deliberately avoids WebSockets, raw TCP and HTTP/2 so it can
 * pass through restrictive egress proxies that only allow CONNECT on 443.
 * Outbound HTTPS honors HTTPS_PROXY / NO_PROXY with a zero-dependency
 * CONNECT tunnel; TLS trust comes from Node's defaults plus
 * NODE_EXTRA_CA_CERTS.
 */
import { spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import tls from "node:tls";

import { resolveWorkspaceRoot } from "./workspace.mjs";

export const REMOTE_URL_ENV = "CODEX_COMPANION_REMOTE_URL";
export const REMOTE_TOKEN_ENV = "CODEX_COMPANION_REMOTE_TOKEN";
export const REMOTE_WORKSPACE_ENV = "CODEX_COMPANION_REMOTE_WORKSPACE";

export const BRIDGE_API_PREFIX = "/v1";
export const DEFAULT_LONG_POLL_WAIT_SECONDS = 25;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export class RemoteBridgeError extends Error {
  constructor(message, { status = null, code = null, fatal = false, body = null } = {}) {
    super(message);
    this.name = "RemoteBridgeError";
    this.status = status;
    this.code = code;
    this.fatal = fatal;
    this.body = body;
  }
}

function normalizeBaseUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) {
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${REMOTE_URL_ENV} is not a valid URL: ${value}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error(`${REMOTE_URL_ENV} must use https:// (plain http:// is only allowed for loopback testing).`);
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url;
}

export function isRemoteMode(env = process.env) {
  return Boolean(String(env?.[REMOTE_URL_ENV] ?? "").trim());
}

export function resolveRemoteWorkspace(cwd, env = process.env) {
  const explicit = String(env?.[REMOTE_WORKSPACE_ENV] ?? "").trim();
  if (explicit) {
    return explicit;
  }
  return path.basename(resolveWorkspaceRoot(cwd)) || "workspace";
}

export function getRemoteConfig(cwd = process.cwd(), env = process.env) {
  const baseUrl = normalizeBaseUrl(env?.[REMOTE_URL_ENV]);
  if (!baseUrl) {
    return null;
  }
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: resolveWorkspaceRoot(cwd), encoding: "utf8", timeout: 3000, windowsHide: true
  });
  let origin = result.status === 0 ? result.stdout.trim() || null : null;
  if (origin) {
    if (origin.includes("://")) {
      try {
        const url = new URL(origin);
        url.username = "";
        url.password = "";
        origin = url.toString();
      } catch {
        origin = null;
      }
    } else {
      origin = origin.replace(/^[^/]*@/, "");
    }
  }
  const token = String(env?.[REMOTE_TOKEN_ENV] ?? "").trim() || null;
  return {
    baseUrl,
    url: baseUrl.toString().replace(/\/$/, ""),
    token,
    workspace: resolveRemoteWorkspace(cwd, env),
    origin,
    env
  };
}

function readProxyEnv(env, name) {
  return String(env?.[name] ?? env?.[name.toLowerCase()] ?? "").trim() || null;
}

export function shouldBypassProxy(hostname, env = process.env) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  if (LOOPBACK_HOSTS.has(host) || LOOPBACK_HOSTS.has(`[${host}]`)) {
    return true;
  }
  const noProxy = readProxyEnv(env, "NO_PROXY");
  if (!noProxy) {
    return false;
  }
  for (const rawEntry of noProxy.split(",")) {
    let entry = rawEntry.trim().toLowerCase();
    if (!entry) {
      continue;
    }
    if (entry === "*") {
      return true;
    }
    entry = entry.replace(/:\d+$/, "");
    if (entry.startsWith("*.")) {
      entry = entry.slice(1);
    }
    if (entry.startsWith(".")) {
      if (host.endsWith(entry) || host === entry.slice(1)) {
        return true;
      }
      continue;
    }
    if (host === entry || host.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

export function resolveProxyUrl(targetUrl, env = process.env) {
  if (targetUrl.protocol !== "https:") {
    return null;
  }
  if (shouldBypassProxy(targetUrl.hostname, env)) {
    return null;
  }
  const raw = readProxyEnv(env, "HTTPS_PROXY");
  if (!raw) {
    return null;
  }
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    return null;
  }
}

function openProxyTunnel(proxyUrl, targetUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const targetPort = Number(targetUrl.port || 443);
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const headers = { Host: authority };
    if (proxyUrl.username || proxyUrl.password) {
      const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const transport = proxyUrl.protocol === "https:" ? https : http;
    const request = transport.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80)),
      method: "CONNECT",
      path: authority,
      headers,
      timeout: timeoutMs
    });
    request.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(
          new RemoteBridgeError(`Proxy refused CONNECT to ${authority} (HTTP ${response.statusCode}).`, {
            status: response.statusCode,
            code: "PROXY_CONNECT_FAILED",
            fatal: response.statusCode === 403 || response.statusCode === 407
          })
        );
        return;
      }
      resolve(socket);
    });
    request.once("timeout", () => {
      request.destroy(new RemoteBridgeError(`Timed out opening proxy tunnel to ${authority}.`, { code: "ETIMEDOUT" }));
    });
    request.once("error", reject);
    request.end();
  });
}

/**
 * Perform one JSON HTTP(S) request against the bridge.
 * @returns {Promise<{ status: number, body: any }>}
 */
export async function bridgeRequest(config, method, apiPath, body = undefined, options = {}) {
  const basePath = config.baseUrl.pathname.replace(/\/+$/, "");
  const targetUrl = new URL(config.baseUrl.toString());
  const [apiPathname, apiQuery = ""] = `${basePath}${BRIDGE_API_PREFIX}${apiPath}`.split("?", 2);
  targetUrl.pathname = apiPathname;
  targetUrl.search = apiQuery ? `?${apiQuery}` : "";
  const timeoutMs = options.timeoutMs ?? 30000;
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  const headers = {
    Accept: "application/json",
    "User-Agent": "codex-companion-remote"
  };
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(payload.length);
  }
  if (config.token) {
    headers.Authorization = `Bearer ${config.token}`;
  }

  const isHttps = targetUrl.protocol === "https:";
  const proxyUrl = resolveProxyUrl(targetUrl, config.env ?? process.env);
  let tunnelSocket = null;
  if (proxyUrl) {
    tunnelSocket = await openProxyTunnel(proxyUrl, targetUrl, timeoutMs);
    // The egress proxy may reset the tunnel after the exchange; errors that
    // matter surface on the TLS socket / request instead.
    tunnelSocket.on("error", () => {});
  }

  return await new Promise((resolve, reject) => {
    const transport = isHttps ? https : http;
    const requestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname.replace(/^\[|\]$/g, ""),
      port: Number(targetUrl.port || (isHttps ? 443 : 80)),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers,
      timeout: timeoutMs
    };
    if (!tunnelSocket) {
      requestOptions.agent = false;
    } else {
      // Node only honors createConnection when no agent is set: `agent: false`
      // would silently open a direct connection and bypass the proxy.
      requestOptions.createConnection = () => {
        const secureSocket = tls.connect({ socket: tunnelSocket, servername: targetUrl.hostname, ALPNProtocols: ["http/1.1"] });
        secureSocket.on("error", () => {});
        return secureSocket;
      };
    }

    const request = transport.request(requestOptions, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        tunnelSocket?.destroy();
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { raw: text.slice(0, 500) };
          }
        }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });

    const abort = () => request.destroy(new RemoteBridgeError("Remote bridge request aborted.", { code: "ABORTED" }));
    if (options.signal) {
      if (options.signal.aborted) {
        abort();
      } else {
        options.signal.addEventListener("abort", abort, { once: true });
        request.once("close", () => options.signal.removeEventListener("abort", abort));
      }
    }
    request.once("timeout", () => {
      request.destroy(new RemoteBridgeError(`Remote bridge request timed out after ${timeoutMs}ms.`, { code: "ETIMEDOUT" }));
    });
    request.once("error", (error) => {
      tunnelSocket?.destroy();
      reject(error);
    });
    if (payload) {
      request.write(payload);
    }
    request.end();
  });
}

export function describeBridgeFailure(status, body) {
  const detail = body?.error ? `: ${body.error}` : "";
  if (status === 401) {
    return `Remote bridge rejected the credentials (HTTP 401)${detail}. Check the bearer token saved for the bridge host.`;
  }
  if (status === 403) {
    return `Remote bridge refused the request (HTTP 403)${detail}.`;
  }
  if (status === 404) {
    return `Remote bridge resource not found (HTTP 404)${detail}.`;
  }
  return `Remote bridge returned HTTP ${status}${detail}.`;
}

export function isRetryableBridgeFailure(error) {
  if (error instanceof RemoteBridgeError) {
    if (error.fatal) {
      return false;
    }
    if (error.status != null) {
      return error.status === 408 || error.status === 429 || error.status >= 500;
    }
    return error.code !== "ABORTED";
  }
  return true;
}

/**
 * Call the bridge and throw a RemoteBridgeError on non-2xx responses.
 */
export async function bridgeCall(config, method, apiPath, body = undefined, options = {}) {
  const { status, body: responseBody } = await bridgeRequest(config, method, apiPath, body, options);
  if (status >= 200 && status < 300) {
    return responseBody ?? {};
  }
  throw new RemoteBridgeError(describeBridgeFailure(status, responseBody), {
    status,
    code: responseBody?.code ?? null,
    fatal: status === 400 || status === 401 || status === 403 || status === 404 || status === 409,
    body: responseBody
  });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

/**
 * bridgeCall with exponential backoff for transient failures (network errors,
 * 5xx from the tunnel while the remote machine reconnects, 429).
 */
export async function bridgeCallWithRetry(config, method, apiPath, body = undefined, options = {}) {
  const budgetMs = options.retryBudgetMs ?? 120000;
  const started = Date.now();
  let delay = options.initialDelayMs ?? 500;
  for (;;) {
    try {
      return await bridgeCall(config, method, apiPath, body, options);
    } catch (error) {
      if (options.signal?.aborted || !isRetryableBridgeFailure(error) || Date.now() - started + delay > budgetMs) {
        throw error;
      }
      await sleep(delay, options.signal);
      delay = Math.min(delay * 2, options.maxDelayMs ?? 8000);
    }
  }
}

export async function getRemoteHealth(config) {
  return bridgeCall(config, "GET", "/health", undefined, { timeoutMs: 20000 });
}

export async function runRemoteGitSync(config, { action, branch, message = null }) {
  return bridgeCall(
    config,
    "POST",
    "/git",
    { workspace: config.workspace, origin: config.origin, action, branch, message },
    { timeoutMs: 180000 }
  );
}
