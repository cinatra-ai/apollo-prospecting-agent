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
  companies: JSON.stringify(companies), people: JSON.stringify(people), failures: [], ...more,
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
  assert.equal(write.riskClass, "write");
  assert.deepEqual(write.publishRows, [{ kind: "artifacts", label: "Companies and people", input: "targets" }]);
  assert.deepEqual(write.tools, ["crm_account_create", "crm_account_update", "crm_contact_create", "crm_list_member_add"]);
});

test("companies and people become items; a person carries the company of its web address", () => {
  const out = prepare([known, fresh], [person(1, "globex.example", { companyCrmId: "crm:p:w:9" }), person(2, "https://ACME.example/about")]);
  assert.deepEqual([out.verdict, out.people, out.leftOut, out.failures], ["found", "found", [], []]);
  assert.deepEqual(items(out.companyItems).map(({ title, recordId, content: c }) => [title, recordId, c.crmId, c.name, c.domain]), [
    ["Acme Inc", "crm:p:w:7", "crm:p:w:7", "Acme Inc", "https://acme.example"], ["Globex", "", null, "Globex", "globex.example"],
  ]);
  assert.deepEqual(items(out.contactItems).map(({ title, recordId, content: c }) => [title, recordId, c.crmId, c.companyCrmId, c.companyName, c.companyDomain]), [
    ["Person 1", "", null, null, "Globex", "globex.example"], ["Person 2", "", null, "crm:p:w:7", "Acme Inc", "https://acme.example"],
  ]);
  assert.deepEqual(out.contactOriginals.map((o) => JSON.parse(o.original).id), ["p1", "p2"]);
  // The item says where its values come from; what a person gave has no source.
  const given = apollo({ domain: "given.example", sourceProvider: "input", original: {} });
  assert.deepEqual(items(prepare([known, fresh, given], []).companyItems).map((i) => i.content.source.provider), ["crm", "apollo", null]);
  // A company without people is prepared as well.
  assert.deepEqual([prepare([known], []).verdict, prepare([known], []).people], ["found", "none"]);
  // The title of a person: the full name, else first and last name, else the email address.
  const titles = [{}, { fullName: null, firstName: "Ada", lastName: "Lovelace" }, { fullName: " ", firstName: "Ada" }, { fullName: null }].map((more, i) => person(i, "acme.example", more));
  assert.deepEqual(items(prepare([known], titles).contactItems).map((i) => i.title), ["Person 0", "Ada Lovelace", "Ada", "3@people.example"]);
});

