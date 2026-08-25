#!/usr/bin/env node
/**
 * Minimal host for GEAK's JavaScript Workflow dialect, backed by `codex exec`.
 *
 * The existing workflow sources are function bodies, not standalone Node
 * programs: they use top-level `return` and receive their runtime primitives as
 * globals.  This module preserves that contract while replacing Claude Code's
 * private Workflow host with a small, testable Node implementation.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const RUNTIME_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const GEAK_CHECKOUT_ROOT = path.dirname(RUNTIME_DIRECTORY);
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
const workflowMath = Object.create(Math);
Object.defineProperty(workflowMath, "random", {
  value: undefined,
  enumerable: true,
  writable: false,
  configurable: false,
});
Object.freeze(workflowMath);

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_AGENT_TIMEOUT_SECONDS = 7_200;
const CHATGPT_AUTH_RE = /^\s*Logged in using ChatGPT(?:\b|$)/im;
const VALID_SANDBOXES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const API_ENV_NAMES = new Set([
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_API_URL",
  "OPENAI_API_TYPE",
  "OPENAI_API_VERSION",
  "OPENAI_ORGANIZATION",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT",
  "OPENAI_PROJECT_ID",
  "OPENAI_HOST",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "CODEX_OSS_BASE_URL",
  "CODEX_MODEL_PROVIDER",
  "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
  "CODEX_ACCESS_TOKEN",
  "CODEX_ID_TOKEN",
  "CODEX_REFRESH_TOKEN",
  "CHATGPT_ACCESS_TOKEN",
  "CHATGPT_REFRESH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEAK_API_KEY",
  "LLM_API_KEY",
  "AMD_LLM_API_KEY",
  "SAFE_API_KEY",
  "LLM_GATEWAY_KEY",
]);

const REQUIRED_CODEX_EXEC_FLAGS = [
  "--config",
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--output-schema",
  "--output-last-message",
  "--skip-git-repo-check",
];

function envFlag(value, fallback = false) {
  if (value == null || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function positiveInteger(value, fallback, name) {
  if (value == null || value === "") return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer (received ${value})`);
  }
  return parsed;
}

export function assertSupportedNodeVersion(version = process.versions.node) {
  const major = Number.parseInt(String(version).split(".", 1)[0], 10);
  if (!Number.isSafeInteger(major) || major < 18) {
    throw new Error(`GEAK Codex mode requires Node.js 18+ (found ${version || "unknown"})`);
  }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function defaultLogger(record) {
  const payload = {
    geak_codex_runtime: true,
    timestamp: new Date().toISOString(),
    ...record,
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function emit(logger, event, fields = {}) {
  try {
    logger({ event, ...fields });
  } catch {
    // A diagnostic sink must never be able to stop the workflow.
  }
}

export class RuntimeAbortError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "RuntimeAbortError";
    this.code = options.code ?? "ABORT_ERR";
    this.exitCode = options.exitCode;
  }
}

/** Abort the runtime if its launcher dies and this process is re-parented. */
export function startParentDeathMonitor(controller, options = {}) {
  const parentPid = options.parentPid ?? process.ppid;
  const getParentPid = options.getParentPid ?? (() => process.ppid);
  const pollMs = options.pollMs ?? 500;
  if (
    process.platform === "win32"
    || !Number.isSafeInteger(parentPid)
    || parentPid <= 1
  ) {
    return () => {};
  }
  const timer = nativeSetInterval(() => {
    if (controller.signal.aborted) return;
    const currentParentPid = getParentPid();
    if (currentParentPid === parentPid) return;
    controller.abort(new RuntimeAbortError(
      `GEAK Codex workflow launcher ${parentPid} exited (new parent ${currentParentPid})`,
      { code: "PARENT_EXIT", exitCode: 143 },
    ));
  }, pollMs);
  timer.unref?.();
  return () => nativeClearInterval(timer);
}

function abortError(signal, fallback = "operation aborted") {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new RuntimeAbortError(reason == null ? fallback : String(reason));
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function waitWithSignal(value, signal) {
  throwIfAborted(signal);
  if (!signal) return Promise.resolve(value);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(value).then(
      (result) => { cleanup(); resolve(result); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

function appendTail(current, chunk, maximum) {
  const next = current + String(chunk);
  return next.length <= maximum ? next : next.slice(next.length - maximum);
}

function delay(milliseconds) {
  return new Promise((resolve) => nativeSetTimeout(resolve, milliseconds));
}

function killRecord(record, signalName) {
  const { child, detached } = record;
  if (!child) return;
  try {
    // A detached leader may already have exited while descendants in its
    // process group are still alive. Always signal the saved PGID in that
    // case; checking the leader's exitCode first would orphan those children.
    if (detached && process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signalName);
    } else {
      if (child.exitCode != null || child.signalCode != null) return;
      child.kill(signalName);
    }
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        child.kill(signalName);
      } catch {
        // It exited between the state check and the signal.
      }
    }
  }
}

export class ProcessRegistry {
  constructor({ killGraceMs = DEFAULT_KILL_GRACE_MS } = {}) {
    this.killGraceMs = killGraceMs;
    this.records = new Set();
  }

  register(child, detached) {
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const record = {
      child,
      detached,
      closed,
      resolveClosed,
      closedResolved: false,
      terminating: false,
      killTimer: null,
    };
    this.records.add(record);
    child.once("close", () => this.unregister(record));
    return record;
  }

  unregister(record) {
    if (!this.records.has(record)) return;
    if (!record.closedResolved) {
      record.closedResolved = true;
      record.resolveClosed();
    }
    // Keep a terminating detached process group's PGID until escalation has
    // run. The leader closing does not prove that its descendants are gone.
    if (record.terminating && record.detached && record.killTimer) return;
    this.#forget(record);
  }

  #forget(record) {
    if (!this.records.delete(record)) return;
    if (record.killTimer) nativeClearTimeout(record.killTimer);
    record.killTimer = null;
  }

  terminate(record) {
    if (!this.records.has(record)) return;
    record.terminating = true;
    killRecord(record, "SIGTERM");
    if (!record.killTimer) {
      record.killTimer = nativeSetTimeout(() => {
        record.killTimer = null;
        if (this.records.has(record)) {
          killRecord(record, "SIGKILL");
          this.#forget(record);
        }
      }, this.killGraceMs);
      record.killTimer.unref?.();
    }
  }

  async terminateAll() {
    const records = [...this.records];
    if (!records.length) return;
    for (const record of records) this.terminate(record);
    // A detached leader closing early says nothing about descendants in its
    // process group. Preserve the configured TERM grace for the whole group.
    await delay(this.killGraceMs);
    for (const record of records) {
      if (this.records.has(record)) killRecord(record, "SIGKILL");
    }
    await Promise.race([
      Promise.allSettled(records.map((record) => record.closed)),
      delay(this.killGraceMs),
    ]);
    for (const record of records) this.#forget(record);
  }
}

