// The definition this agent ships: which flow it is, which model it asks for,
// what its start step asks a person, where its model step calls, and what the
// run ends on. A change of the flow changes this file in the same pull request.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const refs = oas.$referenced_components;
const cinatra = oas.metadata.cinatra;
const titlesAndTypes = (list) => Object.fromEntries(list.map((entry) => [entry.title, entry.type]));

// The connections as sorted text, so that their place in the file does not count.
const dataWires = oas.data_flow_connections
  .map((c) => `${c.source_node.$component_ref}.${c.source_output} > ${c.destination_node.$component_ref}.${c.destination_input}`)
  .sort();
const controlWires = oas.control_flow_connections
  .map((c) => `${c.from_node.$component_ref} > ${c.to_node.$component_ref}`)
  .sort();

// Every call to the application's model bridge, also inside a flow that another step runs.
const modelCalls = (value) => {
  if (!value || typeof value !== "object") return [];
  const own = value.component_type === "ApiNode" && String(value.url).includes("/api/llm-bridge") ? [value] : [];
  return [...own, ...Object.values(value).flatMap(modelCalls)];
};

// The start step's inputs that nothing accounts for. A person is asked for an
// input, or it is declared as plumbing; one in neither list is silently left to
// the caller. The flow that a map step runs for each entry asks nobody: there the
// lists do not count, and the map step has to be given every input.
const givenTo = (flow, step) =>
  new Set(
    flow.data_flow_connections
      .filter((edge) => edge.destination_node.$component_ref === step)
      .map((edge) => edge.destination_input),
  );
const openInputs = (flow, at = "", runBy = []) => {
  const open = [];
  for (const [id, component] of Object.entries(flow.$referenced_components ?? {})) {
    if (component.component_type === "StartNode") {
      const lists = component.metadata?.cinatra ?? {};
      const listed = [...(lists.required ?? []), ...(lists.hidden ?? [])];
      for (const { title } of component.inputs ?? []) {
        const settled = runBy.length > 0 ? runBy.every((fed) => fed.has("iterated_" + title)) : listed.includes(title);
        if (!settled) open.push(at + id + ": " + title);
      }
    }
    if (component.component_type === "MapNode" && component.subflow?.component_type === "Flow") {
      open.push(...openInputs(component.subflow, at + id + ".", [givenTo(flow, id)]));
    }
    if (component.component_type === "Flow") {
      const steps = Object.entries(flow.$referenced_components)
        .filter(([, c]) => c.component_type === "MapNode" && c.subflow?.$component_ref === id)
        .map(([step]) => givenTo(flow, step));
      open.push(...openInputs(component, at + id + ".", steps));
    }
  }
  return open;
};

test("the definition is an Agent Spec 26.1.0 flow that names this package", () => {
  assert.equal(oas.agentspec_version, "26.1.0");
  assert.equal(oas.component_type, "Flow");
  assert.equal(pkg.name, "@cinatra-ai/apollo-prospecting-agent");
  assert.equal(cinatra.packageName, pkg.name);
});

test("the flow asks for this model and nothing else", () => {
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai", preferredModel: "gpt-5.5" });
});

test("the flow declares no toolboxes", () => {
  assert.ok(!Object.hasOwn(cinatra, "toolboxes"), "metadata.cinatra.toolboxes is declared");
});

test("the model step calls the application's model bridge under this agent's id and names no skill path", () => {
  const calls = modelCalls(oas);
  assert.deepEqual(calls.map((step) => step.id), ["prospect"]);
  for (const step of calls) {
    assert.equal(step, refs[step.id]);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
    assert.equal(step.http_method, "POST");
    assert.deepEqual(step.data.cinatra_llm, cinatra.llm);
    assert.equal(step.data.agent_id, "apollo-prospecting-agent");
    // The bridge finds the skill from the agent id; a path here would bypass that.
    assert.equal(step.data.skill_source_path, undefined);
  }
});