test("each value of a found company and person stands in its own field of the item", () => {
  const c = { website: "https://globex.example/start", industry: "Tools", employeeCount: 12, location: "Bern", linkedinUrl: "https://linkedin.com/company/globex", description: "Makes tools", retrievedAt: "2026-12-01" };
  const p = { fullName: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", jobTitle: "CTO", email: "ada@globex.example", phone: "555", linkedinUrl: "https://linkedin.com/in/ada", location: "Basel", retrievedAt: "2026-12-02" };
  const out = prepare([{ ...fresh, ...c }], [person(1, "globex.example", p)]);
  const source = (retrievedAt) => ({ provider: "apollo", id: null, retrievedAt });
  const { retrievedAt: companyAt, ...company } = c;
  const { retrievedAt: personAt, ...one } = p;
  assert.deepEqual(items(out.companyItems)[0].content, { cinatraCrmRecord: 1, kind: "company", crmId: null, name: "Globex", domain: "globex.example", ...company, source: source(companyAt) });
  assert.deepEqual(items(out.contactItems)[0].content, { cinatraCrmRecord: 1, kind: "contact", crmId: null, companyCrmId: null, companyName: "Globex", companyDomain: "globex.example", ...one, source: source(personAt) });
});

const row = (id, more = {}, original = {}) => ({ ...known, ...more, original: { id, name: "Acme Inc", domainName: "acme.example", ...original } });
const apollo = (more = {}) => ({ domain: "acme.example", name: "Acme New", sourceProvider: "apollo", original: { id: "o1" }, ...more });

test("a company that shares its web address or its CRM ID with another row is not prepared, and neither is the other", () => {
  const one = row("crm:p:w:7");
  const [acme, neu] = ["Acme Inc: not prepared", "Acme New: not prepared"];
  for (const [name, rows, told] of [
    ["the same row twice", [one, one], [acme, acme]],
    ["the same record with another industry beside it", [one, row("crm:p:w:7", { industry: "Tools" })], [acme, acme]],
    ["two CRM rows at one address", [one, row("crm:p:w:8")], [acme, acme]],
    ["two CRM rows at one address in two forms", [one, row("crm:p:w:8", { domain: "https://www.ACME.example/about" }, { domainName: "http://acme.example:80" })], [acme, acme]],
    ["a second CRM row with a malformed ID", [one, row("crm:p:w")], [acme, acme]],
    ["a second CRM row without an ID", [one, row(null)], [acme, acme]],
    ["a second CRM row without its record", [one, { ...one, original: null }], [acme, "Acme: not prepared"]],
    ["a second CRM row whose record has another address", [one, row("crm:p:w:8", {}, { domainName: "other.example" })], [acme, acme]],
    ["a second CRM row filed under another address", [one, row("crm:p:w:8", { domain: "other.example" })], [acme, acme]],
    ["a second CRM row filed under no address", [one, row("crm:p:w:8", { domain: null })], [acme, acme]],
    ["the same ID at another address", [one, row("crm:p:w:7", { domain: "other.example" }, { domainName: "other.example" })], [acme, acme]],
    ["the same ID in another spelling, without an address", [one, row("crm:p:w:%37", { domain: null }, { domainName: null })], [acme, acme]],
    ["the same ID in a row that is called a new company", [one, apollo({ domain: "other.example", original: { id: "crm:p:w:7" } })], [acme, neu]],
    ["a new company at the same address", [one, apollo()], [acme, neu]],
    ["two new companies at one address", [apollo(), apollo({ original: { id: "o2" } })], [neu, neu]],
    ["three rows at one address", [one, apollo(), row("crm:p:w")], [acme, acme, neu]],
  ]) for (const companies of [rows, [...rows].reverse()]) {
    const out = prepare([...companies, fresh], [person(1, "acme.example"), person(2, "globex.example")]);
    // The other company of the answer and its person stay.
    assert.deepEqual([items(out.companyItems), items(out.contactItems)].map((list) => list.map((i) => i.title)), [["Globex"], ["Person 2"]], name);
    assert.deepEqual(reasons(out.leftOut).sort(), [...told, "Person 1: not prepared"].sort(), name);
  }
});

test("a company row that cannot be used by itself is left out by name, and the others stay", () => {
  const acme = "Acme Inc: not prepared";
  const nameless = "A company without a name: not prepared";
  for (const [name, bad, told] of [
    ["no row", 7, nameless], ["an empty row", {}, nameless], ["no address", apollo({ domain: null }), "Acme New: not prepared"],
    ["an address that is none", apollo({ domain: "n/a", name: null }), "n/a: not prepared"], ["an IP address", apollo({ domain: "1.2.3" }), "Acme New: not prepared"],
    ["an address in another script", apollo({ domain: "m\u00fcnchen.example" }), "Acme New: not prepared"], ["one word", apollo({ domain: "localhost" }), "Acme New: not prepared"],
    ["an address with a user name", apollo({ domain: "ada@acme.example" }), "Acme New: not prepared"], ["another scheme", apollo({ domain: "ftp://acme.example" }), "Acme New: not prepared"],
    ["a malformed CRM ID", row("crm:p:w"), acme], ["a bare CRM ID", row("7"), acme], ["a CRM ID that is no text", row(7), acme],
    ["a CRM row without an address in the CRM", row("crm:p:w:7", {}, { domainName: null }), acme], ["a CRM row with another address in the CRM", row("crm:p:w:7", {}, { domainName: "other.example" }), acme],
    ...[null, "", "n/a", 7, "m\u00fcnchen.example"].map((domain) => [`a CRM row that names ${domain}, with a readable address in the CRM`, row("crm:p:w:7", { domain }), acme]),
    ["a new company that names no address, with one in its record", apollo({ domain: null, original: { id: "o1", domainName: "acme.example" } }), "Acme New: not prepared"],
    ["no original record", apollo({ original: null }), "Acme New: not prepared"], ["an original record that is text", apollo({ original: "o1" }), "Acme New: not prepared"],
    ["an unknown source", apollo({ sourceProvider: "web" }), "Acme New: not prepared"],
    ["a CRM row that is called a new company", apollo({ original: { id: "crm:p:w:8" } }), "Acme New: not prepared"], ["a malformed one that is called so", apollo({ original: { id: " CRM:8" } }), "Acme New: not prepared"],
  ]) {
    const out = prepare([bad, fresh], [person(1, "acme.example"), person(2, "globex.example")]);
    assert.deepEqual([items(out.companyItems), items(out.contactItems)].map((list) => list.map((i) => i.title)), [["Globex"], ["Person 2"]], name);
    assert.deepEqual(reasons(out.leftOut), [told, "Person 1: not prepared"], name);
  }
  assert.deepEqual(items(prepare([apollo({ domain: "www.org" }), apollo({ domain: "http://WWW.a-b.co.uk:80/x?y#z", sourceProvider: "input", original: {} })], []).companyItems).map((i) => i.content.domain), ["www.org", "a-b.co.uk"]);
});

test("a company whose lookup in the CRM failed is not prepared; when the search names no address for it, no company is", () => {
  const run = (...domains) => prepare([known, fresh], [person(1, "globex.example"), person(2, "acme.example")], { failures: domains.map((domain) => ({ name: "account-search", error: "timeout", domain })) });
  for (const domain of ["globex.example", "https://www.GLOBEX.example/x"]) {
    const out = run(domain);
    assert.deepEqual([items(out.companyItems), items(out.contactItems)].map((list) => list.map((i) => i.title)), [["Acme Inc"], ["Person 2"]]);
    assert.deepEqual(reasons(out.failures), ["account-search: timeout", "Globex: not prepared", "Person 1: not prepared"]);
  }
  const lost = "A lookup in the CRM failed and the search names no readable web address for it, so no company was prepared. Nothing was written to the CRM. Left out before the review: Acme Inc (not prepared); Globex (not prepared); ";
  for (const domain of [undefined, null, "", "n/a"]) {
    const out = run(domain);
    assert.equal(out.verdict, "empty", String(domain));
    assert.ok(out.nothing.startsWith(lost), out.nothing);
  }
  // A failed lookup of a company that is not in the answer, and a failed search for people, change nothing.
  assert.deepEqual([run("other.example").leftOut, prepare([known], [], { failures: [{ name: "apollo-people-search", error: "timeout" }] }).verdict], [[], "found"]);
});

test("a person that cannot be prepared is left out by name", () => {
  const out = prepare([known], [
    person(1, "other.example"), person(2, null), person(3, "acme.example", { original: null }), person(4, "acme.example", { sourceProvider: "crm", original: { id: "crm:p:w:4" } }),
    person(5, "acme.example", { fullName: null, email: null }), 7, person(6, "acme.example"), person(6, "acme.example"),
  ]);
  // Two entries for one person are two items: nobody is looked up or compared.
  assert.deepEqual(items(out.contactItems).map((i) => i.title), ["Person 6", "Person 6"]);
  assert.deepEqual(reasons(out.leftOut), ["Person 1", "Person 2", "Person 3", "Person 4", "A person without a name", "A person without a name"].map((name) => name + ": not prepared"));
  assert.doesNotMatch(JSON.stringify(flow), /crm_contact_(search|update|find)/);
});

test("one review holds at most 50 records, companies first, and who is over the limit is named", () => {
  const why = "one review holds at most 50 records";
  const many = (n) => Array.from({ length: n }, (_, i) => apollo({ domain: `c${i}.example`, name: "C" + i }));
  const wide = prepare(many(52), [person(1, "c0.example"), person(2, "c51.example")]);
  assert.deepEqual([items(wide.companyItems).map((i) => i.title), wide.people], [many(50).map((c) => c.name), "none"]);
  assert.deepEqual(reasons(wide.leftOut).sort(), ["C50: " + why, "C51: " + why, "Person 1: " + why, "Person 2: not prepared"]);
  const deep = prepare(many(2), Array.from({ length: 50 }, (_, i) => person(i, "c1.example")));
  assert.deepEqual([items(deep.companyItems).length, items(deep.contactItems).length, deep.contactOriginals.length, reasons(deep.leftOut)], [2, 48, 48, ["Person 48: " + why, "Person 49: " + why]]);
});

test("the message of a run that ends early says what the search reported and does not guess why", () => {
  const [unread, none, nothing] = ["The answer of the search could not be read.", "No company could be prepared for a review.", " Nothing was written to the CRM."];
  const off = { name: "apollo", error: "not_connected", domain: null };
  const told = " Reported by the search: apollo (not_connected).";
  const failed = [{ name: "search", error: "its answer could not be read", domain: null, listId: null, contactId: null }];
  for (const text of ["", "null", "{}", "7", "```json\n[]\n```", "[] and more"]) for (const more of [{ companies: text }, { people: text }]) {
    const out = prepare([known], [person(1, "acme.example")], { ...more, failures: [off] });
    assert.deepEqual([out.verdict, out.people, out.nothing], ["empty", "none", unread + nothing + told], text);
    assert.deepEqual(out.failures, [{ ...off, listId: null, contactId: null }, ...failed], text);
  }
  assert.equal(prepare([], [], { failures: [off] }).nothing, none + nothing + told);
  assert.equal(prepare([], []).nothing, none + nothing);
  const failures = [{ name: "apollo-people-search", error: "no_match", domain: "globex.example" }, { name: "n/a", error: "this is no web address", domain: null }];
  const out = prepare([row("crm:p:w")], [], { failures });
  const all = " Left out before the review: Acme Inc (not prepared). Reported by the search: apollo-people-search globex.example (no_match); n/a (this is no web address).";
  assert.equal(out.nothing, none + nothing + all);
  assert.equal(out.refused, "The review did not approve the companies and people, so nothing was written to the CRM." + all);
  // The flow runtime takes no list whose items lack a field.
  for (const one of out.failures) assert.deepEqual(Object.keys(one).sort(), ["contactId", "domain", "error", "listId", "name"]);
  const into = (id) => flow.data_flow_connections.filter((e) => e.destination_node.$component_ref === id).map((e) => `${e.source_node.$component_ref}.${e.source_output}`);
  assert.deepEqual([into("no_company"), into("review_not_approved"), into("prospecting_summary")], [["records.nothing"], ["records.refused"], ["written_records.summary"]]);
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

const filed = [["a1", "company", "Acme", "crm:p:w:7"], ["a2", "company", "Globex", ""], ["c1", "contact", "Person 1", ""], ["c2", "contact", "Person 2", ""]]
  .map(([artifactId, kind, title, recordId]) => ({ artifactId, kind, title, recordId }));
const targets = filed.map(({ artifactId }) => ({ artifactId, representationRevisionId: "r-" + artifactId }));
/** The one answer of the application: `targets` names the item of the decision that is sent, `artifacts` the decision on every item. */
const reviewed = targets.map((target) => ({ ...target, decision: "approved", comment: null }));
const answer = (more = {}, review = {}) => JSON.stringify({
  approved: true, review: { envelopeVersion: 1, decision: "approved", reviewTaskId: "wayflow-task", comment: null, targets: targets.slice(-1), artifacts: reviewed, ...review }, ...more,
});
const check = (text, artifacts = filed) => extract(steps.review_answer_check, { answer: text, artifacts });

test("only a complete approval releases the items, companies first", () => {
  // Whichever item the sent decision names, and whatever a person noted: every item is approved.
  for (const target of targets) assert.equal(check(answer({}, { targets: [target], artifacts: reviewed.map((r) => ({ ...r, comment: "Good" })) })).verdict, "approved");
  // The revision comes from the decisions on the items.
  const ok = check(answer({}, { targets: [{ ...targets[3], representationRevisionId: "older" }], artifacts: [...reviewed].reverse() }));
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
    ["one item missing", answer({}, { artifacts: reviewed.slice(1) })], ["one item twice", answer({}, { artifacts: [...reviewed.slice(1), reviewed[1]] })],
    ["every item and one of them again", answer({}, { artifacts: [...reviewed, reviewed[3]] })],
    ["one item approved and also not approved", answer({}, { artifacts: [...reviewed, { ...reviewed[1], decision: "not_approved" }] })],
    ["every item and an unknown one", answer({}, { artifacts: [...reviewed, { ...reviewed[0], artifactId: "x" }] })],
    ["one filed item twice", answer({}, { artifacts: [...reviewed, reviewed[3]] }), [...filed, filed[3]]],
    ["an unknown item", answer({}, { artifacts: [...reviewed.slice(1), { ...reviewed[0], artifactId: "x" }] })],
    ...["not_approved", "waived", "later", null].flatMap((decision) => filed.map(({ title }, at) =>
      [`${title} is ${decision}`, answer({}, { artifacts: reviewed.map((r, i) => (i === at ? { ...r, decision } : r)) })])),
    ["the decisions on the items are missing", answer({}, { targets, artifacts: undefined })], ["no decision on any item", answer({}, { targets, artifacts: [] })],
    ["the items without their decisions", answer({}, { targets, artifacts: targets })],
    ["an unknown kind", answer(), filed.map((f, i) => (i ? f : { ...f, kind: "list" }))],
    ["approved is no true", answer({ approved: "yes" })], ["another version of the answer", answer({}, { envelopeVersion: 2 })],
    ["a revision that is no ID", answer({}, { artifacts: reviewed.map((r, i) => (i ? r : { ...r, representationRevisionId: "r a1" })) })],
    ["an item with a CRM ID in another form", answer(), filed.map((f, i) => (i ? f : { ...f, recordId: "42" }))],
    ["more than 50 items", ...((many) => [answer({}, { artifacts: many.map(({ artifactId }) => ({ ...reviewed[0], artifactId })) }), many])(Array.from({ length: 51 }, (_, i) => ({ artifactId: "n" + i, kind: "contact", title: "N", recordId: "" })))],
    ["one CRM record twice", answer(), filed.map((f) => (f.artifactId === "a2" ? { ...f, recordId: "crm:p:w:7" } : f))],
  ]) assert.deepEqual(check(text, artifacts), { verdict: "refused", targets: "[]" }, name);
  // 50 items is what one review step can hold; the revision a person approved is the one that is released.
  const full = Array.from({ length: 50 }, (_, i) => ({ artifactId: "n" + i, kind: "contact", title: "N", recordId: "" }));
  assert.deepEqual(JSON.parse(check(answer({}, { artifacts: full.map(({ artifactId }) => ({ ...reviewed[0], artifactId, representationRevisionId: "remade-" + artifactId })) }), full).targets)
    .map((t) => t.representationRevisionId), full.map(({ artifactId }) => "remade-" + artifactId));
});

const confirmed = (rows, more = {}, files = filed) => extract(steps.written_records, {
  records: files.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: f.recordId !== "" })), written: rows.map(([artifactId, id, name = "N"]) => ({ artifactId, id, name })),
  listed: [], failures: [], listId: "", released: JSON.stringify(files), searchFailures: [], leftOut: [], ...more,
});
const failure = (name, error) => ({ name, error, domain: null, listId: null, contactId: null });
const everyone = [["a1", "crm:p:w:7", "Acme"], ["a2", "crm:p:w:2", "Globex"], ["c1", "crm:p:w:3", "Person 1"], ["c2", "crm:p:w:4", "Person 2"]];