export class Semaphore {
  constructor(maximum) {
    if (!Number.isSafeInteger(maximum) || maximum <= 0) {
      throw new Error(`semaphore maximum must be a positive integer (received ${maximum})`);
    }
    this.maximum = maximum;
    this.active = 0;
    this.queue = [];
  }

  acquire(signal) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(abortError(signal, "semaphore wait aborted"));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.maximum && this.queue.length) {
      const waiter = this.queue.shift();
      if (waiter.signal?.aborted) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
        waiter.reject(abortError(waiter.signal, "semaphore wait aborted"));
        continue;
      }
      if (waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
      this.active += 1;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.active -= 1;
        this.#drain();
      });
    }
  }

  async use(callback, signal) {
    const release = await this.acquire(signal);
    try {
      return await callback();
    } finally {
      release();
    }
  }
}

/** Remove credentials and provider overrides that could switch Codex to API billing. */
export function sanitizeCodexEnvironment(source = process.env) {
  const clean = { ...source };
  for (const key of Object.keys(clean)) {
    const upper = key.toUpperCase();
    if (
      API_ENV_NAMES.has(upper)
      || /^(OPENAI|AZURE_OPENAI).*_(API_KEY|BASE_URL|API_BASE|API_URL|ENDPOINT)$/.test(upper)
    ) {
      delete clean[key];
    }
  }
  return clean;
}

/** Translate the effort names used by GEAK/Claude to Codex reasoning levels. */
export function mapReasoningEffort(value) {
  if (value == null || String(value).trim() === "") return null;
  const normalized = String(value).trim().toLowerCase();
  const aliases = {
    minimal: "low",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
    ultracode: "max",
  };
  if (!aliases[normalized]) {
    throw new Error(`unsupported Codex reasoning effort: ${value}`);
  }
  return aliases[normalized];
}

/** Spawn without a shell, capture bounded output tails, and track the process group. */
export function runProcess(command, argv, options = {}) {
  const {
    cwd,
    env,
    input,
    signal,
    processRegistry = new ProcessRegistry(),
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    timeoutMs,
  } = options;
  throwIfAborted(signal);

  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    let child;
    try {
      child = spawn(command, argv, {
        cwd,
        env,
        detached,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const record = processRegistry.register(child, detached);
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let ownTimeout;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = appendTail(stdout, chunk, maxOutputBytes);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk, maxOutputBytes);
    });

    const onAbort = () => processRegistry.terminate(record);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs != null && timeoutMs > 0) {
      ownTimeout = nativeSetTimeout(() => {
        timedOut = true;
        processRegistry.terminate(record);
      }, timeoutMs);
      ownTimeout.unref?.();
    }

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      if (ownTimeout) nativeClearTimeout(ownTimeout);
    };

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      processRegistry.unregister(record);
      reject(error);
    });
    child.once("close", (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      if (timedOut) {
        reject(new RuntimeAbortError(
          `process timed out after ${timeoutMs} ms: ${command}`,
          { code: "ETIMEDOUT", exitCode: 124 },
        ));
        return;
      }
      resolve({ code, signal: closeSignal, stdout, stderr });
    });

    child.stdin.on("error", (error) => {
      if (error?.code !== "EPIPE" && !settled) {
        stderr = appendTail(stderr, `\nstdin error: ${errorMessage(error)}`, maxOutputBytes);
      }
    });
    child.stdin.end(input == null ? undefined : String(input));
  });
}

function parseAdditionalDirectories(value) {
  if (!value) return [];
  const text = String(value).trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error("GEAK_CODEX_ADD_DIRS JSON must be an array of paths");
    }
    return parsed.filter(Boolean);
  }
  return text.split(path.delimiter).map((entry) => entry.trim()).filter(Boolean);
}

function writableTargetDirectory(value) {
  if (!value) return null;
  const absolute = path.resolve(String(value));
  try {
    return statSync(absolute).isDirectory() ? absolute : path.dirname(absolute);
  } catch {
    // A not-yet-created kernel target is treated as a path within its existing
    // parent; nested GEAK targets normally live below the already-added eval dir.
    return path.dirname(absolute);
  }
}

