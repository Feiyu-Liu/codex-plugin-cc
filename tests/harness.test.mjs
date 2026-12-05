import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { REMOTE_URL_ENV, REMOTE_TOKEN_ENV, REMOTE_WORKSPACE_ENV } from "../plugins/codex/scripts/lib/remote.mjs";

const COMPANION = fileURLToPath(new URL("../plugins/codex/scripts/codex-companion.mjs", import.meta.url));
const REMOTE_ENV = {
  [REMOTE_URL_ENV]: "https://unreachable.invalid",
  [REMOTE_TOKEN_ENV]: "test-token",
  [REMOTE_WORKSPACE_ENV]: "test-workspace"
};

function setRemoteEnv(t) {
  const previous = Object.fromEntries(Object.keys(REMOTE_ENV).map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  Object.assign(process.env, REMOTE_ENV);
}

test("run scrubs inherited and explicit remote environments unless opted out", (t) => {
  setRemoteEnv(t);
  const env = { ...process.env };
  const args = ["-e", `console.log(JSON.stringify(${JSON.stringify(Object.keys(REMOTE_ENV))}.map(name => process.env[name] ?? null)))`];
  for (const options of [{}, { env }]) {
    const result = run(process.execPath, args, options);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [null, null, null]);
  }
  const kept = run(process.execPath, args, { env, keepRemoteEnv: true });
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(JSON.parse(kept.stdout), Object.values(REMOTE_ENV));
  for (const [name, value] of Object.entries(REMOTE_ENV)) {
    assert.equal(env[name], value);
    assert.equal(process.env[name], value);
  }
});

test("fake Codex tasks ignore remote settings inherited from the shell", (t) => {
  setRemoteEnv(t);
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = buildEnv(binDir);
  for (const name of Object.keys(REMOTE_ENV)) {
    assert.equal(Object.hasOwn(env, name), false);
  }
  const result = run(process.execPath, [COMPANION, "task", "check harness isolation"], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);
  const state = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(state.lastTurnStart.prompt.includes("check harness isolation"), true);
});