test("the last message says what the CRM confirmed, names the rest as not certain, and prints what was reported", () => {
  const out = confirmed([everyone[0], everyone[3]], {
    listed: ["c2"], listId: "L", failures: [failure("Person 1", "The company is not in the CRM.")],
    leftOut: [failure("Person 9", "not prepared")], searchFailures: [{ ...failure("apollo-people-search", "no_match"), domain: "none.example" }],
  });
  assert.equal(out.summary, [
    "Saved to the CRM: 1 company and 1 person.", "Added to the CRM list: 1 person.", "Not certain, so check in the CRM: Globex; Person 1.",
    "Reported by the write: Person 1 (The company is not in the CRM.).", "Left out before the review: Person 9 (not prepared).", "Reported by the search: apollo-people-search none.example (no_match).",
  ].join(" "));
  assert.deepEqual([out.accountIds, out.contactIds, out.addedToList], [["crm:p:w:7"], ["crm:p:w:4"], 1]);
  assert.deepEqual([out.crmAccounts, out.crmContacts], [[{ id: "7", name: "Acme", provider: "p", workspace: "w" }], [{ id: "4", name: "Person 2", provider: "p", workspace: "w" }]]);
  assert.deepEqual(reasons(out.failures), ["apollo-people-search: no_match", "Person 9: not prepared", "Person 1: The company is not in the CRM.", ...["Globex", "Person 1"].map((name) => name + ": the CRM did not confirm it, so check it there")]);
  for (const one of out.failures) assert.deepEqual(Object.keys(one).sort(), ["contactId", "domain", "error", "listId", "name"]);
  assert.equal(confirmed(everyone).summary, "Saved to the CRM: 2 companies and 2 people.");
  assert.equal(confirmed([]).summary, "Saved to the CRM: 0 companies and 0 people. Not certain, so check in the CRM: Acme; Globex; Person 1; Person 2.");
});

