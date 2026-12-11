import { host } from "./abg.js";

export const DEFINITIONS = "eve_definitions";
const HISTORY = 100;
const CONFLICT_ATTEMPTS = 4;
const served = __EVE_APPLICATION__.definition;

export const definitionRevision = () => served.revision;

const refuse = (code, message) => Object.assign(new Error(message), { code });
const now = () => new Date().toISOString();
const latest = async () =>
  (
    await host("db.query", {
      collection: DEFINITIONS,
      request: { orderBy: [{ field: "seq", direction: "desc" }], limit: 1 },
    })
  ).records[0] ?? null;

async function recordServed() {
  const last = await latest();
  if (last?.revision === served.revision)
    return { revision: served.revision, recorded: false, seq: last.seq };
  const record = {
    schema: 1,
    seq: (last?.seq ?? 0) + 1,
    revision: served.revision,
    previous: last?.revision ?? null,
    servedFrom: now(),
    definition: served.document,
    implementation: served.implementation,
  };
  await host("db.insert", { collection: DEFINITIONS, value: record });
  return { revision: served.revision, recorded: true, seq: record.seq };
}

let recording;
export function recordDefinition() {
  recording ??= (async () => {
    for (let attempt = 1; ; attempt++) {
      const result = await host("call", { function: "eve:record_definition", args: {} }).then(
        (answer) =>
          answer && typeof answer === "object" && "ok" in answer
            ? answer
            : { ok: true, value: answer },
        (error) => ({ ok: false, error: { code: error.code, message: error.message } }),
      );
      if (result.ok) return result.value;
      if (result.error?.code !== "CONFLICT" || attempt >= CONFLICT_ATTEMPTS)
        throw refuse(
          "DEFINITION_UNRECORDED",
          `eve did not act: the installation could not record the definition it serves (${served.revision}): ${result.error?.message ?? "no answer"}`,
        );
    }
  })();
  recording.catch(() => (recording = undefined));
  return recording;
}

async function inspect(args) {
  const wanted = args?.revision ?? served.revision;
  if (typeof wanted !== "string" || !wanted)
    throw refuse("INVALID_ARGUMENT", "revision is a definition revision (sha256:<hex>)");
  const { records } = await host("db.query", {
    collection: DEFINITIONS,
    request: { orderBy: [{ field: "seq", direction: "desc" }], limit: HISTORY },
  });
  const found =
    wanted === served.revision
      ? { definition: served.document, implementation: served.implementation }
      : ((
          await host("db.query", {
            collection: DEFINITIONS,
            request: { where: [{ field: "revision", eq: wanted }], limit: 1 },
          })
        ).records[0] ?? null);
  if (!found) throw refuse("NOT_FOUND", `this installation never served definition ${wanted}`);
  return {
    serving: served.revision,
    revision: wanted,
    definition: found.definition,
    implementation: found.implementation,
    history: records.map(({ seq, revision, previous, servedFrom, implementation }) => ({
      seq,
      revision,
      previous,
      servedFrom,
      implementation,
    })),
  };
}

export const definitionFunctions = {
  "eve:definition": { kind: "query", handler: (args) => inspect(args) },
  "eve:record_definition": { kind: "mutation", handler: () => recordServed() },
};
