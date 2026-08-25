#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertSupportedNodeVersion,
  ProcessRegistry,
  runProcess,
  sanitizeCodexEnvironment,
  startParentDeathMonitor,
} from "./codex_workflow_runtime.mjs";

const INTERFACE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(INTERFACE_DIR);
const RUNTIME = path.join(INTERFACE_DIR, "codex_workflow_runtime.mjs");
const FIXTURES = path.join(INTERFACE_DIR, "fixtures", "codex_runtime");

test("enforces the Node.js 18 runtime boundary", () => {
  assert.throws(() => assertSupportedNodeVersion("17.9.1"), /Node\.js 18\+/);
  assert.doesNotThrow(() => assertSupportedNodeVersion("18.0.0"));
  assert.doesNotThrow(() => assertSupportedNodeVersion("22.4.1"));
});

test("sanitizes API billing and direct-token authentication overrides", () => {
  const clean = sanitizeCodexEnvironment({
    PATH: "/usr/bin",
    CODEX_HOME: "/persistent-chatgpt-login",
    OPENAI_API_KEY: "api-key",
    OPENAI_BASE_URL: "https://gateway.invalid",
    CODEX_ACCESS_TOKEN: "access-token",
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: "https://auth.invalid",
    CHATGPT_REFRESH_TOKEN: "refresh-token",
    ANTHROPIC_API_KEY: "anthropic-key",
    CLAUDE_CODE_OAUTH_TOKEN: "claude-subscription-token",
    LLM_GATEWAY_KEY: "gateway-key",
  });
  assert.deepEqual(clean, {
    PATH: "/usr/bin",
    CODEX_HOME: "/persistent-chatgpt-login",
  });
});

test("parent-death monitor aborts a runtime after launcher re-parenting", async () => {
  const controller = new AbortController();
  let currentParentPid = 42;
  const stop = startParentDeathMonitor(controller, {
    parentPid: 42,
    getParentPid: () => currentParentPid,
    pollMs: 5,
  });
  try {
    currentParentPid = 99;
    await new Promise((resolve) => controller.signal.addEventListener("abort", resolve, { once: true }));
    assert.equal(controller.signal.reason?.code, "PARENT_EXIT");
    assert.equal(controller.signal.reason?.exitCode, 143);
  } finally {
    stop();
  }
});

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return Boolean(await predicate());
}

test("process-group escalation kills an ignoring descendant after its leader exits", async (t) => {
  if (process.platform === "win32") t.skip("POSIX process-group behavior");
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "geak-process-tree-test-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const marker = path.join(tempDir, "grandchild.pid");
  const grandchildScript = path.join(tempDir, "grandchild.mjs");
  const leaderScript = path.join(tempDir, "leader.mjs");
  await writeFile(grandchildScript, `
import fs from "node:fs";
const marker = process.argv[2];
fs.writeFileSync(marker, String(process.pid));
process.on("SIGTERM", () => fs.appendFileSync(marker, ":term"));
setInterval(() => {}, 1_000);
`, "utf8");
  await writeFile(leaderScript, `
import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(grandchildScript)}, process.argv[2]], {
  stdio: "ignore",
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1_000);
`, "utf8");

  const registry = new ProcessRegistry({ killGraceMs: 100 });
  const running = runProcess(process.execPath, [leaderScript, marker], {
    cwd: tempDir,
    env: process.env,
    processRegistry: registry,
  });
  assert.equal(await waitFor(() => pathExists(marker)), true, "grandchild never became ready");
  const grandchildPid = Number.parseInt((await readFile(marker, "utf8")).split(":", 1)[0], 10);
  t.after(() => {
    if (processIsAlive(grandchildPid)) {
      try { process.kill(grandchildPid, "SIGKILL"); } catch {}
    }
  });

  await registry.terminateAll();
  await running;
  assert.equal(
    await waitFor(() => !processIsAlive(grandchildPid)),
    true,
    `ignoring grandchild ${grandchildPid} survived escalation`,
  );
  assert.equal(registry.records.size, 0);
});