function canonicalizeExistingPrefix(value) {
  const absolute = path.resolve(String(value));
  const missingSegments = [];
  let cursor = absolute;
  while (true) {
    try {
      return path.join(realpathSync(cursor), ...missingSegments.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return absolute;
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function scopedWritableDirectory(value, externalSandbox, label) {
  const absolute = canonicalizeExistingPrefix(value);
  if (externalSandbox) return absolute;
  const filesystemRoot = path.parse(absolute).root;
  const segments = path.relative(filesystemRoot, absolute)
    .split(path.sep)
    .filter(Boolean);
  const forbidden = new Set([
    filesystemRoot,
    canonicalizeExistingPrefix(os.homedir()),
    canonicalizeExistingPrefix(os.tmpdir()),
    canonicalizeExistingPrefix(GEAK_CHECKOUT_ROOT),
  ]);
  if (forbidden.has(absolute) || segments.length <= 1) {
    throw new Error(
      `${label} is too broad for workspace-write: ${absolute}. `
      + "Use a scoped artifact/target directory, or acknowledge a trusted outer worker with "
      + "GEAK_CODEX_EXTERNAL_SANDBOX=1.",
    );
  }
  return absolute;
}

function resolveConfiguredPath(value, baseDirectory = process.cwd()) {
  const text = String(value).trim();
  const expanded = text === "~"
    ? os.homedir()
    : text.startsWith(`~${path.sep}`)
      ? path.join(os.homedir(), text.slice(2))
      : text;
  return canonicalizeExistingPrefix(path.resolve(baseDirectory, expanded));
}

/** Canonicalize writable roots and materialize the latest workflow's KB defaults. */
export function normalizeWorkflowArtifactRoots(workflowArgs, baseDirectory = process.cwd()) {
  if (workflowArgs == null || typeof workflowArgs !== "object" || Array.isArray(workflowArgs)) {
    throw new Error("workflow args must be a JSON object");
  }
  const normalized = { ...workflowArgs };
  for (const name of ["exp_root", "eval_dir", "kb_artifacts_dir", "kb_store_dir"]) {
    const value = normalized[name];
    if (value == null || (typeof value === "string" && !value.trim())) {
      delete normalized[name];
      continue;
    }
    if (typeof value !== "string") {
      throw new Error(`args.${name} must be a path string`);
    }
    normalized[name] = resolveConfiguredPath(value, baseDirectory);
  }

  const workflowValue = normalized.workflow_dir;
  if (workflowValue != null && typeof workflowValue !== "string") {
    throw new Error("args.workflow_dir must be a path string");
  }
  const workflowDir = typeof workflowValue === "string" && workflowValue.trim()
    ? resolveConfiguredPath(workflowValue, baseDirectory)
    : null;
  if (!normalized.kb_artifacts_dir && workflowDir) {
    normalized.kb_artifacts_dir = path.join(path.dirname(workflowDir), "kb_artifacts");
  }
  if (!normalized.kb_store_dir && normalized.kb_artifacts_dir) {
    normalized.kb_store_dir = path.join(
      path.dirname(normalized.kb_artifacts_dir),
      "kb_store_local",
    );
  }
  return normalized;
}

export function validateWorkflowArtifactRoots(workflowArgs, env = process.env) {
  const externalSandbox = envFlag(env.GEAK_CODEX_EXTERNAL_SANDBOX, false);
  const expRoot = typeof workflowArgs.exp_root === "string" && workflowArgs.exp_root.trim()
    ? scopedWritableDirectory(workflowArgs.exp_root, externalSandbox, "args.exp_root")
    : null;
  const evalDir = typeof workflowArgs.eval_dir === "string" && workflowArgs.eval_dir.trim()
    ? scopedWritableDirectory(workflowArgs.eval_dir, externalSandbox, "args.eval_dir")
    : null;
  const kbArtifactsDir = typeof workflowArgs.kb_artifacts_dir === "string"
      && workflowArgs.kb_artifacts_dir.trim()
    ? scopedWritableDirectory(
      workflowArgs.kb_artifacts_dir,
      externalSandbox,
      "args.kb_artifacts_dir",
    )
    : null;
  const kbStoreDir = typeof workflowArgs.kb_store_dir === "string"
      && workflowArgs.kb_store_dir.trim()
    ? scopedWritableDirectory(workflowArgs.kb_store_dir, externalSandbox, "args.kb_store_dir")
    : null;
  if (expRoot && evalDir && !externalSandbox) {
    const relative = path.relative(expRoot, evalDir);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(
        `args.eval_dir must be contained by args.exp_root in Codex mode: ${evalDir} `
        + `(exp_root=${expRoot}). Set GEAK_CODEX_EXTERNAL_SANDBOX=1 only when an outer `
        + "worker sandbox enforces the intended filesystem boundary.",
      );
    }
  }
  return { expRoot, evalDir, kbArtifactsDir, kbStoreDir };
}

function normalizeSchema(schema) {
  if (schema == null) return { type: "object", additionalProperties: true };
  if (typeof schema === "string") return JSON.parse(schema);
  if (typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("agent opts.schema must be a JSON Schema object");
  }
  return schema;
}

const CODEX_JSON_ENVELOPE_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    geak_result_json: { type: "string" },
  },
  required: ["geak_result_json"],
  additionalProperties: false,
});

/**
 * Codex strict structured output requires every object to reject unknown keys
 * and to list every declared property in `required`. Be conservative here: a
 * false negative only takes the envelope path, while a false positive makes
 * the CLI reject an otherwise valid GEAK agent call before inference.
 */
export function isCodexStrictSchema(schema, { root = true } = {}) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  if (schema.$ref || schema.anyOf || schema.oneOf || schema.allOf || schema.not) return false;
  if (schema.type == null) return false;

  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (root && !(types.length === 1 && types[0] === "object")) return false;
  const describesObject = types.includes("object") || schema.properties != null;
  if (describesObject) {
    if (schema.additionalProperties !== false) return false;
    const properties = schema.properties ?? {};
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
    const propertyNames = Object.keys(properties);
    if (!Array.isArray(schema.required)) return false;
    const required = new Set(schema.required);
    if (required.size !== schema.required.length) return false;
    if (required.size !== propertyNames.length) return false;
    if (propertyNames.some((name) => !required.has(name))) return false;
    if (propertyNames.some((name) => !isCodexStrictSchema(properties[name], { root: false }))) {
      return false;
    }
  }

  const describesArray = types.includes("array") || schema.items != null;
  if (describesArray) {
    if (!schema.items || Array.isArray(schema.items)) return false;
    if (!isCodexStrictSchema(schema.items, { root: false })) return false;
  }
  return true;
}

function jsonTypeMatches(value, expected) {
  switch (expected) {
    case "null": return value === null;
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
    default: return true;
  }
}

/**
 * Validate the JSON-shape constraints GEAK's schemas use, without adding an
 * npm dependency to the worker bootstrap. Throws so the workflow's existing
 * safeAgent/agentT retry loops see the same failure they would get from native
 * StructuredOutput validation.
 */
