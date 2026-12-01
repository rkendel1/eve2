import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { artifactOf, CHECKOUT } from "./support.mjs";

const { loadArtifact } = await import(
  pathToFileURL(join(CHECKOUT, "packages/appboundry-host/dist/index.js")).href
);
const name = process.argv[2] ?? "minimal-agent";
const trials = Number(process.argv[3] ?? 3);
const artifact = await loadArtifact((await artifactOf(name)).path);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CLOCK = 1_800_000_000_000;
const elapsed = (t) => Math.round((performance.now() - t) * 10) / 10;
const report = (value) => console.log(JSON.stringify(value));

let t = performance.now();
const module = new WebAssembly.Module(artifact.moduleBytes);
report({ phase: "compile the module, once per host", ms: elapsed(t) });

t = performance.now();
const worker = new Worker("require('node:worker_threads').parentPort.postMessage(1)", {
  eval: true,
});
await new Promise((resolve) => worker.once("message", resolve));
report({ phase: "spawn a worker thread", ms: elapsed(t) });
await worker.terminate();

function exchange(x, entry, bytes) {
  const pointer = x.abg_alloc(bytes.length);
  new Uint8Array(x.memory.buffer, pointer, bytes.length).set(bytes);
  const packed = x[entry](pointer, bytes.length);
  const out = decoder.decode(
    new Uint8Array(x.memory.buffer, Number(packed >> 32n), Number(packed & 0xffffffffn)).slice(),
  );
  x.abg_free(pointer, bytes.length);
  return out;
}

function initialize(program, clock = CLOCK) {
  let t0 = performance.now();
  const x = new WebAssembly.Instance(module, {}).exports;
  const instantiate = elapsed(t0);
  x.abg_clock(clock);
  t0 = performance.now();
  exchange(x, "abg_init", program);
  return { x, instantiate, init: elapsed(t0), memoryMiB: x.memory.buffer.byteLength / 1048576 };
}

function clone(snapshot) {
  const t0 = performance.now();
  const x = new WebAssembly.Instance(module, {}).exports;
  const pages = (snapshot.byteLength - x.memory.buffer.byteLength) / 65536;
  if (pages > 0) x.memory.grow(pages);
  new Uint8Array(x.memory.buffer).set(snapshot);
  return { x, ms: elapsed(t0) };
}

const original = decoder.decode(artifact.program);
for (const [variant, program] of [
  ["parse only", `"use strict";\n(function unused() {\n${original}\n});`],
  ["parse and evaluate", original],
]) {
  const rows = [];
  for (let i = 0; i < trials; i++) {
    const { instantiate, init, memoryMiB } = initialize(encoder.encode(program));
    rows.push({ instantiate, init, memoryMiB });
  }
  report({ variant, rows });
}

const environment = {
  name: "production",
  production: true,
  storage: { kind: "local", location: "", durable: true },
};
function drive(x) {
  const trace = [];
  const step = (entry, payload) => {
    x.abg_clock(CLOCK);
    if (entry === "abg_invoke") x.abg_seed(7, 11);
    const out = exchange(x, entry, encoder.encode(JSON.stringify(payload)));
    trace.push(out);
    return JSON.parse(out);
  };
  for (let round = 0; round < 3; round++) {
    let status = step("abg_invoke", {
      function: "knowledge:read",
      args: { mode: "claims", args: { subject: "project:atlas" } },
      principal: null,
      permissions: [],
      requestId: `measure-${round}`,
      environment,
    });
    for (let guard = 0; status.state === "suspended" && guard < 20; guard++)
      status = step(
        "abg_resume",
        status.calls.map((call) => ({
          id: call.id,
          ok: true,
          value: call.op === "db.query" ? { records: [], cursor: null } : null,
        })),
      );
  }
  return trace;
}

const template = initialize(artifact.program);
t = performance.now();
const snapshot = new Uint8Array(template.x.memory.buffer).slice();
report({ phase: "copy the initialized memory", ms: elapsed(t), bytes: snapshot.byteLength });
const reference = drive(initialize(artifact.program).x);
const clones = Array.from({ length: trials }, () => clone(snapshot));
report({ phase: "start an instance from the copy", ms: clones.map((c) => c.ms) });
report({
  phase: "a started copy answers exactly as a fresh instance",
  identical: clones.map(({ x }) => {
    const trace = drive(x);
    return trace.length === reference.length && trace.every((line, i) => line === reference[i]);
  }),
});

const later = new Uint8Array(initialize(artifact.program, CLOCK + 3_600_000).x.memory.buffer);
const reclocked = clone(snapshot).x;
reclocked.abg_clock(CLOCK + 3_600_000);
const after = new Uint8Array(reclocked.memory.buffer);
const differing = [];
for (let i = 0; i < Math.min(after.length, later.length); i++)
  if (after[i] !== later[i]) differing.push(i);
report({
  phase: "what the time of initialization leaves in memory, beyond the clock the host sets",
  differingBytes: differing.length,
  offsets: differing.slice(0, 20),
});