function spawnAndCapture(command, argv, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, options);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function runRuntime(t, fixtureName, args, extra = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "geak-codex-runtime-test-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const argsFile = path.join(tempDir, "args.json");
  const resultFile = path.join(tempDir, "result.json");
  await writeFile(argsFile, `${JSON.stringify(args)}\n`, "utf8");

  // Runtime-control knobs from a developer's shell must not change test
  // semantics (for example an ambient external-sandbox acknowledgement would
  // defeat the rejection tests below). Each test opts in explicitly.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GEAK_CODEX_") || key === "GEAK_NODE_BIN") delete env[key];
  }
  Object.assign(env, extra.env ?? {});
  if (extra.offlineAuth) {
    const authBin = path.join(tempDir, "offline-auth-codex.mjs");
    await writeFile(authBin, `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv[0] === "exec" && argv[1] === "--help") {
  process.stdout.write("--config --ephemeral --ignore-user-config --ignore-rules --output-schema --output-last-message --skip-git-repo-check\\n");
  process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") {
  process.stdout.write("Logged in using ChatGPT\\n");
  process.exit(0);
}
process.exit(97);
`, "utf8");
    await chmod(authBin, 0o755);
    env.GEAK_CODEX_BIN = authBin;
  }
  for (const key of extra.unsetEnv ?? []) delete env[key];
  const processResult = await spawnAndCapture(
    process.execPath,
    [
      RUNTIME,
      "--script", path.join(FIXTURES, fixtureName),
      "--args-file", argsFile,
      "--result-file", resultFile,
      "--cwd", extra.cwd ?? tempDir,
      ...(extra.runtimeArgs ?? []),
    ],
    { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let result;
  if (await pathExists(resultFile)) {
    result = JSON.parse(await readFile(resultFile, "utf8"));
  }
  return { ...processResult, result, resultFile, tempDir };
}

test("passes args through, returns the top-level value, and emits phase/log trace", async (t) => {
  const run = await runRuntime(
    t,
    "args_and_trace.js",
    { message: "hello", nested: { count: 2 } },
    { offlineAuth: true, unsetEnv: ["OPENAI_API_KEY"] },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, "");
  assert.deepEqual(run.result, {
    message: "hello",
    nested: { count: 2 },
    missing_is_undefined: true,
  });
  assert.match(run.stderr, /FixturePhase/);
  assert.match(run.stderr, /fixture:hello/);
});

test("shadows accidental ambient-global use and exposes deterministic Math", async (t) => {
  const run = await runRuntime(t, "ambient_globals.js", {}, { offlineAuth: true });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, {
    dateUnavailable: true,
    processUnavailable: true,
    globalUnavailable: true,
    networkUnavailable: true,
    requireUnavailable: true,
    functionConstructorUnavailable: true,
    randomUnavailable: true,
    deterministicMathWorks: 9,
  });
});

test("rejects dynamic imports in Workflow source", async (t) => {
  const run = await runRuntime(t, "dynamic_import.js", {}, { offlineAuth: true });
  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /dynamic import is unavailable/);
  assert.equal(await pathExists(run.resultFile), false);
});

test("rejects a broad handoff artifact root before workflow evaluation", async (t) => {
  const run = await runRuntime(
    t,
    "args_and_trace.js",
    { message: "unsafe", exp_root: path.parse(process.cwd()).root, eval_dir: "/unsafe-eval" },
    { offlineAuth: true, unsetEnv: ["GEAK_CODEX_EXTERNAL_SANDBOX"] },
  );

  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /args\.exp_root is too broad/);
  assert.equal(await pathExists(run.resultFile), false);
});

for (const knowledgeRoot of ["kb_artifacts_dir", "kb_store_dir"]) {
  test(`rejects a broad ${knowledgeRoot} before workflow evaluation`, async (t) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "geak-kb-root-reject-"));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    const expRoot = path.join(tempDir, "artifacts");
    const run = await runRuntime(
      t,
      "args_and_trace.js",
      {
        message: "unsafe-kb",
        exp_root: expRoot,
        eval_dir: path.join(expRoot, "eval"),
        [knowledgeRoot]: path.parse(process.cwd()).root,
      },
      { offlineAuth: true, unsetEnv: ["GEAK_CODEX_EXTERNAL_SANDBOX"] },
    );

    assert.notEqual(run.code, 0);
    assert.match(run.stderr, new RegExp(`args\\.${knowledgeRoot} is too broad`));
    assert.equal(await pathExists(run.resultFile), false);
  });
}

