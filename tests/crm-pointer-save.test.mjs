// cinatra#6464: the agent, not the CRM connector, saves the pointer of each CRM
// record its prospect step wrote. One MapNode over crmAccounts and one over crmContacts.
//
// The save runs in the pinned flow runtime as one objects_save call per record,
// a failing call tried three times. A MapNode stops at the first record whose
// three tries all fail: the records before it stay saved, the ones after it are
// not tried in that run.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(path.join(root, "cinatra/oas.json"), "utf8"));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const refs = oas.$referenced_components;

const STEP = "prospect";
const AFTER = "end";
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

/**
 * Walk the flow document as the runtime runs it: follow the control edges from
 * the start, hand each step the values its data edges carry, take the model
 * step's answer from `answers`, and run each MapNode's one save step once per
 * item of its list, a failing save tried three times. A MapNode whose list is
 * missing fails the run, as the runtime does for an input with no value and no
 * default. `save(body)` answers whether the host saved the body.
 */
function walk(inputs, answers, save) {
  const values = new Map();
  const start = refs[oas.start_node.$component_ref];
  for (const input of start.inputs) values.set(`${start.id}.${input.title}`, inputs[input.title] ?? input.default);
  const inputsOf = (id) => {
    const found = {};
    for (const e of oas.data_flow_connections ?? []) {
      if (e.destination_node.$component_ref !== id) continue;
      const key = `${e.source_node.$component_ref}.${e.source_output}`;
      if (values.has(key) && values.get(key) !== undefined) found[e.destination_input] = values.get(key);
    }
    return found;
  };
  const sent = [];
  let at = start.id;
  for (;;) {
    const next = controlEdges.filter(([from]) => from === at).map(([, to]) => to);
    if (next.length === 0) return { state: "completed", sent };
    at = next[0];
    const node = refs[at];
    if (node.component_type === "ApiNode") {
      const answer = answers[at] ?? {};
      for (const out of node.outputs ?? []) values.set(`${at}.${out.title}`, answer[out.title] ?? out.default);
    } else if (node.component_type === "MapNode") {
      const given = inputsOf(at);
      const { step } = saveStepOf(at);
      const listKey = Object.keys(given).find((k) => k.startsWith("iterated_") && Array.isArray(given[k]));
      if (!listKey) return { state: "failed", sent, why: `${at} got no list` };
      for (const item of given[listKey]) {
        const scope = {};
        for (const [k, v] of Object.entries(given)) scope[k.slice("iterated_".length)] = k === listKey ? item : v;
        const body = renderWith(step.data, scope);
        let saved = false;
        for (let tries = 0; tries < 3 && !saved; tries += 1) {
          sent.push(body);
          saved = save(body);
        }
        if (!saved) return { state: "failed", sent };
      }
    }
  }
}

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

/** The host's pointer rows: one per type, CRM, workspace and external id. */
function store() {
  const rows = new Map();
  return {
    rows,
    save: (body) => {
      const { external_source, external_workspace, external_id } = body.input.rawData;
      rows.set(JSON.stringify([body.input.typeHint, external_source, external_workspace, external_id]), body.input.rawData);
      return true;
    },
  };
}
const failing = () => false;

test("the agent depends on the CRM connector, which defines the pointer types it saves", () => {
  const dep = (pkg.cinatra?.dependencies ?? []).find((d) => d.packageName === "@cinatra-ai/crm-connector");
  assert.ok(dep, "no dependency on @cinatra-ai/crm-connector");
  assert.equal(dep.kind, "connector");
  assert.equal(dep.edgeType, "runtime");
  assert.equal(dep.requirement, "required");
});