test("a confirmation counts only when it is the one of its record and its ID stands nowhere else in the answer", () => {
  const [acme, globex, first, second] = everyone;
  const names = { a1: "Acme", a2: "Globex", c1: "Person 1", c2: "Person 2" };
  for (const [name, rows, open] of [
    ["all of them", everyone, []],
    ["an update with its ID in another spelling", [["a1", "crm:p:w:%37"], globex, first, second], []],
    ["an update answered with another record", [["a1", "crm:p:w:8"], globex, first, second], ["a1"]],
    ["an update answered from another workspace", [["a1", "crm:p:v:7"], globex, first, second], ["a1"]],
    ["a new record with the ID of a known one", [globex, first, ["c2", "crm:p:w:7"]], ["a1", "c2"]],
    ["one item confirmed with two IDs", [acme, globex, first, second, ["c2", "crm:p:w:5"]], ["c2"]],
    ["one item confirmed twice", [acme, globex, first, second, second], ["c2"]],
    ["two people with one ID", [acme, globex, first, ["c2", "crm:p:w:3"]], ["c1", "c2"]],
    ["two people with one ID, one with a second", [acme, globex, first, ["c2", "crm:p:w:%33"], ["c2", "crm:p:w:5"]], ["c1", "c2"]],
    ["two people with one ID, one with a malformed second", [acme, globex, first, ["c2", "crm:p:w:3"], ["c2", "5"]], ["c1", "c2"]],
    ["an ID that an item of no release holds as well", [...everyone, ["x", "crm:p:w:3"]], ["c1"]],
    ["another ID of an item of no release", [...everyone, ["x", "crm:p:w:5"]], []],
    ["an ID that cannot be decoded", [["a1", "crm:p:w:%ED%A0%80"], globex, ["c1", "crm:p:w:%F5%80%80%80"], second], ["a1", "c1"]],
    ["an ID in another form", [["a1", "7"], ["a2", ""], ["c1", "crm:p:w"], second], ["a1", "a2", "c1"]],
  ]) for (const written of [rows, [...rows].reverse()]) {
    const out = confirmed(written);
    const saved = Object.keys(names).filter((id) => !open.includes(id));
    assert.deepEqual([out.accountIds.length, out.crmAccounts.length], Array(2).fill(saved.filter((id) => id.startsWith("a")).length), name);
    assert.deepEqual([out.contactIds.length, out.crmContacts.length], Array(2).fill(saved.filter((id) => id.startsWith("c")).length), name);
    assert.equal(out.summary.split("check in the CRM: ")[1] ?? "", open.length ? open.map((id) => names[id]).join("; ") + "." : "", name);
  }
});