test("rejects a scoped-looking KB symlink that resolves to the GEAK checkout", async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "geak-kb-symlink-reject-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const checkoutLink = path.join(tempDir, "scoped-kb");
  await symlink(REPO_ROOT, checkoutLink, "dir");
  const expRoot = path.join(tempDir, "artifacts");
  const run = await runRuntime(
    t,
    "args_and_trace.js",
    {
      message: "unsafe-kb-symlink",
      exp_root: expRoot,
      eval_dir: path.join(expRoot, "eval"),
      kb_artifacts_dir: checkoutLink,
    },
    { offlineAuth: true, unsetEnv: ["GEAK_CODEX_EXTERNAL_SANDBOX"] },
  );

  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /args\.kb_artifacts_dir is too broad/);
  assert.equal(await pathExists(run.resultFile), false);
});

test("resolves recursive workflow paths relative to the calling workflow", async (t) => {
  const run = await runRuntime(
    t,
    "recursive_parent.js",
    { value: 21 },
    { offlineAuth: true, unsetEnv: ["OPENAI_API_KEY"] },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, {
    parent: 21,
    child: { doubled: 42, marker: "from-parent" },
  });
});

test("parallel preserves input ordering and converts a failed branch to null", async (t) => {
  const run = await runRuntime(
    t,
    "parallel.js",
    {},
    { offlineAuth: true, unsetEnv: ["OPENAI_API_KEY"] },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, ["slow-first", null, "fast-third"]);
  assert.match(run.stderr, /intentional parallel fixture failure/);
});

test("pipeline runs stages sequentially per item and preserves item ordering", async (t) => {
  const run = await runRuntime(
    t,
    "pipeline.js",
    {},
    { offlineAuth: true, unsetEnv: ["OPENAI_API_KEY"] },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result.results, [
    { value: 8, original: 3, index: 0 },
    { value: 16, original: 7, index: 1 },
  ]);
  assert.deepEqual(new Set(run.result.stageTrace), new Set([
    "first:0:3:3",
    "second:0:4:3",
    "first:1:7:7",
    "second:1:8:7",
  ]));
  for (const index of [0, 1]) {
    const first = run.result.stageTrace.findIndex((entry) => entry.startsWith(`first:${index}:`));
    const second = run.result.stageTrace.findIndex((entry) => entry.startsWith(`second:${index}:`));
    assert.ok(first >= 0 && second > first, `item ${index} stages ran out of order`);
  }
});