export function validateJsonAgainstSchema(value, schema, location = "$") {
  if (schema === true || schema == null) return value;
  if (schema === false) throw new Error(`${location} is forbidden by the JSON Schema`);
  if (typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`${location} has an invalid JSON Schema`);
  }

  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(value, schema.const)) {
    throw new Error(`${location} must equal the schema const value`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => isDeepStrictEqual(entry, value))) {
    throw new Error(`${location} is not one of the schema enum values`);
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) validateJsonAgainstSchema(value, branch, location);
  }
  if (Array.isArray(schema.anyOf)) {
    const matches = schema.anyOf.filter((branch) => {
      try {
        validateJsonAgainstSchema(value, branch, location);
        return true;
      } catch {
        return false;
      }
    });
    if (!matches.length) throw new Error(`${location} does not match any anyOf branch`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => {
      try {
        validateJsonAgainstSchema(value, branch, location);
        return true;
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) throw new Error(`${location} must match exactly one oneOf branch`);
  }

  const expectedTypes = schema.type == null
    ? []
    : (Array.isArray(schema.type) ? schema.type : [schema.type]);
  if (expectedTypes.length && !expectedTypes.some((expected) => jsonTypeMatches(value, expected))) {
    throw new Error(`${location} must have type ${expectedTypes.join("|")}`);
  }

  const describesObject = expectedTypes.includes("object") || schema.properties != null;
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value);
  if (describesObject && expectedTypes.length === 0 && !isObject) {
    throw new Error(`${location} must have type object`);
  }
  if (describesObject && isObject) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) throw new Error(`${location}.${name} is required`);
    }
    for (const [name, childValue] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) {
        validateJsonAgainstSchema(childValue, properties[name], `${location}.${name}`);
      } else if (schema.additionalProperties === false) {
        throw new Error(`${location}.${name} is not allowed`);
      } else if (
        schema.additionalProperties
        && typeof schema.additionalProperties === "object"
      ) {
        validateJsonAgainstSchema(childValue, schema.additionalProperties, `${location}.${name}`);
      }
    }
  }

  const describesArray = expectedTypes.includes("array") || schema.items != null;
  if (describesArray && expectedTypes.length === 0 && !Array.isArray(value)) {
    throw new Error(`${location} must have type array`);
  }
  if (describesArray && Array.isArray(value) && schema.items != null) {
    for (let index = 0; index < value.length; index += 1) {
      validateJsonAgainstSchema(value[index], schema.items, `${location}[${index}]`);
    }
  }
  return value;
}

function envelopePrompt(prompt, originalSchema) {
  return `${prompt}\n\n`
    + "## GEAK CODEX OUTPUT ENVELOPE (runtime-required)\n"
    + "Your final response must be one JSON object with exactly one field named "
    + "`geak_result_json`. Its value must be a STRING containing the JSON-serialized "
    + "result that the task requested. The decoded string must match the ORIGINAL GEAK "
    + "SCHEMA below. Do not place task result fields directly in the outer object. Do not "
    + "use Markdown fences or add commentary.\n\n"
    + `ORIGINAL GEAK SCHEMA:\n${JSON.stringify(originalSchema, null, 2)}\n`;
}