test("only a saved person that the write step names as listed counts for the list; a reported failure changes no count", () => {
  const twins = filed.map((f) => (f.kind === "contact" ? { ...f, title: "Ada" } : f));
  const run = (rows, listed, more = {}) => { const out = confirmed(rows, { listed, listId: "L", ...more }, twins); return [out.contactIds.length, out.addedToList, out.summary.split("people. ").at(-1)]; };
  const bare = { failures: [failure("Ada", "duplicate email")] };
  assert.deepEqual(run(everyone, ["c1", "c2"]), [2, 2, "Added to the CRM list: 2 people."]);
  assert.deepEqual(run(everyone, ["c1", "c1", "a1", "x"]), [2, 1, "Added to the CRM list: 1 person. Not certain on the list: Ada."]);
  // One Ada is written and listed, the write of the other failed: the equal names decide nothing.
  const out = confirmed(everyone.slice(0, 3), { listed: ["c1"], listId: "L", ...bare }, twins);
  assert.deepEqual([out.contactIds, out.addedToList], [["crm:p:w:3"], 1]);
  assert.equal(out.summary, "Saved to the CRM: 2 companies and 1 person. Added to the CRM list: 1 person. Not certain, so check in the CRM: Ada. Reported by the write: Ada (duplicate email).");
  // An invalid confirmation beside it changes nothing for the person that was saved.
  assert.equal(confirmed([["a1", "7"], everyone[2]], { listed: ["c1"], listId: "L", ...bare }, twins).addedToList, 1);
  // Listed, but not saved for certain: it does not count.
  assert.deepEqual(run([everyone[2]], ["c1", "c2"]).slice(0, 2), [1, 1]);
  for (const listId of ["", " "]) { const none = confirmed(everyone, { listed: ["c1"], listId }); assert.deepEqual([none.addedToList, none.summary], [0, "Saved to the CRM: 2 companies and 2 people."]); }
  const missed = confirmed(everyone, { listed: ["c1"], listId: "L" }).failures;
  assert.deepEqual(missed, [{ name: "Person 2", error: "not confirmed on the list", domain: null, listId: "L", contactId: "crm:p:w:4" }]);
});