async function makeFakeCodex(t, authMode) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "geak-fake-codex-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const bin = path.join(tempDir, "fake-codex.mjs");
  const log = path.join(tempDir, "invocations.jsonl");
  const source = `#!/usr/bin/env node
import fs from "node:fs";

const argv = process.argv.slice(2);
const append = (value) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(value) + "\\n");
const apiKeyPresent = Object.prototype.hasOwnProperty.call(process.env, "OPENAI_API_KEY");

if (argv[0] === "exec" && argv[1] === "--help") {
  append({ kind: "help", argv, apiKeyPresent });
  if (apiKeyPresent) {
    process.stderr.write("OPENAI_API_KEY leaked to CLI preflight\\n");
    process.exit(90);
  }
  const help = process.env.FAKE_CODEX_HELP_MODE === "old"
    ? "--ephemeral --output-schema"
    : "--config --ephemeral --ignore-user-config --ignore-rules --output-schema --output-last-message --skip-git-repo-check";
  process.stdout.write(help + "\\n");
  process.exit(0);
}

if (argv[0] === "login" && argv[1] === "status") {
  append({ kind: "login", argv, apiKeyPresent });
  if (apiKeyPresent) {
    process.stderr.write("OPENAI_API_KEY leaked to auth preflight\\n");
    process.exit(91);
  }
  if (process.env.FAKE_CODEX_AUTH === "missing") {
    process.stderr.write("Not logged in\\n");
    process.exit(1);
  }
  if (process.env.FAKE_CODEX_AUTH === "api") {
    process.stdout.write("Logged in using an API key\\n");
    process.exit(0);
  }
  process.stdout.write("Logged in using ChatGPT\\n");
  process.exit(0);
}

if (argv[0] !== "exec") {
  append({ kind: "unexpected", argv, apiKeyPresent });
  process.stderr.write("unexpected fake Codex command\\n");
  process.exit(92);
}

const schemaIndex = argv.indexOf("--output-schema");
const outputLongIndex = argv.indexOf("--output-last-message");
const outputShortIndex = argv.indexOf("-o");
const outputIndex = outputLongIndex >= 0 ? outputLongIndex : outputShortIndex;
const cwdIndex = argv.indexOf("-C");
const prompt = fs.readFileSync(0, "utf8");
const schema = schemaIndex >= 0 ? JSON.parse(fs.readFileSync(argv[schemaIndex + 1], "utf8")) : null;
append({ kind: "exec", argv, apiKeyPresent, prompt, schema });

if (prompt.includes("timeout-first")) {
  setTimeout(() => process.exit(94), 60_000);
  await new Promise(() => {});
}

const envelopeMode = schema?.properties?.geak_result_json?.type === "string";

const failures = [];
if (apiKeyPresent) failures.push("OPENAI_API_KEY leaked to exec");
if (!argv.includes("--ephemeral")) failures.push("missing --ephemeral");
if (schemaIndex < 0 || !argv[schemaIndex + 1]) failures.push("missing --output-schema path");
if (outputIndex < 0 || !argv[outputIndex + 1]) failures.push("missing output-last-message path");
if (cwdIndex < 0 || argv[cwdIndex + 1] !== process.env.FAKE_EXPECT_CWD) failures.push("missing or wrong -C cwd");
if (!prompt.includes("fixture response")) failures.push("prompt was not provided on stdin");
if (envelopeMode) {
  if (schema?.additionalProperties !== false || schema?.required?.length !== 1) {
    failures.push("loose schema did not use a strict envelope");
  }
  if (!prompt.includes("ORIGINAL GEAK SCHEMA") || !prompt.includes('"additionalProperties": true')) {
    failures.push("original loose schema was not embedded in the prompt");
  }
} else if (
  schema?.properties?.answer?.type !== "string"
  || schema?.properties?.count?.type !== "integer"
) {
  failures.push("wrong direct JSON schema");
}
if (failures.length) {
  process.stderr.write(failures.join("; ") + "\\n");
  process.exit(93);
}

let response;
if (envelopeMode) {
  const inner = process.env.FAKE_CODEX_RESULT_MODE === "invalid"
    ? { optional_note: 7 }
    : {
        answer: "from-envelope",
        optional_note: "preserved",
        metadata: { backend: "hip", score: 1.25 },
        extra_top_level: "allowed-by-geak",
      };
  response = { geak_result_json: JSON.stringify(inner) };
} else {
  response = { answer: "from-fake-codex", count: 2 };
}
fs.writeFileSync(argv[outputIndex + 1], JSON.stringify(response) + "\\n");
`;
  await writeFile(bin, source, "utf8");
  await chmod(bin, 0o755);
  return { bin, log, authMode };
}

