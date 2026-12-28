// The agent, not the CRM connector, saves the pointer of each CRM record its write
// step wrote. A jq program makes the pointers from the IDs the CRM returned; one
// MapNode takes the companies and one the people.
//
// The save runs in the pinned flow runtime as one objects_save call per record,
// a failing call tried three times. A MapNode stops at the first record whose
// three tries all fail: the records before it stay saved, the ones after it are
// not tried in that run.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const STEP = "written_records";
const AFTER = "prospecting_summary";
const SAVES = [
  { mapId: "save_account_pointers", output: "crmAccounts", variable: "account", kind: "account" },
  { mapId: "save_contact_pointers", output: "crmContacts", variable: "contact", kind: "contact" },
];

// The pointer the CRM connector saves today after each write (crm-connector,
// src/mcp/module.ts and src/integration/pointer-writer-core.ts): this type, the
// record and the CRM it belongs to. The host keeps one row per type and record of a CRM.
const CONNECTOR_TYPE = {
  account: "@cinatra-ai/entity-accounts:account",
  contact: "@cinatra-ai/entity-contacts:contact",
};
const CONNECTOR_FIELDS = ["external_id", "external_source", "external_workspace", "name", "type"];

const controlEdges = (oas.control_flow_connections ?? []).map((e) => [e.from_node.$component_ref, e.to_node.$component_ref]);
const hasControlEdge = (from, to) => controlEdges.some(([f, t]) => f === from && t === to);
const dataEdges = (oas.data_flow_connections ?? []).map(
  (e) => `${e.source_node.$component_ref}.${e.source_output}->${e.destination_node.$component_ref}.${e.destination_input}`,
);

/** The objects_save step inside the subflow of a MapNode. */
function saveStepOf(mapId) {
  const map = refs[mapId];
  assert.equal(map?.component_type, "MapNode", `${mapId} is not a MapNode`);
  const subflow = refs[map.subflow.$component_ref];
  assert.equal(subflow?.component_type, "Flow");
  const steps = Object.values(subflow.$referenced_components).filter((c) => c.component_type === "ApiNode");
  assert.equal(steps.length, 1, "the subflow does not hold exactly one step");
  return { subflow, step: steps[0] };
}

/** The body the flow runtime sends for one record, rendered from the step's own data. */
const bodyFor = (step, variable, record, runId) => renderWith(step.data, { [variable]: record, agent_run_id: runId });

const CRM = { provider: "@example-org/crm-connector", workspace: "workspace-1" };

function renderWith(value, scope) {
  if (typeof value === "string") {
    return value.replace(/\{#[\s\S]*?#\}/g, "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, name) =>
      String(name.split(".").reduce((v, part) => (v == null ? v : v[part]), scope)),
    );
  }
  return value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderWith(v, scope)]))
    : value;
}

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.equal(dep.kind, "connector");
  assert.equal(dep.edgeType, "runtime");
  assert.equal(dep.requirement, "required");
});