test("the steps between the programs hand each value on under its own name", () => {
  const same = (...names) => Object.fromEntries(names.map((name) => [name, name]));
  assert.deepEqual(templateOf(steps.record_input), same("companies", "people", "failures"));
  assert.deepEqual(templateOf(steps.filed_input), same("companyArtifacts", "contactArtifacts", "companyOriginals", "contactOriginals"));
  assert.deepEqual(templateOf(steps.review_answer_wrap), { answer: "reviewDecision", artifacts: "artifacts" });
  assert.deepEqual(templateOf(steps.written_input), same("records", "written", "listed", "failures", "listId", "released", "searchFailures", "leftOut"));
  for (const id of ["no_company", "review_not_approved", "prospecting_summary"]) assert.equal(steps[id].message, "{{ text }}", id);
  const { input } = steps.gather_review.data;
  const { input: _input, ...call } = steps.gather_review.data;
  assert.deepEqual(call, { tool: "artifacts_get", agent_run_id: "{{ cinatra_run_id }}", result_input_passthrough: true, result_id_field: "ok" });
  assert.equal(input.artifactId.split("#}")[1], "{{ companyArtifacts[0].artifactId }}");
  // Without people the filing of people does not run, so these two values come from nowhere else.
  const given = (id, title) => steps[id].inputs.find((i) => i.title === title).default;
  assert.deepEqual([given("gather_review", "contactTargets"), given("filed_input", "contactArtifacts")], ["", []]);
  assert.deepEqual([given("start", "listId"), given("start", "titlePatterns")], ["", ["CEO", "CTO", "VP Engineering", "Head of Sales"]]);
  for (const id of ["file_companies", "file_contacts", "refuse_review"]) assert.equal(steps[id].data.agent_run_id, "{{ cinatra_run_id }}", id);
  for (const id of ["search", "write_records"]) assert.equal(steps[id].data.agent_run_id, "{{ agent_run_id }}", id);
  const out = (title) => steps.write_records.outputs.find((o) => o.title === title);
  assert.deepEqual([Object.keys(out("written").items.properties), out("written").items.required, out("listed").items], [["artifactId", "id", "name"], ["artifactId", "id", "name"], { type: "string" }]);
  const record = steps.write_records.inputs.find((i) => i.title === "records").items;
  assert.deepEqual([Object.keys(record.properties), record.required], [["artifactId", "kind", "name", "update"], ["artifactId", "kind", "name", "update"]]);
  assert.equal(steps.start.inputs.find((i) => i.title === "maxPersons").default, 10);
  assert.equal(input.reviewTargets.split("#}")[1], "{{ (companyTargets ~ contactTargets) | replace('][', ',') }}");
  for (const id of ["file_companies", "file_contacts"]) {
    const { content, memberContentField, memberTitleField, memberEchoFields } = steps[id].data.input;
    // The host builds the key of a filed item from this name, so each step has its own.
    assert.equal(steps[id].data.input.node_id, id);
    assert.deepEqual([content, memberContentField, memberTitleField, memberEchoFields], ["{{ content }}", "content", "title", ["kind", "recordId", "title"]], id);
  }
});

