import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const steps = flow.$referenced_components;

function extract(step, value) {
  const input = JSON.stringify(value);
  return Object.fromEntries(step.outputs.map(({ title }) =>
    [title, JSON.parse(execFileSync("jq", ["-c", step.output_values[title]], { input, encoding: "utf8" }))]));
}
/** The values a filled template gives: each key of its JSON, and the input it takes. */
const templateOf = (step) => {
  const taken = {};
  const plain = step.template.replace(/\{\{ (\w+) \| tojson(?: \| replace\('`', '\\\\u0060'\))? \}\}/g, (_all, name) => JSON.stringify(name));
  for (const [key, name] of Object.entries(JSON.parse(plain))) taken[key] = name;
  return taken;
};
const known = { domain: "acme.example", name: "Acme", sourceProvider: "crm", original: { id: "crm:p:w:7", name: "Acme Inc", domainName: "https://acme.example" } };
const fresh = { domain: "www.Globex.example/x", name: "Globex", sourceProvider: "apollo", original: { id: "org1", name: "Globex" } };
const person = (i, companyDomain, more = {}) => ({ companyDomain, fullName: "Person " + i, email: i + "@people.example", sourceProvider: "apollo", original: { id: "p" + i }, ...more });
const prepare = (companies, people, more = {}) => extract(steps.records, {
  companies: JSON.stringify(companies), people: JSON.stringify(people), failures: [], domains: ["https://ACME.example/", "globex.example"], limit: 25, ...more,
});
const items = (text) => JSON.parse(text).map((item) => ({ ...item, content: JSON.parse(item.content) }));
const reasons = (list) => list.map(({ name, error }) => `${name}: ${error}`);

test("the search can only read, and only the write step can write to the CRM", () => {
  assert.equal(steps.search.metadata.cinatra.riskClass, "read_only");
  assert.deepEqual(steps.search.metadata.cinatra.tools, ["apollo_administration_get", "apollo_people_search", "crm_account_search"]);
  // Every text of every step and nested flow, the instructions included; the description of a field runs nothing.
  const holders = [];
  const walk = (value, path) => {
    if (typeof value === "string") { if (/crm_\w+_(?:create|update|add|remove|delete)/.test(value)) holders.push(path); return; }
    if (value && typeof value === "object") for (const [key, one] of Object.entries(value)) if (key !== "description") walk(one, [...path, key]);
  };
  walk(flow, []);
  assert.ok(holders.length > 0);
  assert.deepEqual([...new Set(holders.map((path) => path.slice(0, 2).join(".")))], ["$referenced_components.write_records"]);
  const write = steps.write_records.metadata.cinatra;
  assert.equal(write.publishes, true);
  assert.deepEqual(write.publishRows, [{ kind: "artifacts", label: "Companies and people", input: "targets" }]);
  assert.deepEqual(write.tools, ["crm_account_create", "crm_account_update", "crm_contact_create", "crm_list_member_add"]);
});

test("companies and people become items; a person carries the company the flow found, not what the search wrote", () => {
  const found = prepare([fresh, known], [person(1, "globex.example", { companyCrmId: "crm:p:w:9" }), person(2, "https://acme.example")]);
  assert.deepEqual([found.verdict, found.people, found.leftOut], ["found", "found", [{ name: "Person 1", error: "the search result cannot be used", domain: "globex.example", listId: null, contactId: null }]]);
  const clean = prepare([fresh, known], [person(1, "globex.example"), person(2, "https://acme.example")]);
  assert.deepEqual(items(clean.companyItems).map(({ title, recordId, content: c }) => [title, recordId, c.crmId, c.name, c.domain]), [
    ["Acme Inc", "crm:p:w:7", "crm:p:w:7", "Acme Inc", "https://acme.example"], ["Globex", "", null, "Globex", "globex.example"],
  ]);
  assert.deepEqual(items(clean.contactItems).map(({ title, recordId, content: c }) => [title, recordId, c.companyCrmId, c.companyName, c.companyDomain]), [
    ["Person 1", "", null, "Globex", "globex.example"], ["Person 2", "", "crm:p:w:7", "Acme Inc", "https://acme.example"],
  ]);
  assert.deepEqual(clean.contactOriginals.map((o) => JSON.parse(o.original).id), ["p1", "p2"]);
});