for (const save of SAVES) {
  const { mapId, output, variable, kind } = save;

  test(`${STEP} returns the ${kind} records it wrote in ${output}, each with its CRM`, () => {
    const out = (refs[STEP].outputs ?? []).find((o) => o.title === output);
    assert.ok(out, `${STEP} declares no ${output}`);
    assert.equal(out.type, "array");
    assert.equal(out.items?.type, "object");
    const fields = ["id", "name", "provider", "workspace"];
    assert.deepEqual(Object.keys(out.items.properties).sort(), fields);
    for (const field of fields) assert.equal(out.items.properties[field].type, "string");
    assert.deepEqual([...out.items.required].sort(), fields);
    assert.ok(refs[STEP].data.system.includes(`\`${output}\``), `the instructions never name ${output}`);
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

test("the saves run after the step that writes the records, and before the run goes on", () => {
  const chain = [STEP, ...SAVES.map((s) => s.mapId), AFTER];
  for (let i = 0; i < chain.length - 1; i += 1) {
    assert.ok(hasControlEdge(chain[i], chain[i + 1]), `no edge ${chain[i]} -> ${chain[i + 1]}`);
  }
  assert.ok(!hasControlEdge(STEP, AFTER), `${STEP} still skips the saves`);
});

const system = refs.prospect.data.system;
const RUN = { cinatra_run_id: "run-1", organizationDomains: ["acme.com"] };
const ACCOUNT = { id: "crm-account-1", name: "Acme", ...CRM };
const CONTACTS = [1, 2].map((n) => ({ id: `crm-contact-${n}`, name: `Contact ${n}`, ...CRM }));
const scopedId = (r) => ["crm", r.provider, r.workspace, r.id].map(encodeURIComponent).join(":");
const answerWith = (crmAccounts, crmContacts) => ({
  prospect: {
    accountIds: crmAccounts.map(scopedId),
    contactIds: crmContacts.map(scopedId),
    apolloHitCount: crmContacts.length,
    addedToList: 0,
    failures: [],
    crmAccounts,
    crmContacts,
  },
});

test("Apollo not connected: both lists are empty, so the run saves nothing and goes on", () => {
  assert.match(system, /all output arrays empty \(`crmAccounts` and `crmContacts` included\)/);
  const run = walk(RUN, answerWith([], []), store().save);
  assert.equal(run.state, "completed");
  assert.deepEqual(run.sent, []);
  const { crmContacts, ...without } = answerWith([], []).prospect;
  assert.equal(walk(RUN, { prospect: without }, store().save).state, "failed", "the walk does not see a missing list");
});

test("the pointer is made from the id the CRM returned, never from the Apollo person's", () => {
  assert.match(system, /append the pointer of the returned `CrmContact` to `crmContacts\[\]`: made from the id and the name the CRM returned, never the Apollo person's `p\.id` or `p\.name`/);
  assert.match(system, /append the pointer of the returned `CrmAccount` to `crmAccounts\[\]`/);
  assert.match(system, /An id from the CRM tools has the form `crm:provider:workspace:id`\./);
  assert.match(system, /split the id on its colons first, then percent-decode each part once/);
  assert.match(system, /When an id does not have this form, use it unchanged as `id`, with `provider` and `workspace` empty\./);
  assert.match(system, /Pass every id to a CRM tool in that same form\./);
  assert.doesNotMatch(system, /result\.id, name: result\.name/, "the instructions still name an undefined result");
  const run = walk(RUN, answerWith([ACCOUNT], CONTACTS), store().save);
  assert.deepEqual(run.sent.map((b) => b.input.rawData.external_id), [ACCOUNT.id, ...CONTACTS.map((c) => c.id)]);
});

test("a failed account save fails the run; the next run lists the found account and saves each pointer once", () => {
  assert.match(system, /capture `accountId = preexistingAccount\.id`, and append the pointer of `preexistingAccount` to `crmAccounts\[\]`/);
  const host = store();
  const first = walk(RUN, answerWith([ACCOUNT], CONTACTS), failing);
  assert.equal(first.state, "failed");
  assert.equal(first.sent.length, 3, "not three tries of the account, or a contact was tried after it");
  assert.equal(host.rows.size, 0);

  // The rerun finds the account it created and lists it; its contacts are new CRM rows.
  const again = [3, 4].map((n) => ({ id: `crm-contact-${n}`, name: `Contact ${n}`, ...CRM }));
  const second = walk({ ...RUN, cinatra_run_id: "run-2" }, answerWith([ACCOUNT], again), host.save);
  assert.equal(second.state, "completed");
  assert.deepEqual(second.sent[0].input, first.sent[0].input);
  walk({ ...RUN, cinatra_run_id: "run-3" }, answerWith([ACCOUNT], again), host.save);
  assert.deepEqual([...host.rows.values()].map((row) => row.external_id).sort(), [ACCOUNT.id, ...again.map((c) => c.id)].sort());
});