for (const save of SAVES) {
  const { mapId, output, variable, kind } = save;

  test(`${STEP} gives the ${kind} records the CRM confirmed in ${output}, each with its CRM`, () => {
    const out = (refs[STEP].outputs ?? []).find((o) => o.title === output);
    assert.ok(out, `${STEP} declares no ${output}`);
    assert.equal(out.type, "array");
    assert.equal(out.items?.type, "object");
    const fields = ["id", "name", "provider", "workspace"];
    assert.deepEqual(Object.keys(out.items.properties).sort(), fields);
    for (const field of fields) assert.equal(out.items.properties[field].type, "string");
    assert.deepEqual([...out.items.required].sort(), fields);
  });

  test(`a MapNode saves each ${kind} of ${output} with one objects_save step, under the run`, () => {
    assert.ok(oas.nodes.some((n) => n.$component_ref === mapId), `${mapId} is not a step of the flow`);
    assert.ok(dataEdges.includes(`${STEP}.${output}->${mapId}.iterated_${variable}`), `${mapId} does not iterate ${output}`);
    assert.ok(dataEdges.includes(`start.cinatra_run_id->${mapId}.iterated_agent_run_id`), `${mapId} does not get the run id`);
    const { step } = saveStepOf(mapId);
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
    assert.equal(step.http_method, "POST");
    assert.equal(step.data.tool, "objects_save");
    assert.equal(step.data.agent_run_id, "{{ agent_run_id }}");
    assert.equal(step.data.input.typeHint, CONNECTOR_TYPE[kind]);
    assert.equal(step.metadata?.cinatra?.requiresApproval, false);
  });

  test(`each ${kind} save carries the record the CRM connector writes today, plus the run id`, () => {
    const { step } = saveStepOf(mapId);
    const records = [
      { id: `crm-${kind}-1`, name: "Ada Example", ...CRM },
      { id: `crm-${kind}-2`, name: 'Example "Two"', ...CRM, workspace: "" },
    ];
    const bodies = records.map((r) => bodyFor(step, variable, r, "run-1"));
    assert.equal(bodies.length, records.length, "not one save per record");
    for (const [i, body] of bodies.entries()) {
      assert.equal(body.tool, "objects_save");
      assert.equal(body.agent_run_id, "run-1");
      assert.equal(body.input.typeHint, CONNECTOR_TYPE[kind]);
      assert.deepEqual(Object.keys(body.input.rawData).sort(), CONNECTOR_FIELDS);
      assert.deepEqual(body.input.rawData, {
        type: kind, external_id: records[i].id, external_source: CRM.provider, external_workspace: records[i].workspace, name: records[i].name,
      });
    }
  });

  test(`every step that takes one ${kind} states the four fields of its pointer`, () => {
    const { subflow, step } = saveStepOf(mapId);
    const start = subflow.$referenced_components[subflow.start_node.$component_ref];
    assert.equal(start?.component_type, "StartNode");
    const fields = ["id", "name", "provider", "workspace"];
    for (const [place, holder] of [["the subflow", subflow], ["its start", start], ["the save step", step]]) {
      const input = (holder.inputs ?? []).find((one) => one.title === variable);
      assert.ok(input, `${place} declares no input ${variable}`);
      assert.equal(input.type, "object", `${place}: ${variable} is not an object`);
      assert.deepEqual(Object.keys(input.properties ?? {}).sort(), fields, `${place}: the fields of ${variable}`);
      for (const field of fields) assert.equal(input.properties[field].type, "string", `${place}: ${variable}.${field}`);
      assert.deepEqual([...(input.required ?? [])].sort(), fields, `${place}: the required fields of ${variable}`);
    }
  });
}

test("the saves run after the step that reads the confirmed writes, and before the run goes on", () => {
  const chain = [STEP, ...SAVES.map((s) => s.mapId), AFTER];
  for (let i = 0; i < chain.length - 1; i += 1) {
    assert.ok(hasControlEdge(chain[i], chain[i + 1]), `no edge ${chain[i]} -> ${chain[i + 1]}`);
  }
  assert.ok(!hasControlEdge(STEP, AFTER), `${STEP} still skips the saves`);
  assert.ok(hasControlEdge("write_records", "written_input") && hasControlEdge("written_input", STEP));
});

/** The pointers of the records the CRM confirmed; every record was released. */
function pointers(written) {
  const records = written.map((_, i) => ({ artifactId: "a" + i, kind: i % 2 ? "contact" : "company", name: "Item " + i, update: false }));
  const value = { records, written: written.map(([id, name], i) => ({ artifactId: "a" + i, id, name })), failures: [], addedToList: 0, listId: "", released: JSON.stringify(records.map((r) => ({ ...r, recordId: "" }))), searchFailures: [], leftOut: [] };
  const get = (title) => JSON.parse(execFileSync("jq", ["-c", refs[STEP].output_values[title]], { input: JSON.stringify(value), encoding: "utf8", stdio: "pipe" }));
  return [get("crmAccounts"), get("crmContacts")];
}

test("each pointer has the decoded parts of the ID the CRM returned", () => {
  assert.deepEqual(pointers([["crm:hub%3Aeu:team%20a:42%2F7", "Acme"], ["crm:hub::9", "Ada `Example`"], ["crm:hub:M%C3%BCnchen:a%253Ab", ""]]), [
    [{ id: "a%3Ab", name: "", provider: "hub", workspace: "München" }, { id: "42/7", name: "Acme", provider: "hub:eu", workspace: "team a" }],
    [{ id: "9", name: "Ada `Example`", provider: "hub", workspace: "" }],
  ]);
  assert.deepEqual(pointers([]), [[], []]);
});

test("an answer without a whole scoped ID gives no pointer, and the other pointers stay", () => {
  for (const id of ["", "42", "crm:hub:42", "crm::team:42", "crm:hub:team:%GG", "crm:hub:team:42\n"]) {
    assert.deepEqual(pointers([[id, "Acme"], ["crm:hub:team:1", "Ada"]]), [[], [{ id: "1", name: "Ada", provider: "hub", workspace: "team" }]], JSON.stringify(id));
  }
});

test("two items that are confirmed with one ID get no pointer: nobody knows whose it is", () => {
  const [accounts, contacts] = pointers([["crm:hub:team:a%2Fb", "Acme"], ["crm:hub:team:1", "Ada"], ["crm:hub:team:a%2fb", "Globex"]]);
  assert.deepEqual([accounts, contacts.map((c) => c.id)], [[], ["1"]]);
});