function parseJsonResult(text, label) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error(`Codex agent ${label} produced an empty final message`);
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `Codex agent ${label} did not return valid JSON: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * Create the GEAK `agent()` primitive.
 *
 * The returned function also exposes `preflight()`, which verifies that the
 * selected CLI is logged in through ChatGPT before any workflow source runs.
 */
export function createCodexAgent(options = {}) {
  const env = options.env ?? process.env;
  const logger = options.logger ?? defaultLogger;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const signal = options.signal;
  const processRegistry = options.processRegistry ?? new ProcessRegistry();
  const maximum = positiveInteger(
    options.maxConcurrency ?? env.GEAK_CODEX_MAX_CONCURRENCY,
    DEFAULT_MAX_CONCURRENCY,
    "GEAK_CODEX_MAX_CONCURRENCY",
  );
  const semaphore = options.semaphore ?? new Semaphore(maximum);
  const codexBin = options.codexBin ?? env.GEAK_CODEX_BIN ?? "codex";
  const childEnv = sanitizeCodexEnvironment(env);
  // Programmatic-only seam for tests embedding this module. The CLI never
  // maps inherited environment state to this option, so a worker cannot
  // accidentally bypass the ChatGPT-subscription preflight.
  const skipAuthCheck = options.skipAuthCheck === true;
  const maxOutputBytes = positiveInteger(
    env.GEAK_CODEX_MAX_OUTPUT_BYTES,
    DEFAULT_MAX_OUTPUT_BYTES,
    "GEAK_CODEX_MAX_OUTPUT_BYTES",
  );
  let authPromise;

  const preflight = () => {
    if (authPromise) return authPromise;
    authPromise = (async () => {
      throwIfAborted(signal);
      if (skipAuthCheck) {
        emit(logger, "auth_skipped", { reason: "programmatic test override" });
        return;
      }
      const help = await runProcess(codexBin, ["exec", "--help"], {
        cwd,
        env: childEnv,
        signal,
        processRegistry,
        maxOutputBytes,
      });
      const helpOutput = `${help.stdout}\n${help.stderr}`;
      const missingFlags = REQUIRED_CODEX_EXEC_FLAGS.filter(
        (flag) => !helpOutput.includes(flag),
      );
      if (help.code !== 0 || missingFlags.length) {
        throw new Error(
          "Codex CLI is too old or incompatible; required exec flags are missing: "
          + `${missingFlags.join(", ") || "(help command failed)"}. `
          + "Update Codex before running GEAK.",
        );
      }
      const status = await runProcess(codexBin, ["login", "status"], {
        cwd,
        env: childEnv,
        signal,
        processRegistry,
        maxOutputBytes,
      });
      const output = `${status.stdout}\n${status.stderr}`.trim();
      if (status.code !== 0) {
        throw new Error(
          `Codex is not logged in. Run \`${codexBin} login\` with ChatGPT in the GEAK worker `
          + `environment before selecting the Codex backend. ${output}`.trim(),
        );
      }
      if (!CHATGPT_AUTH_RE.test(output)) {
        throw new Error(
          "GEAK Codex mode requires ChatGPT subscription authentication; "
          + `\`${codexBin} login status\` reported: ${output || "unknown authentication"}`,
        );
      }
      emit(logger, "auth_ok", { method: "chatgpt" });
    })();
    return authPromise;
  };

  const codexAgent = async (prompt, agentOptions = {}) => {
    if (typeof prompt !== "string") {
      throw new Error("GEAK agent prompt must be a string");
    }
    const label = String(agentOptions.label ?? "agent");
    const phaseName = String(agentOptions.phase ?? "");
    const timeoutMs = agentOptions.timeout_ms == null
      ? positiveInteger(
        env.GEAK_CODEX_AGENT_TIMEOUT_S,
        DEFAULT_AGENT_TIMEOUT_SECONDS,
        "GEAK_CODEX_AGENT_TIMEOUT_S",
      ) * 1000
      : Number(agentOptions.timeout_ms);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`agent timeout_ms must be positive (received ${agentOptions.timeout_ms})`);
    }

    // GEAK starts its hung-agent guard before calling agent(). Start our hard
    // deadline at the same boundary, including semaphore queue time, so an
    // abandoned waiter can never launch stale work later.
    const callController = new AbortController();
    const abortFromParent = () => callController.abort(abortError(signal));
    if (signal?.aborted) abortFromParent();
    else signal?.addEventListener("abort", abortFromParent, { once: true });
    const callTimer = nativeSetTimeout(() => {
      callController.abort(new RuntimeAbortError(
        `Codex agent ${label} timed out after ${timeoutMs} ms`,
        { code: "ETIMEDOUT", exitCode: 124 },
      ));
    }, timeoutMs);
    callTimer.unref?.();

    try {
      // The compatibility host normally completes one shared preflight before
      // evaluating workflow source. For direct module embeddings, stop this
      // call at its own deadline without canceling the shared auth probe that
      // another caller may still need.
      await waitWithSignal(preflight(), callController.signal);
      throwIfAborted(callController.signal);
      return await semaphore.use(async () => {
        throwIfAborted(callController.signal);
        const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "geak-codex-agent-"));
        const schemaPath = path.join(temporaryDirectory, "schema.json");
        const outputPath = path.join(temporaryDirectory, "last-message.json");
        try {
          const originalSchema = normalizeSchema(agentOptions.schema);
          const directSchema = isCodexStrictSchema(originalSchema);
          const outputSchema = directSchema ? originalSchema : CODEX_JSON_ENVELOPE_SCHEMA;
          const effectivePrompt = directSchema ? prompt : envelopePrompt(prompt, originalSchema);
          await writeFile(schemaPath, `${JSON.stringify(outputSchema)}\n`, { mode: 0o600 });

          const argv = [
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--ignore-rules",
            // Preserve the worker's operational environment, but activate
            // Codex's automatic KEY/SECRET/TOKEN filtering for commands.
            "--config", "shell_environment_policy.ignore_default_excludes=false",
            // GEAK eval/work directories are commonly fresh temp paths rather
            // than Git checkouts; trust is supplied by the outer worker sandbox.
            "--skip-git-repo-check",
            "--output-schema", schemaPath,
            "--output-last-message", outputPath,
          ];
          const model = agentOptions.model ?? env.GEAK_CODEX_MODEL;
          if (model) argv.push("--model", String(model));
          const effort = mapReasoningEffort(
            agentOptions.effort ?? env.GEAK_CODEX_EFFORT ?? "high",
          );
          if (effort) argv.push("--config", `model_reasoning_effort=${JSON.stringify(effort)}`);

          const bypassSandbox = envFlag(env.GEAK_CODEX_BYPASS_SANDBOX, false);
          const sandbox = String(env.GEAK_CODEX_SANDBOX ?? "workspace-write").trim();
          const externalSandbox = envFlag(env.GEAK_CODEX_EXTERNAL_SANDBOX, false);
          const networkAccess = envFlag(env.GEAK_CODEX_NETWORK_ACCESS, false);
          if (
            (bypassSandbox || sandbox === "danger-full-access" || networkAccess)
            && !externalSandbox
          ) {
            throw new Error(
              "Network-enabled or unrestricted Codex execution requires "
              + "GEAK_CODEX_EXTERNAL_SANDBOX=1; "
              + "set it only inside a trusted external container/worker sandbox",
            );
          }
          if (bypassSandbox) {
            argv.push("--dangerously-bypass-approvals-and-sandbox");
          } else {
            if (!VALID_SANDBOXES.has(sandbox)) {
              throw new Error(
                `GEAK_CODEX_SANDBOX must be one of ${[...VALID_SANDBOXES].join(", ")}`,
              );
            }
            argv.push("--sandbox", sandbox);
            if (networkAccess && sandbox === "read-only") {
                throw new Error(
                  "GEAK_CODEX_NETWORK_ACCESS=1 requires GEAK_CODEX_SANDBOX=workspace-write",
                );
            }
            if (networkAccess && sandbox === "workspace-write") {
              argv.push("--config", "sandbox_workspace_write.network_access=true");
            }
          }
          if (!externalSandbox && sandbox !== "read-only") {
            scopedWritableDirectory(cwd, false, "Codex working directory");
          }
          const additionalDirectories = [
            ...parseAdditionalDirectories(env.GEAK_CODEX_ADD_DIRS),
            ...(options.additionalDirectories ?? []),
          ];
          for (const directory of [...new Set(additionalDirectories.filter(Boolean))]) {
            argv.push(
              "--add-dir",
              scopedWritableDirectory(directory, externalSandbox, "Codex writable directory"),
            );
          }
          argv.push("-C", cwd);

          emit(logger, "agent_start", {
            label,
            phase: phaseName,
            effort,
            model: model ?? null,
            schema_mode: directSchema ? "direct" : "envelope",
            timeout_s: Math.ceil(timeoutMs / 1000),
            sandbox: bypassSandbox ? "externally-sandboxed-full-access" : sandbox,
            network_access: bypassSandbox || sandbox === "danger-full-access" || networkAccess,
            shell_secret_filter: true,
          });
          const result = await runProcess(codexBin, argv, {
            cwd,
            env: childEnv,
            input: effectivePrompt,
            signal: callController.signal,
            processRegistry,
            maxOutputBytes,
            timeoutMs,
          });
          if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim().slice(-8_000);
            throw new Error(
              `Codex agent ${label} exited with code ${result.code}${detail ? `: ${detail}` : ""}`,
            );
          }
          let output;
          try {
            output = await readFile(outputPath, "utf8");
          } catch (error) {
            throw new Error(
              `Codex agent ${label} did not write --output-last-message: ${errorMessage(error)}`,
              { cause: error },
            );
          }
          const outerResult = parseJsonResult(output, label);
          let parsed = outerResult;
          if (!directSchema) {
            if (
              outerResult == null
              || typeof outerResult !== "object"
              || Array.isArray(outerResult)
              || typeof outerResult.geak_result_json !== "string"
            ) {
              throw new Error(
                `Codex agent ${label} did not return the required geak_result_json envelope`,
              );
            }
            parsed = parseJsonResult(outerResult.geak_result_json, `${label} envelope`);
          }
          try {
            validateJsonAgainstSchema(parsed, originalSchema);
          } catch (error) {
            throw new Error(
              `Codex agent ${label} result failed the original GEAK schema: ${errorMessage(error)}`,
              { cause: error },
            );
          }
          emit(logger, "agent_complete", { label, phase: phaseName });
          return parsed;
        } finally {
          await rm(temporaryDirectory, { recursive: true, force: true });
        }
      }, callController.signal);
    } finally {
      nativeClearTimeout(callTimer);
      signal?.removeEventListener("abort", abortFromParent);
    }
  };

  codexAgent.preflight = preflight;
  codexAgent.processRegistry = processRegistry;
  return codexAgent;
}