async function readInvocationLog(log) {
  if (!(await pathExists(log))) return [];
  return (await readFile(log, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("schema-bearing agent uses subscription-authenticated ephemeral Codex exec", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-agent-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const expRoot = path.join(cwd, "artifacts");
  const evalDir = path.join(expRoot, "eval");

  const run = await runRuntime(
    t,
    "schema_agent.js",
    { subject: "matmul", exp_root: expRoot, eval_dir: evalDir },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
        OPENAI_API_KEY: "must-be-sanitized",
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, { answer: "from-fake-codex", count: 2 });
  const invocations = await readInvocationLog(fake.log);
  assert.equal(invocations.length, 3, JSON.stringify(invocations));
  assert.equal(invocations[0].kind, "help");
  assert.equal(invocations[0].apiKeyPresent, false);
  assert.equal(invocations[1].kind, "login");
  assert.equal(invocations[1].apiKeyPresent, false);
  assert.equal(invocations[2].kind, "exec");
  assert.equal(invocations[2].apiKeyPresent, false);
  assert.match(invocations[2].prompt, /matmul/);
  assert.deepEqual(invocations[2].schema.required, ["answer", "count"]);
  for (const flag of [
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--output-schema",
    "--output-last-message",
  ]) {
    assert.equal(invocations[2].argv.includes(flag), true, `missing ${flag}`);
  }
  const sandboxIndex = invocations[2].argv.indexOf("--sandbox");
  assert.equal(invocations[2].argv[sandboxIndex + 1], "workspace-write");
  const writableRoots = invocations[2].argv.flatMap((entry, index, argv) => (
    entry === "--add-dir" ? [argv[index + 1]] : []
  ));
  assert.equal(writableRoots.includes(await realpath(expRoot)), true);
  assert.equal(writableRoots.includes(await realpath(evalDir)), true);
  const configs = invocations[2].argv.flatMap((entry, index, argv) => (
    entry === "--config" ? [argv[index + 1]] : []
  ));
  assert.equal(configs.includes("shell_environment_policy.ignore_default_excludes=false"), true);
  assert.equal(configs.includes('model_reasoning_effort="low"'), true);
});

test("creates and grants latest-main KB defaults without widening tuning paths", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-kb-defaults-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const sourceRoot = path.join(cwd, "source");
  const workflowDir = path.join(sourceRoot, "nested", "..", "e2e_workflow");
  const expRoot = path.join(cwd, "artifacts");
  const evalDir = path.join(expRoot, "eval");
  const tuningDir = path.join(sourceRoot, "tuning_skillset");
  const installedPackageDir = path.join(cwd, "venv", "site-packages");

  const run = await runRuntime(
    t,
    "schema_agent.js",
    {
      subject: "kb-defaults",
      workflow_dir: workflowDir,
      exp_root: expRoot,
      eval_dir: evalDir,
      tuning_skillset_dir: tuningDir,
      installed_package_dir: installedPackageDir,
    },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  const expectedArtifacts = path.join(sourceRoot, "kb_artifacts");
  const expectedStore = path.join(sourceRoot, "kb_store_local");
  assert.equal(await pathExists(expectedArtifacts), true);
  assert.equal(await pathExists(expectedStore), true);
  const execution = (await readInvocationLog(fake.log)).find((entry) => entry.kind === "exec");
  const writableRoots = execution.argv.flatMap((entry, index, argv) => (
    entry === "--add-dir" ? [argv[index + 1]] : []
  ));
  assert.equal(writableRoots.includes(await realpath(expectedArtifacts)), true);
  assert.equal(writableRoots.includes(await realpath(expectedStore)), true);
  assert.equal(writableRoots.includes(tuningDir), false);
  assert.equal(writableRoots.includes(installedPackageDir), false);
});

test("creates and grants explicit canonical KB roots", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-kb-explicit-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const expRoot = path.join(cwd, "artifacts");
  const explicitArtifacts = path.join(cwd, "state", "nested", "..", "kb-artifacts");
  const explicitStore = path.join(cwd, "state", "nested", "..", "kb-store");
  const expectedArtifacts = path.resolve(explicitArtifacts);
  const expectedStore = path.resolve(explicitStore);

  const run = await runRuntime(
    t,
    "schema_agent.js",
    {
      subject: "kb-explicit",
      exp_root: expRoot,
      eval_dir: path.join(expRoot, "eval"),
      kb_artifacts_dir: explicitArtifacts,
      kb_store_dir: explicitStore,
    },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.equal(await pathExists(expectedArtifacts), true);
  assert.equal(await pathExists(expectedStore), true);
  const execution = (await readInvocationLog(fake.log)).find((entry) => entry.kind === "exec");
  const writableRoots = execution.argv.flatMap((entry, index, argv) => (
    entry === "--add-dir" ? [argv[index + 1]] : []
  ));
  assert.equal(writableRoots.includes(await realpath(expectedArtifacts)), true);
  assert.equal(writableRoots.includes(await realpath(expectedStore)), true);
});

test("rejects an incompatible Codex CLI before an agent turn", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const run = await runRuntime(
    t,
    "schema_agent.js",
    { subject: "old-cli" },
    {
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_CODEX_HELP_MODE: "old",
      },
    },
  );

  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /Codex CLI is too old or incompatible/);
  assert.equal(await pathExists(run.resultFile), false);
  const invocations = await readInvocationLog(fake.log);
  assert.equal(invocations.length, 1, JSON.stringify(invocations));
  assert.equal(invocations[0].kind, "help");
});

