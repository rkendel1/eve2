import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPBOUNDRY_CLI, CHECKOUT } from "../support.mjs";

export const FELTDB_REPO = process.env.FELTDB_REPO;
export const needsManagedFeltDB =
  FELTDB_REPO && existsSync(join(FELTDB_REPO, "target/debug/feltdb-server"))
    ? false
    : "set FELTDB_REPO to a rkendel1/flow_db checkout with feltdb-server built (cargo build -p feltdb-server)";

const FELTDB_CLI = () =>
  join(CHECKOUT ?? "", "packages/appboundry-host/node_modules/@feltdb/core/bin/feltdb.js");

const readEnv = (file) =>
  Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

export function run(command, args, { cwd, env = {}, timeoutMs = 180_000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

export async function managedFeltDB(work, artifact) {
  const fixture = spawn(
    process.execPath,
    [join(CHECKOUT, "packages/appboundry-host/test/feltdb-authority.mjs"), FELTDB_REPO, work],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const urls = await new Promise((resolve, reject) => {
    let line = "";
    fixture.stdout.on("data", (chunk) => {
      line += chunk;
      if (line.includes("\n")) resolve(JSON.parse(line.slice(0, line.indexOf("\n"))));
    });
    fixture.once("exit", (code) => reject(new Error(`the FeltDB authority exited (${code})`)));
  });
  const project = join(work, "feltdb-project");
  mkdirSync(project, { recursive: true });
  const contract = await run(
    process.execPath,
    [APPBOUNDRY_CLI, "artifact", "contract", artifact, "--out", join(project, "contract.json")],
    { cwd: work },
  );
  if (contract.code !== 0) throw new Error(contract.output);
  const provisioned = await run(
    process.execPath,
    [
      FELTDB_CLI(),
      "init-managed",
      "--contract",
      "contract.json",
      "--runtime-scopes",
      "minimal",
      "--yes",
    ],
    {
      cwd: project,
      env: {
        HOME: work,
        FELTDB_MANAGED_ACCOUNT_URL: urls.website,
        FELTDB_MANAGED_URL: urls.authority,
        FELTDB_MANAGED_EMAIL: "ops@org-eve.test",
        FELTDB_MANAGED_PASSWORD: "a-long-test-password-1",
      },
    },
  );
  if (provisioned.code !== 0) throw new Error(provisioned.output);
  const env = readEnv(join(project, ".env.local"));
  return {
    env: {
      FELTDB_URL: urls.authority,
      FELTDB_APPLICATION_ID: env.FELTDB_APPLICATION_ID,
      FELTDB_ENVIRONMENT: env.FELTDB_ENVIRONMENT,
      FELTDB_TOKEN: env.FELTDB_TOKEN,
    },
    secrets: [env.FELTDB_TOKEN, env.FELTDB_MANAGED_CONTROL_API_KEY].filter(Boolean),
    close: () =>
      new Promise((resolve) => {
        if (fixture.exitCode !== null) return resolve();
        fixture.once("exit", resolve);
        fixture.stdin.end();
      }),
  };
}

export function deployment({
  work,
  artifact,
  managed,
  model,
  capabilities,
  authority,
  agentIdleMs = 2_000,
}) {
  const state = join(work, "installation");
  const files = join(work, "deployment");
  mkdirSync(files, { recursive: true });
  const modelKey = `sk-test-${randomBytes(18).toString("hex")}`;
  const { credential: _modelCredential, ...modelFile } = model;
  writeFileSync(
    join(files, "model.json"),
    JSON.stringify({ ...modelFile, credentialEnv: "ORG_EVE_MODEL_KEY" }),
  );
  writeFileSync(
    join(files, "capabilities.json"),
    JSON.stringify({
      bindings: capabilities.map(({ credential: _credential, ...binding }, i) => ({
        ...binding,
        credentialEnv: `ORG_EVE_CAPABILITY_${i}`,
      })),
    }),
  );
  const { checkCredential, agentCredential, ...authorityFile } = authority;
  writeFileSync(
    join(files, "authority.json"),
    JSON.stringify({
      ...authorityFile,
      checkCredentialEnv: "ORG_EVE_AUTHORITY_CHECK",
      agentCredentialEnv: "ORG_EVE_AUTHORITY_AGENT",
    }),
  );
  const env = {
    HOME: work,
    APPBOUNDRY_HOME: join(work, "home"),
    ...managed.env,
    ORG_EVE_AUTHORITY_CHECK: checkCredential,
    ORG_EVE_AUTHORITY_AGENT: agentCredential,
    ORG_EVE_MODEL_KEY: modelKey,
    ...Object.fromEntries(
      capabilities.map((binding, i) => [`ORG_EVE_CAPABILITY_${i}`, binding.credential]),
    ),
  };
  const secrets = [
    ...managed.secrets,
    checkCredential,
    agentCredential,
    modelKey,
    ...capabilities.map((b) => b.credential),
  ];
  const outputs = [];
  let runtime = null;

  async function start({ supervisorDelayMs = 1_000, maxAttempts = 90 } = {}) {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        const started = await startOnce();
        started.attempts = attempt;
        started.readyMs = Date.now() - startedAt;
        return started;
      } catch (error) {
        if (!/STATE_LOCKED/.test(error.message) || attempt >= maxAttempts) throw error;
        await new Promise((r) => setTimeout(r, supervisorDelayMs));
      }
    }
  }

  async function startOnce() {
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      [
        APPBOUNDRY_CLI,
        "run",
        artifact,
        "--state",
        state,
        "--feltdb",
        "managed",
        "--environment",
        "production",
        "--port",
        "0",
        "--model",
        join(files, "model.json"),
        "--capabilities",
        join(files, "capabilities.json"),
        "--authority",
        join(files, "authority.json"),
        "--agent-idle-ms",
        String(agentIdleMs),
        ...(process.env.EVE_GUEST_SNAPSHOT === "1" ? ["--guest-snapshot"] : []),
      ],
      {
        cwd: work,
        env: { PATH: process.env.PATH ?? "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise((resolve) =>
      child.once("exit", (code, signal) => {
        outputs.push(output);
        resolve({ code, signal });
      }),
    );
    for (let i = 0; i < 1_200 && !/App\s+http/.test(output) && child.exitCode === null; i++)
      await new Promise((r) => setTimeout(r, 50));
    const url = /App\s+(http:\/\/\S+)/.exec(output)?.[1];
    if (!url) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`appboundry run did not start:\n${output}`);
    }
    runtime = {
      child,
      url,
      exited,
      startedAt,
      readyMs: Date.now() - startedAt,
      output: () => output,
    };
    return runtime;
  }

  async function admin(...args) {
    const result = await run(
      process.execPath,
      [APPBOUNDRY_CLI, "admin", ...args, "--state", state, "--json"],
      {
        cwd: work,
        env: { HOME: work, APPBOUNDRY_HOME: env.APPBOUNDRY_HOME },
      },
    );
    if (result.code !== 0) throw Object.assign(new Error(result.output), { output: result.output });
    const text = result.output.trim();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async function call(token, fn, args) {
    const response = await fetch(`${runtime.url}/api/action/${fn}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ args }),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, ...body };
  }

  let exports = 0;
  async function exported() {
    const out = join(work, `export-${++exports}.ndjson`);
    await admin("export", "--out", out);
    const text = readFileSync(out, "utf8");
    const lines = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const collections = new Map();
    for (const { c, r } of lines.filter((line) => line.c))
      (collections.get(c) ?? collections.set(c, []).get(c)).push(r);
    const bytes = new Map();
    for (const line of text.trim().split("\n")) {
      const c = /^\{"c":"([^"]+)"/.exec(line)?.[1];
      if (c) bytes.set(c, (bytes.get(c) ?? 0) + line.length);
    }
    return {
      header: lines[0],
      records: (name) => collections.get(name) ?? [],
      bytes,
      size: text.length,
    };
  }

  return {
    state,
    env,
    files,
    status: () => admin("status"),
    export: exported,
    memory: () => {
      const text = readFileSync(`/proc/${runtime.child.pid}/status`, "utf8");
      const kib = (field) => Number(new RegExp(`${field}:\\s+(\\d+)`).exec(text)?.[1] ?? NaN);
      return { rssMiB: kib("VmRSS") / 1024, peakMiB: kib("VmHWM") / 1024 };
    },
    secrets,
    outputs,
    start,
    admin,
    call,
    get runtime() {
      return runtime;
    },
    kill: async () => {
      runtime.child.kill("SIGKILL");
      return runtime.exited;
    },
    stop: async () => {
      runtime.child.kill("SIGTERM");
      return runtime.exited;
    },
  };
}

export function conversationIn(backup, lane) {
  const docs = backup.records("_appboundry_agent_sessions").filter((doc) => doc.lane === lane);
  const lines = backup.records("_appboundry_agent_session_lines");
  const factsOf = (sessionId) =>
    lines
      .filter((line) => line.sessionId === sessionId)
      .sort((a, b) => a.index - b.index)
      .flatMap((line) => JSON.parse(line.line).facts ?? []);
  const parse = (doc) => (doc.record ? JSON.parse(doc.record) : null);
  const parent = docs.find((doc) => {
    const owner = parse(doc)?.ownerKey;
    return !(owner && typeof owner === "object");
  });
  const children = docs.filter((doc) => doc !== parent);
  return {
    parent: parent && { sessionId: parent.sessionId, facts: factsOf(parent.sessionId) },
    children: children.map((doc) => ({ sessionId: doc.sessionId, facts: factsOf(doc.sessionId) })),
    docs,
  };
}