test("the instructions of the write step ask for the item and its revision only, companies first, one call each", () => {
  const { system } = steps.write_records.data;
  for (const words of ["every company comes before the first person", 'Pass only {"artifactId": target.artifactId, "representationRevisionId": target.representationRevisionId}', "Never retry", "exactly one call per item", "For kind company use crm_account_update when update is true and crm_account_create otherwise", "For kind contact use crm_contact_create", "once for each contact that was written", "Return listed with the artifactId of each contact whose crm_list_member_add succeeded", "the exact scoped id", "When listId is not blank", 'crm_list_member_add({listId, objectId, objectType: "contact"})', "Return failures with one {name,error} per unsuccessful call"]) assert.ok(system.includes(words), words);
});

test("the instructions of the search step ask for web addresses only and match a company by its web address", () => {
  const { system } = steps.search.data;
  for (const words of ["For an entry that is no web address with a domain name", "match only by domain", "When more than one matches, also when one of them cannot be used, or the search fails, leave this company and its people out", "exactly one object per host", "If Apollo is not connected, stop", "personTitles set to titlePatterns and perPage min(maxPersons,25)", "and keep the company", 'report {name:"account-search",error,domain: the host}', 'error:"this is no web address", domain:null}', "Do not look anyone up in the CRM", "Never call a tool that writes"]) assert.ok(system.includes(words), words);
});

test("the flow and both model steps name the same provider and no model version", () => {
  const stated = [flow.metadata.cinatra.llm, steps.search.data.cinatra_llm, steps.write_records.data.cinatra_llm];
  for (const one of stated) assert.deepEqual(one, stated[0]);
  assert.deepEqual(Object.keys(stated[0]), ["preferredProvider"]);
});

test("the package names every tool that a step of the flow calls", () => {
  const calls = Object.values(steps).flatMap((step) => [step, ...Object.values(step.$referenced_components ?? {})]);
  const called = new Set(calls.flatMap((step) => [...(step.metadata?.cinatra?.tools ?? []), step.data?.tool]).filter(Boolean));
  const named = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).cinatra.consumes.map((c) => c.primitive);
  // The filing of an item is the application's own call, which no package declares.
  assert.deepEqual([...called].filter((tool) => !named.includes(tool)), ["artifact_materialize"]);
});