test("each value of a found company and person stands in its own field of the item", () => {
  const c = { website: "https://globex.example/start", industry: "Tools", employeeCount: 12, location: "Bern", linkedinUrl: "https://linkedin.com/company/globex", description: "Makes tools", retrievedAt: "2026-12-01" };
  const p = { fullName: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", jobTitle: "CTO", email: "ada@globex.example", phone: "555", linkedinUrl: "https://linkedin.com/in/ada", location: "Basel", retrievedAt: "2026-12-02" };
  const out = prepare([{ ...fresh, ...c }], [person(1, "globex.example", p)], { domains: ["globex.example"] });
  const source = (retrievedAt) => ({ provider: "apollo", id: null, retrievedAt });
  const { retrievedAt: companyAt, ...company } = c;
  const { retrievedAt: personAt, ...one } = p;
  assert.deepEqual(items(out.companyItems)[0].content, { cinatraCrmRecord: 1, kind: "company", crmId: null, name: "Globex", domain: "globex.example", ...company, source: source(companyAt) });
  assert.deepEqual(items(out.contactItems)[0].content, { cinatraCrmRecord: 1, kind: "contact", crmId: null, companyCrmId: null, companyName: "Globex", companyDomain: "globex.example", ...one, source: source(personAt) });
});

test("a company without people is still prepared, and an empty search ends without a review", () => {
  const alone = prepare([known, { domain: "globex.example", sourceProvider: "input", original: { domain: "globex.example" } }], []);
  assert.deepEqual([alone.verdict, alone.people], ["found", "none"]);
  assert.deepEqual(items(alone.companyItems)[1].content.source.provider, null);
  const off = prepare([], [], { failures: [{ name: "apollo", error: "not_connected", domain: null }], domains: [] });
  assert.deepEqual([off.verdict, off.nothing], ["empty", "Apollo is not connected, so nothing was searched. Nothing was written to the CRM."]);
});

test("what cannot be used is left out by name", () => {
  const left = prepare([known], [
    person(1, "other.example"), person(2, "acme.example", { fullName: null, email: null }), person(3, "acme.example", { original: null }),
    person(4, "acme.example", { sourceProvider: "crm", original: { id: "not an id" } }), person(5, "acme.example", { phone: "crm:p:w:1" }),
  ]);
  const why = "the search result cannot be used";
  assert.equal(left.people, "none");
  assert.deepEqual(reasons(left.leftOut), ["globex.example: the search gave no result", `Person 1: its company could not be prepared`, `acme.example: ${why}`, `Person 3: ${why}`, `Person 4: ${why}`, `Person 5: ${why}`]);
});

test("each filed item keeps the original search result of its own record", () => {
  const out = prepare([known, fresh], [person(1, "acme.example"), person(2, "globex.example")]);
  const artifacts = (kind, list) => JSON.parse(list).map(({ title, recordId }, i) => ({ artifactId: kind + i, representationRevisionId: "r-" + kind + i, kind, title, recordId, deduped: false }));
  const companyArtifacts = artifacts("company", out.companyItems);
  const contactArtifacts = artifacts("contact", out.contactItems);
  const kept = extract(steps.filed, { companyArtifacts, contactArtifacts, companyOriginals: out.companyOriginals, contactOriginals: out.contactOriginals });
  const read = (rows) => rows.map((r) => [r.artifactId, r.representationRevisionId, r.sourceProvider, JSON.parse(r.original)]);
  assert.deepEqual(read(kept.companyRows), [["company0", "r-company0", "crm", known.original], ["company1", "r-company1", "apollo", fresh.original]]);
  assert.deepEqual(read(kept.contactRows), [["contact0", "r-contact0", "apollo", { id: "p1" }], ["contact1", "r-contact1", "apollo", { id: "p2" }]]);
  assert.deepEqual(kept.items, [...companyArtifacts, ...contactArtifacts].map(({ artifactId, kind, recordId, title }) => ({ artifactId, kind, recordId, title })));
});

test("a requested domain that is no web address is named, and nothing found for it is prepared", () => {
  const domains = ["acme.example", "n/a", "n.a", "-acme.example", "acme-.example", "acme.example.", "acme.e1", "123", "1.2.3", "ada@acme.example"];
  const bad = domains.slice(1);
  const found = prepare([known, ...bad.map((domain) => ({ ...fresh, domain }))], bad.map((d, i) => person(i, d)), { domains });
  assert.deepEqual(items(found.companyItems).map((i) => i.title), ["Acme Inc"]);
  assert.equal(found.people, "none");
  assert.deepEqual(reasons(found.leftOut).filter((r) => r.endsWith("this is no web address")), bad.map((d) => d + ": this is no web address"));
});

test("the same company is prepared once, the CRM's own record first", () => {
  const once = prepare([{ ...known, sourceProvider: "apollo", original: { id: "o" } }, known], []);
  assert.deepEqual(items(once.companyItems).map((i) => i.recordId), ["crm:p:w:7"]);
});

test("every person Apollo returned becomes a new contact item; the CRM is not asked for people", () => {
  const info = { email: "info@acme.example" };
  const out = prepare([known], [person(1, "acme.example", info), person(2, "acme.example", info)], { domains: ["acme.example"] });
  assert.deepEqual(items(out.contactItems).map((i) => [i.title, i.recordId, i.content.crmId, i.content.companyCrmId]), [["Person 1", "", null, "crm:p:w:7"], ["Person 2", "", null, "crm:p:w:7"]]);
  assert.deepEqual(out.leftOut, []);
  // A row that does not come from Apollo is no person of this search.
  for (const original of [{ id: "crm:p:w:3", accountId: "crm:p:w:7" }, { id: "p3" }]) {
    const other = prepare([known], [person(3, "acme.example", { sourceProvider: original.accountId ? "crm" : "input", original })], { domains: ["acme.example"] });
    assert.deepEqual([other.people, reasons(other.leftOut)], ["none", ["Person 3: the search result cannot be used"]]);
  }
  assert.doesNotMatch(JSON.stringify(flow), /crm_contact_(search|update|find)/);
});

test("the limit per company and the limit of 50 records hold, and who is over them is named", () => {
  const two = prepare([known, fresh], [1, 2, 3].map((i) => person(i, "acme.example")).concat(person(4, "globex.example")), { limit: 2 });
  assert.deepEqual(items(two.contactItems).map((i) => i.title), ["Person 1", "Person 2", "Person 4"]);
  assert.deepEqual(reasons(two.leftOut), ["Person 3: the limit of people for this company is reached"]);
  const sixty = Array.from({ length: 60 }, (_, i) => `c${i}.example`);
  const wide = prepare(sixty.map((domain) => ({ ...fresh, domain, name: domain })), sixty.map((domain, i) => person(i, domain)), { domains: sixty });
  assert.deepEqual([items(wide.companyItems).map((i) => i.title), wide.people], [sixty.slice(0, 50), "none"]);
  assert.deepEqual(wide.leftOut.map((l) => l.name).sort(), [...sixty.slice(50), ...sixty.map((_, i) => "Person " + i)].sort());
  // The same row twice is two entries: the one over the limit is named as well.
  const same = prepare([known], [person(1, "acme.example"), person(1, "acme.example")], { domains: ["acme.example"], limit: 1 });
  assert.deepEqual([items(same.contactItems).length, reasons(same.leftOut)], [1, ["Person 1: the limit of people for this company is reached"]]);
  const domains = ["a", "b", "c"].map((d) => d + ".example");
  const many = prepare(domains.map((domain) => ({ ...fresh, domain, original: { id: domain } })), domains.flatMap((d, c) => Array.from({ length: 30 }, (_, i) => person(c * 100 + i, d))), { domains, limit: 99 });
  assert.equal(items(many.companyItems).length + items(many.contactItems).length, 50);
  const count = (why) => many.leftOut.filter((l) => l.error === why).length;
  const everyone = domains.flatMap((d, c) => Array.from({ length: 30 }, (_, i) => "Person " + (c * 100 + i))).sort();
  assert.deepEqual([...items(many.contactItems).map((i) => i.title), ...many.leftOut.map((l) => l.name)].sort(), everyone);
  assert.deepEqual([count("the limit of people for this company is reached"), count("one review holds at most 50 records")], [15, 28]);
});

const filed = [["a1", "company", "Acme", "crm:p:w:7"], ["a2", "company", "Globex", ""], ["c1", "contact", "Person 1", ""], ["c2", "contact", "Person 2", ""]]
  .map(([artifactId, kind, title, recordId]) => ({ artifactId, kind, title, recordId }));
const targets = filed.map(({ artifactId }) => ({ artifactId, representationRevisionId: "r-" + artifactId }));
const answer = (more = {}, review = {}) => JSON.stringify({ approved: true, review: { envelopeVersion: 1, decision: "approved", targets, ...review }, ...more });
const check = (text, artifacts = filed) => extract(steps.review_answer_check, { answer: text, artifacts });

test("a CRM company counts only with the requested web address, and only when it is the one", () => {
  const cases = [
    ["another address", [{ ...known, original: { ...known.original, domainName: "other.example" } }], "Acme: the CRM record has another web address"],
    ["no address", [{ ...known, original: { ...known.original, domainName: null } }], "Acme: the CRM record has another web address"],
    ["two records", [known, { ...known, original: { ...known.original, id: "crm:p:w:8" } }], "acme.example: the CRM holds more than one company with this web address"],
  ];
  for (const [name, companies, reason] of cases) {
    const out = prepare(companies, [person(1, "acme.example"), person(2, "acme.example")], { domains: ["acme.example"] });
    assert.equal(out.verdict, "empty", name);
    assert.deepEqual(reasons(out.leftOut), [reason, "Person 1: its company could not be prepared", "Person 2: its company could not be prepared"], name);
    for (const part of reasons(out.leftOut)) assert.ok(out.nothing.includes(part.replace(": ", " (") + ")"), out.nothing);
  }
  // One record in two spellings of its ID is one company; one record given for two hosts is taken only for its own.
  assert.equal(prepare([known, { ...known, original: { ...known.original, id: "crm:p:w:%37" } }], [], { domains: ["acme.example"] }).verdict, "found");
  const two = prepare([known, { ...known, domain: "globex.example" }], []);
  assert.deepEqual(items(two.companyItems).map((i) => i.title), ["Acme Inc"]);
  assert.deepEqual(reasons(two.leftOut), ["Acme: the CRM record has another web address"]);
});

test("a second company entry with another name, and a company without a result, are named", () => {
  const second = { ...fresh, domain: "acme.example", name: "Other Ltd" };
  for (const [companies, left] of [[[known, second, second], ["Other Ltd"]], [[{ ...second, name: "Acme" }, second], ["Other Ltd"]], [[known, { ...second, name: "Acme" }], []]]) {
    const out = prepare(companies, [], { domains: ["acme.example"] });
    assert.deepEqual(reasons(out.leftOut), left.map((name) => name + ": another entry with the same web address was taken"));
  }
  const failure = (name, error) => [{ name, error, domain: "globex.example" }];
  for (const [failures, named] of [[failure("apollo-people-search", "no_match"), true], [failure("apollo-people-search", "timeout"), true], [failure("account-search", "timeout"), false]]) {
    const out = prepare([known], [], { failures });
    assert.deepEqual(reasons(out.leftOut), named ? ["globex.example: the search gave no result"] : []);
    assert.deepEqual(out.failures, [...failures.map((f) => ({ ...f, listId: null, contactId: null })), ...out.leftOut]);
  }
});

test("a failure about one person names the person, a failure of a whole search names the company", () => {
  const failures = [
    { name: "Ada", error: "timeout", domain: "acme.example" }, { name: "Bob", error: "no_match", domain: "acme.example" },
    { name: "account-search", error: "timeout", domain: "globex.example" }, { name: "apollo-people-search", error: "no_match", domain: "acme.example" },
  ];
  const told = "Search problems: Ada (timeout); Bob (no_match); globex.example (timeout). Apollo found nobody at: acme.example.";
  const early = prepare([], [], { failures });
  for (const text of [early.nothing, early.refused]) assert.ok(text.endsWith(told), text);
  const end = extract(steps.written_records, { records: [], written: [], failures: [], addedToList: 0, listId: "", released: "[]", searchFailures: failures, leftOut: [] });
  assert.ok(end.summary.endsWith(told), end.summary);
});

test("only Apollo's own failure means that Apollo is off", () => {
  const out = prepare([], [], { domains: ["acme.example"], failures: [{ name: "account-search", error: "not_connected", domain: "acme.example" }] });
  assert.equal(out.nothing, "No company could be prepared for a review. Nothing was written to the CRM. Search problems: acme.example (not_connected).");
  const off = prepare([], [], { domains: ["acme.example"], failures: [{ name: "apollo", error: "not_connected", domain: null }] });
  assert.equal(off.nothing, "Apollo is not connected, so nothing was searched. Nothing was written to the CRM.");
  // Results beside that failure: the failure is told, and what has no result is named.
  const mixed = prepare([known], [], { failures: [{ name: "apollo", error: "not_connected", domain: null }] });
  assert.equal(mixed.refused.split("Left out")[1], " before the review: globex.example (the search gave no result). Search problems: apollo (not_connected).");
});

test("a company whose lookup in the CRM failed is not prepared, also when the search returned it", () => {
  const failures = [{ name: "account-search", error: "more than one matches", domain: "https://www.globex.example/" }];
  for (const row of [fresh, { ...known, domain: "globex.example", original: { ...known.original, domainName: "globex.example" } }]) {
    const out = prepare([known, row], [person(1, "globex.example"), person(2, "acme.example")], { failures });
    assert.deepEqual([items(out.companyItems), items(out.contactItems)].map((list) => list.map((i) => i.title)), [["Acme Inc"], ["Person 2"]]);
    assert.deepEqual(reasons(out.leftOut), [`${row.name}: its lookup in the CRM failed`, "Person 1: its company could not be prepared"]);
  }
});

test("a search answer that cannot be read is told, and the run goes on to its last message", () => {
  const rows = JSON.stringify([known]);
  const why = "the search result could not be read";
  for (const text of ["", "null", "{}", "```json\n[]\n```", "[] and more"]) {
    const none = prepare([], [], { companies: text, domains: ["acme.example"] });
    assert.equal(none.verdict, "empty", text);
    assert.deepEqual(reasons(none.leftOut), [`The list of companies: ${why}`, "acme.example: the search gave no result"], text);
    assert.ok(none.nothing.includes(`The list of companies (${why})`), none.nothing);
    const some = prepare([], [], { companies: rows, people: text, domains: ["acme.example"] });
    assert.deepEqual([some.verdict, some.people, reasons(some.leftOut)], ["found", "none", [`The list of people: ${why}`]], text);
  }
});

test("the people of a company that could not be looked up are named", () => {
  const out = prepare([known], [person(1, "globex.example"), person(2, "acme.example")], { failures: [{ name: "account-search", error: "timeout", domain: "globex.example" }] });
  assert.deepEqual(reasons(out.leftOut), ["Person 1: its company could not be prepared"]);
  assert.ok(steps.search.data.system.includes("leave this company out of companies, still return the people Apollo found there"));
});

test("a run that ends early or without an approval names who was left out, and why", () => {
  const failures = [{ name: "apollo-people-search", error: "no_match", domain: "none.example" }, { name: "account-search", error: "timeout.", domain: "slow.example" }];
  const out = prepare([], [], { failures, domains: ["n/a", "none.example", "slow.example"] });
  const told = "Left out before the review: n/a (this is no web address); none.example (the search gave no result). Search problems: slow.example (timeout). Apollo found nobody at: none.example.";
  assert.equal(out.nothing, "No company could be prepared for a review. Nothing was written to the CRM. " + told);
  assert.equal(out.refused, "The review did not approve the companies and people, so nothing was written to the CRM. " + told);
  assert.equal(out.failures.length, 4);
  // The flow runtime takes no list whose items lack a field.
  for (const one of out.failures) assert.deepEqual(Object.keys(one).sort(), ["contactId", "domain", "error", "listId", "name"]);
  const into = (id) => flow.data_flow_connections.filter((e) => e.destination_node.$component_ref === id).map((e) => `${e.source_node.$component_ref}.${e.source_output}`);
  assert.deepEqual([into("no_company"), into("review_not_approved")], [["records.nothing"], ["records.refused"]]);
});

test("only a complete approval releases the items, companies first", () => {
  const ok = check(answer({}, { targets: [...targets].reverse() }));
  assert.equal(ok.verdict, "approved");
  const released = extract(steps.release_targets, JSON.parse(ok.targets));
  assert.deepEqual(released.targets, targets);
  assert.deepEqual(released.records.map((r) => [r.artifactId, r.kind, r.update]), [["a1", "company", true], ["a2", "company", false], ["c1", "contact", false], ["c2", "contact", false]]);
  // Whatever order they come in: the companies are written first.
  const mixed = extract(steps.release_targets, [...JSON.parse(ok.targets)].reverse());
  assert.deepEqual(mixed.records.map((r) => r.artifactId), ["a2", "a1", "c2", "c1"]);
  assert.deepEqual(mixed.targets.map((t) => t.artifactId), ["a2", "a1", "c2", "c1"]);
  for (const [name, text, artifacts] of [
    ["no JSON", "yes"], ["not approved", answer({ approved: false })], ["another decision", answer({}, { decision: "rejected" })],
    ["one item missing", answer({}, { targets: targets.slice(1) })], ["one item twice", answer({}, { targets: [...targets.slice(1), targets[1]] })],
    ["an unknown item", answer({}, { targets: [...targets.slice(1), { artifactId: "x", representationRevisionId: "r" }] })],
    ["an unknown kind", answer(), filed.map((f, i) => (i ? f : { ...f, kind: "list" }))],
    ["approved is no true", answer({ approved: "yes" })], ["another version of the answer", answer({}, { envelopeVersion: 2 })],
    ["a revision that is no ID", answer({}, { targets: targets.map((t, i) => (i ? t : { ...t, representationRevisionId: "r a1" })) })],
    ["an item with a CRM ID in another form", answer(), filed.map((f, i) => (i ? f : { ...f, recordId: "42" }))],
    ["more than 50 items", ...((many) => [answer({}, { targets: many.map(({ artifactId }) => ({ artifactId, representationRevisionId: "r" })) }), many])(Array.from({ length: 51 }, (_, i) => ({ artifactId: "n" + i, kind: "contact", title: "N", recordId: "" })))],
    ["one CRM record twice", answer(), filed.map((f) => (f.artifactId === "a2" ? { ...f, recordId: "crm:p:w:7" } : f))],
  ]) assert.deepEqual(check(text, artifacts), { verdict: "refused", targets: "[]" }, name);
});

test("the run counts what was saved and names what was not, with the reason; only confirmed records count", () => {
  const records = filed.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: f.recordId !== "" }));
  const failure = (more) => ({ artifactId: null, domain: null, listId: null, contactId: null, ...more });
  const value = {
    records, addedToList: 0, listId: "L", released: JSON.stringify(filed),
    written: [{ artifactId: "a1", id: "crm:p:w:7", name: "Acme" }, { artifactId: "c2", id: "crm:p:w:7", name: "Person 2" }],
    failures: [failure({ artifactId: "c1", name: "Person 1", error: "The company is not in the CRM." }), failure({ name: "Person 2", error: "no such list", listId: "L", contactId: "crm:p:w:7" })],
    searchFailures: [{ name: "apollo-people-search", error: "no_match", domain: "none.example" }], leftOut: [{ name: "Person 9", error: "one review holds at most 50 records", domain: null, listId: null, contactId: null }],
  };
  const end = extract(steps.written_records, value);
  assert.deepEqual([end.accountIds, end.contactIds], [["crm:p:w:7"], ["crm:p:w:7"]]);
  assert.deepEqual(end.crmContacts, [{ id: "7", name: "Person 2", provider: "p", workspace: "w" }]);
  assert.equal(end.failures.length, 5);
  for (const one of end.failures) assert.deepEqual(Object.keys(one).sort(), ["contactId", "domain", "error", "listId", "name"]);
  assert.equal(end.summary, [
    "Saved to the CRM: 1 company and 1 person.", "Added to the CRM list: 0 people.",
    "Not saved or not certain: Globex (the CRM did not confirm the write); Person 1 (The company is not in the CRM).", "Not added to the list: Person 2 (no such list).",
    "Left out before the review: Person 9 (one review holds at most 50 records).", "Apollo found nobody at: none.example.",
  ].join(" "));
  // An answer that names an item of no release changes nothing for the others: it is told, and it counts as nothing.
  const strange = [{ artifactId: "x", id: "crm:p:w:8", name: "X" }, { artifactId: "y", id: "crm:p:w:9", name: " " }];
  const odd = extract(steps.written_records, { ...value, written: [strange[0], ...value.written, strange[1]], failures: [...value.failures, failure({ artifactId: "z", name: "Z", error: "timeout" })] });
  const { summary, failures, ...rest } = end;
  assert.deepEqual({ ...odd, summary: "", failures: [] }, { ...rest, summary: "", failures: [] });
  const why = "it may be saved, so check it in the CRM: the answer names no released item";
  assert.equal(odd.summary, summary.replace("(The company is not in the CRM).", `(The company is not in the CRM); X (${why}); A record without a name (${why}); Z (timeout).`));
  assert.equal(odd.failures.length, failures.length + 3);
  // A failure without a name or a reason is told in words.
  const blank = extract(steps.written_records, { ...value, failures: [failure({ artifactId: "z", name: " ", error: "timeout" }), failure({ artifactId: "c1", name: "", error: " " }), failure({ name: "", error: "...", listId: "L" })], searchFailures: [{ name: "", error: "", domain: null }] });
  for (const words of ["Person 1 (no reason given); A record without a name (timeout).", "Not added to the list: A record without a name (no reason given).", "Search problems: A record without a name (no reason given)."]) assert.ok(blank.summary.includes(words), blank.summary);
  for (const one of blank.failures) assert.ok(one.name.trim() && one.error.trim(), JSON.stringify(one));
  const only = extract(steps.written_records, { ...value, written: strange, failures: [] });
  assert.deepEqual([only.accountIds, only.contactIds, only.crmAccounts, only.crmContacts], [[], [], [], []]);
});

