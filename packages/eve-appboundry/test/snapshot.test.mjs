import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { customSections, PROGRAM_SECTION } from "../src/wasm.mjs";
import { artifactOf, cleanup, needsEngine } from "./support.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CLOCK = 1_800_000_000_000;
const WEEK = 7 * 86_400_000;

async function loaded() {
  const { path } = await artifactOf("minimal-agent");
  const bytes = new Uint8Array(readFileSync(join(path, "module.wasm")));
  const [program] = customSections(bytes).filter((s) => s.name === PROGRAM_SECTION);
  return { module: new WebAssembly.Module(bytes), program: program.payload };
}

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

function initialized({ module, program }, clock) {
  const x = new WebAssembly.Instance(module, {}).exports;
  x.abg_clock(clock);
  exchange(x, "abg_init", program);
  return x;
}

function copied(module, memory) {
  const x = new WebAssembly.Instance(module, {}).exports;
  const pages = (memory.byteLength - x.memory.buffer.byteLength) / 65536;
  if (pages > 0) x.memory.grow(pages);
  new Uint8Array(x.memory.buffer).set(memory);
  return x;
}

function answers(x, clock) {
  const trace = [];
  const step = (entry, payload) => {
    x.abg_clock(clock);
    if (entry === "abg_invoke") x.abg_seed(7, 11);
    const out = exchange(x, entry, encoder.encode(JSON.stringify(payload)));
    trace.push(out);
    return JSON.parse(out);
  };
  let status = step("abg_invoke", {
    function: "knowledge:read",
    args: { mode: "claims", args: { subject: "project:atlas" } },
    principal: null,
    permissions: [],
    requestId: "snapshot",
    environment: {
      name: "production",
      production: true,
      storage: { kind: "local", location: "", durable: true },
    },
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
  return trace;
}

const seconds = (ms) => Math.floor(ms / 1000);

describe("the initialized guest, copied", { skip: needsEngine, timeout: 600_000 }, () => {
  after(cleanup);

  it("depends on the time of initialization only through the clock the host sets and Boa's unread job-queue instant", async () => {
    const guest = await loaded();
    const early = new Uint8Array(initialized(guest, CLOCK).memory.buffer).slice();
    const late = new Uint8Array(initialized(guest, CLOCK + WEEK).memory.buffer);
    const copy = copied(guest.module, early);
    copy.abg_clock(CLOCK + WEEK);
    const now = new Uint8Array(copy.memory.buffer);
    assert.equal(now.length, late.length);
    const words = new Set();
    for (let i = 0; i < now.length; i++) if (now[i] !== late[i]) words.add(i - (i % 4));
    const view = (bytes, at) => new DataView(bytes.buffer).getUint32(at, true);
    const unexplained = [...words].filter((at) => {
      const was = view(now, at);
      const is = view(late, at);
      return !(
        (was & 0xff) === 1 &&
        (is & 0xff) === 1 &&
        was >>> 8 === seconds(CLOCK) >>> 8 &&
        is >>> 8 === seconds(CLOCK + WEEK) >>> 8
      );
    });
    assert.deepEqual(
      unexplained,
      [],
      "only the leftover seconds of Boa's job-queue instant may differ; anything else read the clock during initialization",
    );
    assert.ok(words.size <= 1, `${words.size} job-queue instants differ`);
  });

  it("answers from a copy exactly as from an instance initialized at that time", async () => {
    const guest = await loaded();
    const early = new Uint8Array(initialized(guest, CLOCK).memory.buffer).slice();
    const at = CLOCK + WEEK;
    assert.deepEqual(answers(copied(guest.module, early), at), answers(initialized(guest, at), at));
  });
});