test("the start step asks for these inputs and declares the others as plumbing", () => {
  assert.equal(oas.start_node.$component_ref, "start");
  const { required, hidden } = refs.start.metadata.cinatra;
  assert.deepEqual(required, ["organizationDomains"]);
  assert.deepEqual([...hidden].sort(), ["cinatra_run_id", "listId", "maxPersons", "titlePatterns"]);
  assert.deepEqual([...required, ...hidden].sort(), refs.start.inputs.map((i) => i.title).sort());
  assert.deepEqual(oas.inputs.map((i) => i.title).sort(), refs.start.inputs.map((i) => i.title).sort());
});

test("every start step input is asked for, declared as plumbing or given by the map step", () => {
  assert.deepEqual(openInputs(oas), []);
});

test("a second model call inside a flow that a step runs is counted", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_account;
  inner.$referenced_components.second_call = { ...refs.prospect, id: "second_call" };
  const ids = modelCalls(flow).map((step) => step.id);
  assert.equal(ids.length, modelCalls(oas).length + 1);
  assert.ok(ids.includes("second_call"));
});

test("an input that the map step does not give is reported, also when it is listed", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_account;
  const start = inner.$referenced_components.one_account_start;
  const extra = { title: "extra", type: "string" };
  inner.inputs.push(extra);
  start.inputs.push(extra);
  start.metadata = { cinatra: { hidden: ["extra"] } };
  assert.deepEqual(openInputs(flow), ["save_one_account.one_account_start: extra"]);
  const [step] = Object.keys(refs).filter((id) => refs[id].subflow?.$component_ref === "save_one_account");
  const fed = { destination_node: { $component_ref: step }, destination_input: "iterated_extra" };
  flow.data_flow_connections.push(fed);
  assert.deepEqual(openInputs(flow), []);
});

test("the run ends on these values", () => {
  for (const outputs of [refs.end.outputs, oas.outputs]) {
    assert.deepEqual(titlesAndTypes(outputs), {
      accountIds: "array",
      contactIds: "array",
      apolloHitCount: "integer",
      addedToList: "integer",
      failures: "array",
    });
  }
});

test("the steps run in this order and hand on these values", () => {
  assert.deepEqual(controlWires, [
    "prospect > save_account_pointers",
    "save_account_pointers > save_contact_pointers",
    "save_contact_pointers > end",
    "start > prospect",
  ]);
  assert.deepEqual(dataWires, [
    "prospect.accountIds > end.accountIds",
    "prospect.addedToList > end.addedToList",
    "prospect.apolloHitCount > end.apolloHitCount",
    "prospect.contactIds > end.contactIds",
    "prospect.crmAccounts > save_account_pointers.iterated_account",
    "prospect.crmContacts > save_contact_pointers.iterated_contact",
    "prospect.failures > end.failures",
    "start.cinatra_run_id > prospect.agent_run_id",
    "start.cinatra_run_id > save_account_pointers.iterated_agent_run_id",
    "start.cinatra_run_id > save_contact_pointers.iterated_agent_run_id",
    "start.listId > prospect.listId",
    "start.maxPersons > prospect.maxPersons",
    "start.organizationDomains > prospect.organizationDomains",
    "start.titlePatterns > prospect.titlePatterns",
  ]);
});

// cinatra#5121: the CRM tools take a record's ids in other systems in one map, externalIds,
// and drop an argument they do not know without an error. "apollo" is this source's key.
test("the prospect step hands the CRM its Apollo ids in externalIds under the key apollo", () => {
  const text = refs.prospect.data.system;
  assert.doesNotMatch(text, /apollo(Person|Organization)Id/);
  assert.match(text, /crm_account_create\(\{[^)]*externalIds\?/);
  const step4 = text.split("\n# Step 4 ")[1]?.split("\n# Step 5 ")[0];
  assert.ok(step4, "Missing contact creation step");
  assert.match(step4, /^- If `p\.id`: add `"externalIds": \{ "apollo": "<p\.id>" \}`/m);
  assert.match(step4, /crm_contact_create\(\{\n[^)]*externalIds\?: \{ apollo: "<p\.id>" \}/);
  assert.match(text, /crm_account_update\(\{ id: accountId, patch: \{ externalIds: \{ apollo: "<captured>" \} \} \}\)/);
});