test("a failed write and a failed list entry are told apart", () => {
  const records = filed.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: false }));
  const released = JSON.stringify(filed.map((f) => ({ ...f, recordId: "" })));
  const all = records.map((r, i) => ({ artifactId: r.artifactId, id: "crm:p:w:" + (i + 1), name: r.name }));
  const run = (more) => extract(steps.written_records, { records, written: all, failures: [], addedToList: 0, listId: "", released, searchFailures: [], leftOut: [], ...more });
  const failure = (more) => ({ artifactId: null, domain: null, listId: null, contactId: null, ...more });
  // A write that failed, told without its item.
  for (const listId of ["", " ", "L"]) {
    const out = run({ listId, written: all.filter((w) => w.artifactId !== "a2"), failures: [{ name: "Globex", error: "duplicate" }] });
    assert.ok(out.summary.startsWith("Saved to the CRM: 1 company and 2 people."), out.summary);
    assert.ok(out.summary.endsWith("Not saved or not certain: Globex (duplicate)."), out.summary);
    assert.equal(out.summary.includes("CRM list"), listId === "L");
  }
  // Without a list there is no list entry, also when every write is confirmed.
  for (const listId of ["", " "]) {
    const none = run({ listId, failures: [{ name: "Person 2", error: "unknown" }] });
    assert.equal(none.summary, "Saved to the CRM: 2 companies and 2 people. Not saved or not certain: Person 2 (unknown).");
  }
  // A list entry that failed, told with the item of the person: the person stays saved.
  const listed = run({ listId: "L", addedToList: 2, failures: [failure({ artifactId: "c2", name: "Person 2", error: "no such list", listId: "L", contactId: "crm:p:w:4" })] });
  assert.deepEqual([listed.contactIds, listed.crmContacts.length, listed.addedToList], [["crm:p:w:3", "crm:p:w:4"], 2, 1]);
  assert.equal(listed.summary, "Saved to the CRM: 2 companies and 2 people. Added to the CRM list: 1 person. Not added to the list: Person 2 (no such list).");
  // Another contact ID proves nothing: the write is in doubt.
  const doubt = run({ listId: "L", failures: [failure({ artifactId: "c2", name: "Person 2", error: "timeout", contactId: "crm:p:w:9" })] });
  assert.deepEqual(doubt.contactIds, ["crm:p:w:3"]);
  assert.ok(doubt.summary.endsWith("Not saved or not certain: Person 2 (it may be saved, so check it in the CRM: timeout)."), doubt.summary);
});

