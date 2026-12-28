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
  .map((c) => `${c.from_node.$component_ref}${c.from_branch ? `[${c.from_branch}]` : ""} > ${c.to_node.$component_ref}`)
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

test("the flow names its provider and no model version", () => {
  assert.deepEqual(cinatra.llm, { preferredProvider: "openai" });
});

test("the flow declares no toolboxes", () => {
  assert.ok(!Object.hasOwn(cinatra, "toolboxes"), "metadata.cinatra.toolboxes is declared");
});

test("the model step calls the application's model bridge under this agent's id and names no skill path", () => {
  const calls = modelCalls(oas);
  assert.deepEqual(calls.map((step) => step.id), ["search", "write_records"]);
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
  const inner = flow.$referenced_components.save_one_contact;
  inner.$referenced_components.second_call = { ...refs.search, id: "second_call" };
  const ids = modelCalls(flow).map((step) => step.id);
  assert.equal(ids.length, modelCalls(oas).length + 1);
  assert.ok(ids.includes("second_call"));
});

test("an input that the map step does not give is reported, also when it is listed", () => {
  const flow = structuredClone(oas);
  const inner = flow.$referenced_components.save_one_contact;
  const start = inner.$referenced_components.one_contact_start;
  const extra = { title: "extra", type: "string" };
  inner.inputs.push(extra);
  start.inputs.push(extra);
  start.metadata = { cinatra: { hidden: ["extra"] } };
  assert.deepEqual(openInputs(flow), ["save_one_contact.one_contact_start: extra"]);
  for (const node of Object.values(flow.$referenced_components)) {
    if (node.subflow?.$component_ref === "save_one_contact") {
      flow.data_flow_connections.push({ destination_input: "iterated_extra", destination_node: { $component_ref: node.id } });
    }
  }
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

test("the ids the run ends on are strings", () => {
  for (const title of ["accountIds", "contactIds"]) {
    assert.equal(refs.end.outputs.find((o) => o.title === title).json_schema.items.type, "string");
  }
});

test("the flow has these connections and no others", () => {
  assert.deepEqual(controlWires, [
    "company_branch[default] > no_company",
    "company_branch[found] > file_companies",
    "file_companies > people_branch",
    "file_contacts > gather_review",
    "filed > keep_companies",
    "filed_input > filed",
    "gather_review > filed_input",
    "keep_companies > keep_contacts",
    "keep_contacts > review_records",
    "no_company > end",
    "people_branch[default] > gather_review",
    "people_branch[found] > file_contacts",
    "prospecting_summary > end",
    "record_input > records",
    "records > company_branch",
    "refuse_review > review_not_approved",
    "release_targets > write_records",
    "review_answer_branch[approved] > release_targets",
    "review_answer_branch[default] > refuse_review",
    "review_answer_check > review_answer_branch",
    "review_answer_wrap > review_answer_check",
    "review_not_approved > end",
    "review_records > review_answer_wrap",
    "save_account_pointers > save_contact_pointers",
    "save_contact_pointers > prospecting_summary",
    "search > record_input",
    "start > search",
    "write_records > written_input",
    "written_input > written_records",
    "written_records > save_account_pointers",
  ]);
  assert.deepEqual(dataWires, [
    "file_companies.artifacts > filed_input.companyArtifacts",
    "file_companies.artifacts > gather_review.companyArtifacts",
    "file_companies.reviewTargets > gather_review.companyTargets",
    "file_contacts.artifacts > filed_input.contactArtifacts",
    "file_contacts.reviewTargets > gather_review.contactTargets",
    "filed.companyRows > keep_companies.iterated_row",
    "filed.contactRows > keep_contacts.iterated_row",
    "filed.items > review_answer_wrap.artifacts",
    "filed_input.output > filed.text",
    "gather_review.reviewTargets > review_records.reviewTargets",
    "record_input.output > records.text",
    "records.companyItems > file_companies.content",
    "records.companyOriginals > filed_input.companyOriginals",
    "records.contactItems > file_contacts.content",
    "records.contactOriginals > filed_input.contactOriginals",
    "records.failures > end.failures",
    "records.leftOut > written_input.leftOut",
    "records.nothing > no_company.text",
    "records.people > people_branch.verdict",
    "records.refused > review_not_approved.text",
    "records.verdict > company_branch.verdict",
    "release_targets.records > write_records.records",
    "release_targets.records > written_input.records",
    "release_targets.targets > write_records.targets",
    "review_answer_check.targets > release_targets.text",
    "review_answer_check.targets > written_input.released",
    "review_answer_check.verdict > review_answer_branch.verdict",
    "review_answer_wrap.output > review_answer_check.text",
    "review_records.reviewDecision > review_answer_wrap.reviewDecision",
    "search.apolloHitCount > end.apolloHitCount",
    "search.companies > record_input.companies",
    "search.failures > record_input.failures",
    "search.failures > written_input.searchFailures",
    "search.people > record_input.people",
    "start.cinatra_run_id > file_companies.cinatra_run_id",
    "start.cinatra_run_id > file_contacts.cinatra_run_id",
    "start.cinatra_run_id > gather_review.cinatra_run_id",
    "start.cinatra_run_id > keep_companies.iterated_agent_run_id",
    "start.cinatra_run_id > keep_contacts.iterated_agent_run_id",
    "start.cinatra_run_id > refuse_review.cinatra_run_id",
    "start.cinatra_run_id > save_account_pointers.iterated_agent_run_id",
    "start.cinatra_run_id > save_contact_pointers.iterated_agent_run_id",
    "start.cinatra_run_id > search.agent_run_id",
    "start.cinatra_run_id > write_records.agent_run_id",
    "start.listId > write_records.listId",
    "start.listId > written_input.listId",
    "start.maxPersons > record_input.maxPersons",
    "start.maxPersons > search.maxPersons",
    "start.organizationDomains > record_input.organizationDomains",
    "start.organizationDomains > search.organizationDomains",
    "start.titlePatterns > search.titlePatterns",
    "write_records.addedToList > written_input.addedToList",
    "write_records.failures > written_input.failures",
    "write_records.written > written_input.written",
    "written_input.output > written_records.text",
    "written_records.accountIds > end.accountIds",
    "written_records.addedToList > end.addedToList",
    "written_records.contactIds > end.contactIds",
    "written_records.crmAccounts > save_account_pointers.iterated_account",
    "written_records.crmContacts > save_contact_pointers.iterated_contact",
    "written_records.failures > end.failures",
    "written_records.summary > prospecting_summary.text",
  ]);
});

/**
 * The first argument of each call in a jq program that takes a pattern, in order. The program is read
 * token by token, so spaces, line breaks and comments make no difference, and text inside a string is
 * no call. A string with code in it is refused, because a call could stand there. An argument that is anything but one plain string is given with a "code: " in front.
 */
const TAKES_PATTERN = new Set(["test", "match", "capture", "scan", "split", "splits", "sub", "gsub"]);
function patternsOf(program) {
  const tokens = [...program.matchAll(/#[^\n]*|"(?:[^"\\]|\\[\s\S])*"|[.$@]?[A-Za-z_]\w*|\s+|[\s\S]/g)].map((m) => m[0]).filter((t) => !/^(#|\s)/.test(t));
  for (const token of tokens) assert.ok(!token.startsWith('"') || /^"(?:[^"\\]|\\[^(])*"$/.test(token), `code inside a string: ${token}`);
  const found = [];
  tokens.forEach((name, i) => {
    if (!TAKES_PATTERN.has(name) || tokens[i + 1] !== "(") return;
    const argument = [];
    for (let depth = 0, at = i + 2; at < tokens.length; at += 1) {
      if (depth === 0 && (tokens[at] === ")" || tokens[at] === ";")) break;
      if ("([{".includes(tokens[at])) depth += 1;
      if (")]}".includes(tokens[at])) depth -= 1;
      argument.push(tokens[at]);
    }
    const [text] = argument;
    const plain = argument.length === 1 && text.startsWith('"');
    found.push(plain ? text.slice(1, -1) : `code: ${argument.join(" ")}`);
  });
  return found;
}

test("every call that takes a pattern is found, however it is written", () => {
  const program = 'def x: test("a"); x';
  assert.deepEqual(patternsOf(program), ["a"]);
  for (const [more, pattern] of [
    ['test( "b" )', "b"], ['test (\n\t"b"; "i")', "b"], ['test # why\n ( # "c"\n "b")', "b"], ['gsub("b"; "c")', "b"], ['[ .[] | match("b") ]', "b"],
    ["test($b)", "code: $b"], ['test("b" + "c")', 'code: "b" + "c"'], ['test(("b"))', 'code: ( "b" )'], ['test(["b", "i"])', 'code: [ "b" , "i" ]'],
  ]) {
    assert.deepEqual(patternsOf(`${program} | ${more}`), ["a", pattern], more);
  }
  for (const none of ['"test(\\"b\\")"', "# test(\"b\")", ".test", "$test", 'contest("b")']) assert.deepEqual(patternsOf(`${program} | ${none}`), ["a"], none);
  for (const hidden of ['"\\(.name | test("b"))"', 'test("\\(.b)")']) assert.throws(() => patternsOf(`${program} | ${hidden}`), /code inside a string/, hidden);
  // So one more pattern in a program of the flow is one more entry in the list below.
  for (const step of Object.values(refs)) {
    for (const own of Object.values(step.output_values ?? {})) assert.deepEqual(patternsOf(`${own} | test( "unexpected" )`), [...patternsOf(own), "unexpected"]);
  }
});

test("the flow programs use these patterns and no others, and each check of a value is held to the whole text", () => {
  // The flow has them as jq text, so each backslash stands twice.
  const CRM_ID = String.raw`\\Acrm:[^:\\s]+:[^:\\s]*:[^:\\s]+\\z`;
  const UTF8 = String.raw`\\A([^%]|%[0-7][0-9a-f]|%(c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]|%e0%[ab][0-9a-f]%[89ab][0-9a-f]|%e[1-9a-cef](%[89ab][0-9a-f]){2}|%ed%[89][0-9a-f]%[89ab][0-9a-f]|%f0%[9ab][0-9a-f](%[89ab][0-9a-f]){2}|%f[1-3](%[89ab][0-9a-f]){3}|%f4%8[0-9a-f](%[89ab][0-9a-f]){2})*\\z`;
  const NOT_BLANK = String.raw`\\S`;
  // An ID anywhere in a text, in the letters the CRM connector writes it with.
  const CRM_ID_INSIDE = String.raw`crm:[\\w.!~*'()%-]+:[\\w.!~*'()%-]*:[\\w.!~*'()%-]+`;
  // One check reads the CRM IDs in every program: the escapes of an ID and what is decoded, then the form.
  const ID = ["(?<s>(%[0-9A-Fa-f]{2})+)", "%(..)", UTF8, CRM_ID, ":"];
  const TRIM = String.raw`\\A\\s+|\\s+\\z`;
  // Each program for itself, in the order it has them.
  const patterns = {};
  for (const [id, step] of Object.entries(refs)) {
    for (const [title, program] of Object.entries(step.output_values ?? {})) {
      const found = patternsOf(program);
      if (found.length > 0) patterns[`${id}.${title}`] = found;
    }
  }
  // A web address is its host name: without scheme, port, path, query, fragment and "www."; an IP address is none.
  const HOST = [String.raw`\\A[a-z][a-z0-9+.-]*://`, String.raw`[/:?#][\\s\\S]*\\z`, String.raw`\\Awww\\.`, String.raw`\\A([\\p{L}\\p{N}]([\\p{L}\\p{M}\\p{N}-]*[\\p{L}\\p{M}\\p{N}])?\\.)+(\\p{L}[\\p{L}\\p{M}]+|xn--[a-z0-9-]*[a-z0-9])\\z`];
  // A name or a reason without a sign to read is told in words, and a reason ends without its full stop.
  const TOLD = [NOT_BLANK, String.raw`[^.\\s]`, String.raw`[.\\s]+\\z`];
  // An ID that begins like one of the CRM's, usable or not.
  const CRM_ID_START = String.raw`\\A\\s*crm:`;
  const search = [...ID, CRM_ID_INSIDE, NOT_BLANK, TRIM, ...HOST, CRM_ID_START, ...TOLD, NOT_BLANK, NOT_BLANK];
  const review = [...ID, String.raw`\\A\\S+\\z`, NOT_BLANK];
  const answer = [...ID, ...TOLD, NOT_BLANK, NOT_BLANK, NOT_BLANK, NOT_BLANK];
  const each = (id, list) => Object.fromEntries(Object.keys(refs[id].output_values).map((title) => [`${id}.${title}`, list]));
  assert.deepEqual(patterns, { ...each("records", search), ...each("review_answer_check", review), ...each("written_records", answer) });
});

test("the programs of one step check their input in the same words and differ only in what they give", () => {
  /** The program without its ending, which must be this one. */
  const before = (id, title, ending) => {
    const program = refs[id].output_values[title];
    assert.ok(program.endsWith(ending), `${id}.${title}`);
    return program.slice(0, -ending.length);
  };
  const review = before("review_answer_check", "targets", "approved | tojson");
  assert.equal(before("review_answer_check", "verdict", 'if approved == [] then "refused" else "approved" end'), review);
  const search = before("records", "leftOut", "$left");
  const written = before("written_records", "accountIds", "$accounts | map(.id)");
  for (const [id, same] of [["records", search], ["written_records", written]]) {
    for (const [title, program] of Object.entries(refs[id].output_values)) assert.ok(program.startsWith(same), `${id}.${title}`);
  }
});

test("the filing, the kept originals and the refusal are calls to the application's passthrough", () => {
  for (const step of [refs.file_companies, refs.file_contacts, refs.gather_review, refs.keep_one_company.$referenced_components.insert_company,
    refs.keep_one_contact.$referenced_components.insert_contact, refs.refuse_review]) {
    assert.deepEqual([step.component_type, step.url, step.http_method], ["ApiNode", "{{CINATRA_BASE_URL}}/api/agents/passthrough", "POST"], step.id);
  }
  // Each kind has its own type and its own table.
  for (const [kind, plural] of [["company", "companies"], ["contact", "contacts"]]) {
    const { tool, input } = refs[`file_${plural}`].data;
    assert.deepEqual([tool, input.extension, input.objectTypeId, input.declaredMime],
      ["artifact_materialize", "@cinatra-ai/crm-artifacts", `@cinatra-ai/crm-artifacts:${kind}`, `application/vnd.cinatra.crm-${kind}+json`]);
    const kept = refs[`keep_one_${kind}`].$referenced_components[`insert_${kind}`].data;
    assert.deepEqual([kept.tool, kept.input.package, kept.input.operation, kept.input.table], ["extension_data", "@cinatra-ai/crm-artifacts", "insert", plural]);
    // What is stored is the row of this item, with the original as it was found.
    assert.deepEqual(kept.input.values, {
      artifact_id: "{# pyagentspec-input-hint: {{ row }} #}{{ row.artifactId }}", artifact_revision_id: "{{ row.representationRevisionId }}",
      source_provider: "{{ row.sourceProvider }}", source_json: "{{ row.original }}",
    });
  }
  assert.deepEqual([refs.refuse_review.data.tool, refs.refuse_review.data.input],
    ["run_refuse", { sentence: "The review did not approve the companies and people, so nothing was written to the CRM." }]);
});

test("the two steps of the model get their inputs, and each branch takes its own answer", () => {
  assert.equal(refs.search.data.user, "Domains: {{ organizationDomains }}\nTitles: {{ titlePatterns }}\nMaximum people per company: {{ maxPersons }}");
  assert.equal(refs.write_records.data.user.split("#}")[1], "Released items: {{ targets | tojson }}\nrecords: {{ records | tojson }}\nlistId: {{ listId }}");
  assert.ok(refs.search.data.system.includes("In people give one object per person Apollo found"));
  assert.ok(refs.write_records.data.system.includes("Never retry or switch tools. Continue after a failure."));
  const branches = Object.values(refs).filter((step) => step.component_type === "BranchingNode");
  assert.deepEqual(Object.fromEntries(branches.map((step) => [step.id, step.mapping])),
    { company_branch: { found: "found" }, people_branch: { found: "found" }, review_answer_branch: { approved: "approved" } });
});

test("the review step reviews the gathered items and needs an approval", () => {
  const { requiresApproval, artifactReview } = refs.review_records.metadata.cinatra;
  assert.deepEqual([requiresApproval, artifactReview], [true, { targetsInput: "reviewTargets" }]);
});

test("the flow lists each step that its connections name, once", () => {
  const named = oas.control_flow_connections.flatMap((c) => [c.from_node.$component_ref, c.to_node.$component_ref]);
  assert.deepEqual(oas.nodes.map((n) => n.$component_ref).sort(), [...new Set(named)].sort());
});

test("each connection leads from an output its step declares to an input its step declares", () => {
  const titles = (list) => (list ?? []).map((entry) => entry.title);
  // The end step gives what it gets; a map step gets the inputs of its flow under their "iterated_" names.
  const gets = (step) => step.component_type === "EndNode" ? titles(step.outputs)
    : step.component_type === "MapNode" ? titles(refs[step.subflow.$component_ref].inputs).map((title) => `iterated_${title}`) : titles(step.inputs);
  for (const part of [oas, refs.save_one_account, refs.save_one_contact, refs.keep_one_company, refs.keep_one_contact]) {
    const steps = part.$referenced_components;
    for (const e of part.data_flow_connections) {
      const [from, to] = [steps[e.source_node.$component_ref], steps[e.destination_node.$component_ref]];
      assert.ok(titles(from.component_type === "StartNode" ? from.inputs : from.outputs).includes(e.source_output), `${from.id} does not declare ${e.source_output}`);
      assert.ok(gets(to).includes(e.destination_input), `${to.id} does not declare ${e.destination_input}`);
    }
  }
});

test("each flow that a map step runs has one call, and these connections and no others", () => {
  const wires = (flow) => [
    flow.control_flow_connections.map((e) => `${e.from_node.$component_ref} > ${e.to_node.$component_ref}`),
    flow.data_flow_connections.map((e) => `${e.source_node.$component_ref}.${e.source_output} > ${e.destination_node.$component_ref}.${e.destination_input}`),
  ];
  const maps = Object.values(refs).filter((step) => step.component_type === "MapNode");
  assert.deepEqual(maps.map((step) => [step.id, step.subflow.$component_ref]).sort(), [
    ["keep_companies", "keep_one_company"], ["keep_contacts", "keep_one_contact"],
    ["save_account_pointers", "save_one_account"], ["save_contact_pointers", "save_one_contact"],
  ]);
  const save = (kind) => [`save_one_${kind}`, `one_${kind}_start`, `save_${kind}_pointer`, `one_${kind}_end`,
    [kind, "agent_run_id"], [`save_${kind}_pointer.objectId > one_${kind}_end.objectId`]];
  const keep = (kind) => [`keep_one_${kind}`, `${kind}_row_start`, `insert_${kind}`, `${kind}_row_end`, ["row", "agent_run_id"], []];
  for (const [name, start, call, end, given, back] of [save("account"), save("contact"), keep("company"), keep("contact")]) {
    const control = [`${start} > ${call}`, `${call} > ${end}`];
    const data = [...given.map((title) => `${start}.${title} > ${call}.${title}`), ...back];
    const each = refs[name];
    assert.equal(each.start_node.$component_ref, start);
    assert.deepEqual(each.nodes.map((n) => n.$component_ref), [start, call, end]);
    assert.deepEqual(Object.entries(each.$referenced_components).map(([id, step]) => [id, step.component_type]),
      [[start, "StartNode"], [call, "ApiNode"], [end, "EndNode"]]);
    assert.deepEqual(wires(each), [control, data]);
  }
});
