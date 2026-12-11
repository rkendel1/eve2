import { createHash } from "node:crypto";

export const DEFINITION_SCHEMA = 1;

const canonical = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const toolOf = (tool) => ({
  name: tool.name,
  description: tool.description ?? "",
  inputSchema: tool.inputSchema ?? {},
  ...(tool.outputSchema !== undefined && { outputSchema: tool.outputSchema }),
  approval: tool.requiresApproval === true,
});

const agentOf = (agent, description) => ({
  ...(description !== undefined && { description }),
  instructions: (agent.instructions ?? []).map(({ name, content }) => ({ name, content })),
  model: agent.config?.model?.id ?? null,
  tools: (agent.tools ?? []).map(toolOf).sort(byName),
  skills: (agent.skills ?? [])
    .map(({ name, description: d }) => ({ name, description: d }))
    .sort(byName),
});

export function agentDefinition(compiledManifest, declaration) {
  const { description, ...application } = declaration.application;
  return {
    schema: DEFINITION_SCHEMA,
    application: { ...application, ...(description !== undefined && { description }) },
    agent: {
      ...agentOf(compiledManifest, compiledManifest.config?.description),
      subagents: (compiledManifest.subagents ?? [])
        .map((subagent) => ({
          name: subagent.name,
          ...agentOf(
            subagent.agent ?? {},
            subagent.description ?? subagent.agent?.config?.description,
          ),
        }))
        .sort(byName),
    },
    requires: [...declaration.requires]
      .map(({ name, versions, purpose }) => ({
        name,
        versions,
        ...(purpose !== undefined && { purpose }),
      }))
      .sort(byName),
  };
}

export const definitionRevision = (definition) =>
  `sha256:${createHash("sha256").update(canonical(definition)).digest("hex")}`;