test("the steps between the programs hand each value on under its own name", () => {
  const same = (...names) => Object.fromEntries(names.map((name) => [name, name]));
  assert.deepEqual(templateOf(steps.record_input), { ...same("companies", "people", "failures"), domains: "organizationDomains", limit: "maxPersons" });
  assert.deepEqual(templateOf(steps.filed_input), same("companyArtifacts", "contactArtifacts", "companyOriginals", "contactOriginals"));
  assert.deepEqual(templateOf(steps.review_answer_wrap), { answer: "reviewDecision", artifacts: "artifacts" });
  assert.deepEqual(templateOf(steps.written_input), same("records", "written", "failures", "addedToList", "listId", "released", "searchFailures", "leftOut"));
  for (const id of ["no_company", "review_not_approved", "prospecting_summary"]) assert.equal(steps[id].message, "{{ text }}", id);
  const { input } = steps.gather_review.data;
  assert.equal(input.reviewTargets.split("#}")[1], "{{ (companyTargets ~ contactTargets) | replace('][', ',') }}");
  for (const id of ["file_companies", "file_contacts"]) {
    const { content, memberContentField, memberTitleField, memberEchoFields } = steps[id].data.input;
    assert.deepEqual([content, memberContentField, memberTitleField, memberEchoFields], ["{{ content }}", "content", "title", ["kind", "recordId", "title"]], id);
  }
});