/** Load a GEAK workflow as a function body. */
export async function loadWorkflowBody(scriptPath) {
  const source = await readFile(scriptPath, "utf8");
  const body = source
    .replace(/^#![^\n]*(?:\n|$)/, "")
    .replace(/^([\t ]*)export\s+const\s+meta\b/m, "$1const meta");
  if (/\bimport\s*\(/.test(body)) {
    throw new Error(`dynamic import is unavailable in GEAK Workflow source: ${scriptPath}`);
  }
  return body;
}

/**
 * Construct a reusable Workflow host. `execute()` performs the auth preflight;
 * recursive `workflow()` calls share the same agent semaphore and child registry.
 */
export function createWorkflowRuntime(options = {}) {
  const logger = options.logger ?? defaultLogger;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const processRegistry = options.processRegistry ?? new ProcessRegistry({
    killGraceMs: positiveInteger(
      env.GEAK_CODEX_KILL_GRACE_MS,
      DEFAULT_KILL_GRACE_MS,
      "GEAK_CODEX_KILL_GRACE_MS",
    ),
  });
  const maximum = positiveInteger(
    options.maxConcurrency ?? env.GEAK_CODEX_MAX_CONCURRENCY,
    DEFAULT_MAX_CONCURRENCY,
    "GEAK_CODEX_MAX_CONCURRENCY",
  );
  const semaphore = options.semaphore ?? new Semaphore(maximum);
  const maxDepth = positiveInteger(
    options.maxDepth ?? env.GEAK_CODEX_MAX_WORKFLOW_DEPTH,
    32,
    "GEAK_CODEX_MAX_WORKFLOW_DEPTH",
  );
  const controller = new AbortController();
  const timers = new Set();
  let agentCalls = 0;
  let disposed = false;

  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort(abortError(externalSignal));
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const agentImpl = options.agent ?? createCodexAgent({
    cwd,
    env,
    logger,
    signal: controller.signal,
    processRegistry,
    semaphore,
    maxConcurrency: maximum,
    codexBin: options.codexBin,
    additionalDirectories: options.additionalDirectories ?? [
      options.args?.exp_root,
      options.args?.eval_dir,
      options.args?.kb_artifacts_dir,
      options.args?.kb_store_dir,
      writableTargetDirectory(options.args?.kernel_path),
      options.args?.workflow_dir
        ? path.join(path.resolve(options.args.workflow_dir), "knowledge", "learned")
        : null,
      options.args?.kernel_workflow_dir
        ? path.join(path.resolve(options.args.kernel_workflow_dir), "knowledge", "learned")
        : options.args?.workflow_dir
          ? path.join(
            path.dirname(path.resolve(options.args.workflow_dir)),
            "kernel_workflow",
            "knowledge",
            "learned",
          )
          : null,
    ],
  });
  const injectedAgent = options.agent
    ? (prompt, agentOptions) => semaphore.use(
      () => options.agent(prompt, agentOptions),
      controller.signal,
    )
    : agentImpl;

  const runtimeSetTimeout = (callback, milliseconds, ...callbackArgs) => {
    if (disposed || controller.signal.aborted) return null;
    const timer = nativeSetTimeout(() => {
      timers.delete(timer);
      if (!controller.signal.aborted) callback(...callbackArgs);
    }, milliseconds);
    timers.add(timer);
    return timer;
  };
  const runtimeClearTimeout = (timer) => {
    timers.delete(timer);
    nativeClearTimeout(timer);
  };

  const budgetTotal = options.budgetTotal == null ? null : Number(options.budgetTotal);
  const budget = {
    total: budgetTotal,
    spent: () => agentCalls,
    remaining: () => budgetTotal == null ? Infinity : Math.max(0, budgetTotal - agentCalls),
  };

  const executeOne = async (requestedPath, workflowArgs, depth) => {
    throwIfAborted(controller.signal);
    if (depth > maxDepth) {
      throw new Error(`workflow nesting exceeded GEAK_CODEX_MAX_WORKFLOW_DEPTH=${maxDepth}`);
    }
    const scriptPath = path.resolve(requestedPath);
    const body = await loadWorkflowBody(scriptPath);
    throwIfAborted(controller.signal);

    const phase = (name) => emit(logger, "phase", {
      phase: String(name),
      script: scriptPath,
      depth,
    });
    const log = (message) => emit(logger, "log", {
      message: typeof message === "string" ? message : JSON.stringify(message),
      script: scriptPath,
      depth,
    });
    const agent = async (prompt, agentOptions = {}) => {
      throwIfAborted(controller.signal);
      agentCalls += 1;
      return injectedAgent(prompt, agentOptions);
    };
    agent.withTimeout = async (prompt, agentOptions = {}, timeoutMs) => {
      throwIfAborted(controller.signal);
      agentCalls += 1;
      try {
        return await injectedAgent(prompt, { ...agentOptions, timeout_ms: timeoutMs });
      } catch (error) {
        if (error?.code === "ETIMEDOUT") {
          emit(logger, "agent_timeout", {
            label: String(agentOptions.label ?? "agent"),
            timeout_ms: timeoutMs,
          });
          return null;
        }
        throw error;
      }
    };
    const workflow = async (reference, childArgs = {}) => {
      throwIfAborted(controller.signal);
      const childPath = typeof reference === "string" ? reference : reference?.scriptPath;
      if (!childPath || typeof childPath !== "string") {
        throw new Error("workflow() requires { scriptPath: string }");
      }
      const resolved = path.isAbsolute(childPath)
        ? path.resolve(childPath)
        : path.resolve(path.dirname(scriptPath), childPath);
      emit(logger, "workflow_start", {
        script: resolved,
        parent_script: scriptPath,
        depth: depth + 1,
      });
      const result = await executeOne(resolved, childArgs ?? {}, depth + 1);
      emit(logger, "workflow_complete", { script: resolved, depth: depth + 1 });
      return result;
    };
    const parallel = async (thunks) => {
      if (!Array.isArray(thunks)) throw new Error("parallel() requires an array of thunks");
      return Promise.all(thunks.map(async (thunk, index) => {
        try {
          if (typeof thunk !== "function") throw new Error(`parallel item ${index} is not a function`);
          return await thunk();
        } catch (error) {
          emit(logger, "parallel_error", {
            index,
            script: scriptPath,
            message: errorMessage(error),
          });
          return null;
        }
      }));
    };
    const pipeline = async (items, ...stages) => {
      if (!Array.isArray(items)) throw new Error("pipeline() requires an array of items");
      if (stages.some((stage) => typeof stage !== "function")) {
        throw new Error("pipeline() stages must be functions");
      }
      return Promise.all(items.map(async (original, index) => {
        let value = original;
        for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
          throwIfAborted(controller.signal);
          value = await stages[stageIndex](value, original, index);
        }
        return value;
      }));
    };

    const globals = {
      args: workflowArgs ?? {},
      agent,
      workflow,
      parallel,
      pipeline,
      phase,
      log,
      budget,
      setTimeout: runtimeSetTimeout,
      clearTimeout: runtimeClearTimeout,
      // Match Workflow's deterministic surface and catch accidental direct
      // dependencies on ambient Node globals. AsyncFunction is not a security
      // isolate; GEAK checkout source remains part of the trusted codebase.
      Date: undefined,
      Math: workflowMath,
      process: undefined,
      global: undefined,
      globalThis: undefined,
      fetch: undefined,
      require: undefined,
      Function: undefined,
    };
    const safeSourcePath = scriptPath.replace(/[\r\n]/g, "_");
    let executable;
    try {
      executable = new AsyncFunction(
        ...Object.keys(globals),
        `"use strict";\n${body}\n//# sourceURL=${safeSourcePath}`,
      );
    } catch (error) {
      throw new Error(`failed to compile workflow ${scriptPath}: ${errorMessage(error)}`, { cause: error });
    }
    return executable(...Object.values(globals));
  };

  const preflight = async () => {
    throwIfAborted(controller.signal);
    if (typeof agentImpl.preflight === "function") await agentImpl.preflight();
  };
  const execute = async (scriptPath, workflowArgs = {}) => {
    if (disposed) throw new Error("workflow runtime has been disposed");
    await preflight();
    return executeOne(path.resolve(scriptPath), workflowArgs, 0);
  };
  const abort = (reason = new RuntimeAbortError("workflow runtime aborted")) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    externalSignal?.removeEventListener("abort", onExternalAbort);
    abort(new RuntimeAbortError("workflow runtime disposed"));
    for (const timer of timers) nativeClearTimeout(timer);
    timers.clear();
    await processRegistry.terminateAll();
    // Abandoned Promise.race branches may unwind while child groups terminate.
    // The aborted guard above makes new timers inert; this second clear covers
    // anything registered immediately before the abort became observable.
    for (const timer of timers) nativeClearTimeout(timer);
    timers.clear();
  };

  return {
    execute,
    preflight,
    abort,
    dispose,
    signal: controller.signal,
    processRegistry,
    semaphore,
    budget,
  };
}