for (const [name, sandboxEnv] of [
  ["danger-full-access", { GEAK_CODEX_SANDBOX: "danger-full-access" }],
  ["sandbox bypass", { GEAK_CODEX_BYPASS_SANDBOX: "1" }],
  ["command network access", { GEAK_CODEX_NETWORK_ACCESS: "1" }],
]) {
  test(`rejects ${name} without an explicit external-sandbox acknowledgement`, async (t) => {
    const fake = await makeFakeCodex(t, "chatgpt");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-sandbox-gate-cwd-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const run = await runRuntime(
      t,
      "schema_agent.js",
      { subject: "sandbox-gate" },
      {
        cwd,
        env: {
          GEAK_CODEX_BIN: fake.bin,
          FAKE_CODEX_LOG: fake.log,
          FAKE_CODEX_AUTH: fake.authMode,
          FAKE_EXPECT_CWD: cwd,
          ...sandboxEnv,
        },
      },
    );

    assert.notEqual(run.code, 0);
    assert.match(run.stderr, /GEAK_CODEX_EXTERNAL_SANDBOX=1/);
    const invocations = await readInvocationLog(fake.log);
    assert.equal(invocations.filter((entry) => entry.kind === "exec").length, 0);
  });
}

test("allows sandbox bypass only with the external worker acknowledgement", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-sandbox-bypass-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = await runRuntime(
    t,
    "schema_agent.js",
    { subject: "sandbox-bypass" },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        GEAK_CODEX_BYPASS_SANDBOX: "1",
        GEAK_CODEX_EXTERNAL_SANDBOX: "1",
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  const execution = (await readInvocationLog(fake.log)).find((entry) => entry.kind === "exec");
  assert.equal(execution.argv.includes("--dangerously-bypass-approvals-and-sandbox"), true);
  assert.equal(execution.argv.includes("--sandbox"), false);
});

test("enables command network access without abandoning workspace-write", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-network-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = await runRuntime(
    t,
    "schema_agent.js",
    { subject: "network" },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        GEAK_CODEX_NETWORK_ACCESS: "1",
        GEAK_CODEX_EXTERNAL_SANDBOX: "1",
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  const execution = (await readInvocationLog(fake.log)).find((entry) => entry.kind === "exec");
  const configs = execution.argv.flatMap((entry, index, argv) => (
    entry === "--config" ? [argv[index + 1]] : []
  ));
  assert.equal(configs.includes("sandbox_workspace_write.network_access=true"), true);
  const sandboxIndex = execution.argv.indexOf("--sandbox");
  assert.equal(execution.argv[sandboxIndex + 1], "workspace-write");
  assert.equal(execution.argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
});

test("loose GEAK schema uses a strict envelope and preserves free-form data", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-envelope-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const run = await runRuntime(
    t,
    "loose_schema_agent.js",
    { subject: "envelope" },
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
        OPENAI_API_KEY: "must-be-sanitized",
      },
    },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.result, {
    answer: "from-envelope",
    optional_note: "preserved",
    metadata: { backend: "hip", score: 1.25 },
    extra_top_level: "allowed-by-geak",
  });
  const invocations = await readInvocationLog(fake.log);
  assert.equal(invocations[2].schema.additionalProperties, false);
  assert.deepEqual(invocations[2].schema.required, ["geak_result_json"]);
  assert.match(invocations[2].prompt, /ORIGINAL GEAK SCHEMA/);
  assert.match(invocations[2].prompt, /"optional_note"/);
  const configs = invocations[2].argv.flatMap((entry, index, argv) => (
    entry === "--config" ? [argv[index + 1]] : []
  ));
  assert.equal(configs.includes('model_reasoning_effort="high"'), true);
});

test("loose-schema envelope is validated against the original GEAK schema", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-invalid-envelope-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = await runRuntime(
    t,
    "loose_schema_agent.js",
    { subject: "invalid-envelope" },
    {
      env: {
        GEAK_CODEX_BIN: fake.bin,
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
        FAKE_CODEX_RESULT_MODE: "invalid",
      },
      cwd,
    },
  );

  assert.notEqual(run.code, 0);
  assert.match(run.stderr, /failed the original GEAK schema/);
  assert.match(run.stderr, /answer is required/);
});