test("the model's own count and a doubtful confirmation are not taken as saved", () => {
  const records = filed.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: false }));
  const failure = (more) => ({ artifactId: null, domain: null, listId: null, contactId: null, ...more });
  const run = (more) => extract(steps.written_records, { records, written: [], failures: [], addedToList: 0, listId: "L", released: JSON.stringify(filed.map((f) => ({ ...f, recordId: "" }))), searchFailures: [], leftOut: [], ...more });
  const saved = [{ artifactId: "c1", id: "crm:p:w:1", name: "Person 1" }, { artifactId: "c2", id: "crm:p:w:2", name: "Person 2" }];
  for (const [more, count] of [
    [{ addedToList: 5, written: saved }, 2], [{ addedToList: 1, written: saved }, 1], [{ addedToList: 3 }, 0], [{ addedToList: -1, written: saved }, 0], [{ addedToList: 2, written: saved, listId: "" }, 0],
    [{ addedToList: 2, written: saved, failures: [failure({ name: "Person 2", error: "no such list", contactId: "crm:p:w:2" })] }, 1],
    [{ addedToList: 1, written: [saved[0], { ...saved[1], id: "42" }], failures: [failure({ name: "Person 2", error: "no such contact", contactId: "42" })] }, 1],
    [{ addedToList: 2, written: saved, failures: [failure({ name: "Person 2", error: "no such list" })] }, 1],
  ]) assert.equal(run(more).addedToList, count, JSON.stringify(more));
  assert.ok(run({ addedToList: 5, written: saved.slice(0, 1) }).summary.includes("Added to the CRM list: 1 person."));
  const doubt = run({ written: [{ artifactId: "a1", id: "42", name: "Acme" }, { artifactId: "c1", id: "crm:p:w:1", name: "Person 1" }, saved[1]], failures: [failure({ artifactId: "c1", name: "Person 1", error: "timeout" })] });
  assert.deepEqual([doubt.accountIds, doubt.contactIds], [[], ["crm:p:w:2"]]);
  assert.ok(doubt.summary.includes("Not saved or not certain: Acme (it may be saved, so check it in the CRM: the confirmation does not fit this record); Globex (the CRM did not confirm the write); Person 1 (it may be saved, so check it in the CRM: timeout)."), doubt.summary);
});