function abortPromise(signal) {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(abortError(signal)), { once: true });
  });
}

/** Execute one top-level workflow and dispose all timers/processes afterwards. */
export async function executeWorkflowScript(options) {
  if (!options || !options.scriptPath) throw new Error("scriptPath is required");
  const timeoutMs = options.timeoutMs == null
    ? null
    : Number(options.timeoutMs);
  if (timeoutMs != null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`timeoutMs must be positive (received ${options.timeoutMs})`);
  }
  const workflowArgs = normalizeWorkflowArtifactRoots(options.args ?? {});
  const writableRoots = validateWorkflowArtifactRoots(
    workflowArgs,
    options.env ?? process.env,
  );
  // Codex validates --add-dir arguments before the first role turn. Create the
  // run and latest-main knowledge roots up front so a fresh checkout works.
  for (const candidate of Object.values(writableRoots)) {
    if (candidate) await mkdir(candidate, { recursive: true });
  }
  const runtime = createWorkflowRuntime({ ...options, args: workflowArgs });
  let timeout;
  if (timeoutMs != null) {
    timeout = nativeSetTimeout(() => runtime.abort(new RuntimeAbortError(
      `GEAK Codex workflow timed out after ${Math.ceil(timeoutMs / 1000)} seconds`,
      { code: "ETIMEDOUT", exitCode: 124 },
    )), timeoutMs);
    timeout.unref?.();
  }
  try {
    return await Promise.race([
      runtime.execute(options.scriptPath, workflowArgs),
      abortPromise(runtime.signal),
    ]);
  } finally {
    if (timeout) nativeClearTimeout(timeout);
    await runtime.dispose();
  }
}