test("per-agent timeout kills the child and releases the concurrency permit", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-timeout-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = await runRuntime(
    t,
    "agent_timeout.js",
    {},
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        GEAK_CODEX_MAX_CONCURRENCY: "1",
        GEAK_CODEX_KILL_GRACE_MS: "50",
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
      runtimeArgs: ["--timeout-s", "5"],
    },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.result.firstTimedOut, true);
  assert.deepEqual(run.result.second, { answer: "from-fake-codex", count: 2 });
  const invocations = await readInvocationLog(fake.log);
  assert.equal(invocations.filter((entry) => entry.kind === "exec").length, 2);
});

test("per-agent timeout removes an abandoned semaphore waiter before it can launch", async (t) => {
  const fake = await makeFakeCodex(t, "chatgpt");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "geak-queue-timeout-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = await runRuntime(
    t,
    "agent_queue_timeout.js",
    {},
    {
      cwd,
      env: {
        GEAK_CODEX_BIN: fake.bin,
        GEAK_CODEX_MAX_CONCURRENCY: "1",
        GEAK_CODEX_KILL_GRACE_MS: "50",
        FAKE_CODEX_LOG: fake.log,
        FAKE_CODEX_AUTH: fake.authMode,
        FAKE_EXPECT_CWD: cwd,
      },
      runtimeArgs: ["--timeout-s", "5"],
    },
  );

  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.result.running, null);
  assert.equal(run.result.queued, null);
  assert.deepEqual(run.result.final, { answer: "from-fake-codex", count: 2 });
  const executions = (await readInvocationLog(fake.log))
    .filter((entry) => entry.kind === "exec");
  assert.equal(executions.length, 2, JSON.stringify(executions));
  assert.equal(executions.some((entry) => entry.prompt.includes("timeout-queued")), false);
});

for (const authMode of ["missing", "api"]) {
  test(`rejects ${authMode === "api" ? "API-key" : "missing"} auth before executing the workflow`, async (t) => {
    const fake = await makeFakeCodex(t, authMode);
    const markerPath = path.join(path.dirname(fake.bin), "workflow-ran");
    const run = await runRuntime(
      t,
      "should_not_run.js",
      { markerPath },
      {
        env: {
          GEAK_CODEX_BIN: fake.bin,
          FAKE_CODEX_LOG: fake.log,
          FAKE_CODEX_AUTH: fake.authMode,
          OPENAI_API_KEY: "must-be-sanitized",
        },
      },
    );

    assert.notEqual(run.code, 0, "runtime unexpectedly accepted non-ChatGPT auth");
    assert.equal(await pathExists(run.resultFile), false, "failed run left a result file");
    assert.equal(await pathExists(markerPath), false, "workflow ran before auth was accepted");
    const invocations = await readInvocationLog(fake.log);
    assert.equal(invocations.length, 2, JSON.stringify(invocations));
    assert.equal(invocations[0].kind, "help");
    assert.equal(invocations[0].apiKeyPresent, false);
    assert.equal(invocations[1].kind, "login");
    assert.equal(invocations[1].apiKeyPresent, false);
  });
}

test(
  "live ChatGPT subscription smoke (opt in with GEAK_CODEX_LIVE_TEST=1)",
  { skip: process.env.GEAK_CODEX_LIVE_TEST !== "1" },
  async (t) => {
    const run = await runRuntime(
      t,
      "loose_schema_agent.js",
      { subject: "live-smoke" },
      {
        env: { GEAK_CODEX_BIN: process.env.GEAK_CODEX_BIN || "codex" },
        unsetEnv: [
          "OPENAI_API_KEY",
          "FAKE_CODEX_LOG",
          "FAKE_CODEX_AUTH",
          "FAKE_EXPECT_CWD",
        ],
        runtimeArgs: ["--timeout-s", "180"],
      },
    );

    assert.equal(run.code, 0, run.stderr);
    assert.equal(typeof run.result?.answer, "string");
    assert.equal(typeof run.result?.metadata, "object");
  },
);