test("a confirmation counts only for the record that was released", () => {
  const records = filed.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: f.recordId !== "" }));
  const run = (...written) => {
    const out = extract(steps.written_records, { records, written: written.map(([artifactId, id]) => ({ artifactId, id, name: "N" })), failures: [], addedToList: 0, listId: "", released: JSON.stringify(filed), searchFailures: [], leftOut: [] });
    return [out.accountIds, out.contactIds, out.failures.filter((f) => f.error.startsWith("it may be saved")).map((f) => f.name)];
  };
  assert.deepEqual(run(["a1", "crm:p:w:%37"], ["a2", "crm:p:w:9"], ["c2", "crm:p:w:7"]), [["crm:p:w:%37", "crm:p:w:9"], ["crm:p:w:7"], []]);
  for (const [name, written, doubtful] of [
    ["an update answered with another record", [["a1", "crm:p:w:8"]], ["Acme"]],
    ["an update answered from another workspace", [["a1", "crm:p:v:7"]], ["Acme"]],
    ["a new record with the ID of a known one", [["a2", "crm:p:w:7"]], ["Globex"]],
    ["one item confirmed with two IDs", [["c1", "crm:p:w:1"], ["c1", "crm:p:w:2"]], ["Person 1"]],
  ]) assert.deepEqual(run(...written), [[], [], doubtful], name);
});

test("the instructions of the write step ask for the item and its revision only, companies first, one call each", () => {
  const { system } = steps.write_records.data;
  for (const words of ["every company comes before the first person", 'Pass only {"artifactId": target.artifactId, "representationRevisionId": target.representationRevisionId}', "Never retry", "exactly one call per item", "For kind company use crm_account_update when update is true and crm_account_create otherwise", "For kind contact use crm_contact_create", "once for each contact that was written"]) assert.ok(system.includes(words), words);
});

test("the instructions of the search step ask for web addresses only and match a company by its web address", () => {
  const { system } = steps.search.data;
  for (const words of ["Skip an entry that is no web address with a domain name", "match only by domain", "When more than one matches, or the search fails, leave this company out of companies", "Do not look anyone up in the CRM", "Never call a tool that writes"]) assert.ok(system.includes(words), words);
});

test("the flow and both model steps name the same provider and no model version", () => {
  const stated = [flow.metadata.cinatra.llm, steps.search.data.cinatra_llm, steps.write_records.data.cinatra_llm];
  for (const one of stated) assert.deepEqual(one, stated[0]);
  assert.deepEqual(Object.keys(stated[0]), ["preferredProvider"]);
});