/** Atomically publish JSON in the destination directory. */
export async function atomicWriteJson(destination, value) {
  const absolute = path.resolve(destination);
  const directory = path.dirname(absolute);
  await mkdir(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(absolute)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let serialized;
  try {
    serialized = JSON.stringify(value === undefined ? null : value, null, 2);
  } catch (error) {
    throw new Error(`workflow result is not JSON serializable: ${errorMessage(error)}`, { cause: error });
  }
  if (serialized === undefined) serialized = "null";
  try {
    await writeFile(temporary, `${serialized}\n`, { mode: 0o600 });
    await rename(temporary, absolute);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function usage() {
  return "Usage: node interface/codex_workflow_runtime.mjs "
    + "--script PATH --args-file PATH --result-file PATH "
    + "[--cwd PATH] [--timeout-s N]";
}

export function parseCliArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    const keys = {
      "--script": "scriptPath",
      "--args-file": "argsFile",
      "--result-file": "resultFile",
      "--cwd": "cwd",
      "--timeout-s": "timeoutSeconds",
    };
    const key = keys[token];
    if (!key) throw new Error(`unknown argument: ${token}\n${usage()}`);
    if (index + 1 >= argv.length) throw new Error(`missing value for ${token}\n${usage()}`);
    parsed[key] = argv[index + 1];
    index += 1;
  }
  if (parsed.help) return parsed;
  for (const [key, flag] of [
    ["scriptPath", "--script"],
    ["argsFile", "--args-file"],
    ["resultFile", "--result-file"],
  ]) {
    if (!parsed[key]) throw new Error(`${flag} is required\n${usage()}`);
  }
  if (parsed.timeoutSeconds != null) {
    const seconds = Number(parsed.timeoutSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`--timeout-s must be a positive number (received ${parsed.timeoutSeconds})`);
    }
    parsed.timeoutMs = Math.ceil(seconds * 1000);
  }
  parsed.scriptPath = path.resolve(parsed.scriptPath);
  parsed.argsFile = path.resolve(parsed.argsFile);
  parsed.resultFile = path.resolve(parsed.resultFile);
  parsed.cwd = path.resolve(parsed.cwd ?? path.dirname(parsed.scriptPath));
  return parsed;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let parsed;
  try {
    assertSupportedNodeVersion();
    parsed = parseCliArgs(argv);
  } catch (error) {
    emit(defaultLogger, "error", { message: errorMessage(error) });
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  const signalController = new AbortController();
  const configuredLauncherPid = Number.parseInt(
    String(env.GEAK_CODEX_LAUNCHER_PID ?? ""),
    10,
  );
  const expectedParentPid = Number.isSafeInteger(configuredLauncherPid) && configuredLauncherPid > 1
    ? configuredLauncherPid
    : process.ppid;
  const stopParentMonitor = startParentDeathMonitor(signalController, {
    parentPid: expectedParentPid,
  });
  let receivedSignal = null;
  let signalCount = 0;
  const signalExitCodes = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 };
  const handlers = new Map();
  for (const [signalName, exitCode] of Object.entries(signalExitCodes)) {
    const handler = () => {
      signalCount += 1;
      receivedSignal = signalName;
      const error = new RuntimeAbortError(
        `GEAK Codex workflow received ${signalName}`,
        { code: signalName, exitCode },
      );
      if (!signalController.signal.aborted) signalController.abort(error);
      else emit(defaultLogger, "signal_repeat", { signal: signalName, count: signalCount });
    };
    handlers.set(signalName, handler);
    process.on(signalName, handler);
  }

  try {
    // Remove a stale result before starting so every nonzero exit has no result.
    await rm(parsed.resultFile, { force: true });
    let workflowArgs;
    try {
      workflowArgs = JSON.parse(await readFile(parsed.argsFile, "utf8"));
    } catch (error) {
      throw new Error(`failed to read --args-file ${parsed.argsFile}: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    if (workflowArgs == null || typeof workflowArgs !== "object" || Array.isArray(workflowArgs)) {
      throw new Error("--args-file must contain a JSON object");
    }
    const result = await executeWorkflowScript({
      scriptPath: parsed.scriptPath,
      args: workflowArgs,
      cwd: parsed.cwd,
      timeoutMs: parsed.timeoutMs,
      signal: signalController.signal,
      env,
      logger: defaultLogger,
    });
    await atomicWriteJson(parsed.resultFile, result);
    return 0;
  } catch (error) {
    emit(defaultLogger, "error", {
      message: errorMessage(error),
      code: error?.code ?? null,
      signal: receivedSignal,
    });
    return Number.isInteger(error?.exitCode) ? error.exitCode : 1;
  } finally {
    stopParentMonitor();
    for (const [signalName, handler] of handlers) process.removeListener(signalName, handler);
  }
}

const invokedAsScript = process.argv[1]
  && pathToFileURL(fileURLToPath(pathToFileURL(process.argv[1]))).href === import.meta.url;
if (invokedAsScript) {
  main().then(
    (exitCode) => { process.exitCode = exitCode; },
    (error) => {
      emit(defaultLogger, "error", { message: errorMessage(error) });
      process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
    },
  );
}
