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
  assert.deepEqual(steps.search.metadata.cinatra.tools, ["apollo_administration_get", "apollo_people_search", "crm_account_search", "crm_contact_search"]);
  assert.doesNotMatch(JSON.stringify([steps.search.data, steps.search.metadata]), /crm_\w+_(create|update|add)/);
  const write = steps.write_records.metadata.cinatra;
  assert.equal(write.publishes, true);
  assert.deepEqual(write.publishRows, [{ kind: "artifacts", label: "Companies and people", input: "targets" }]);
  assert.deepEqual(write.tools, ["crm_account_create", "crm_account_update", "crm_contact_create", "crm_contact_update", "crm_list_member_add"]);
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
  assert.deepEqual(reasons(left.leftOut), ["globex.example: the search gave no result", `Person 1: ${why}`, `acme.example: ${why}`, `Person 3: ${why}`, `Person 4: ${why}`, `Person 5: ${why}`]);
});

test("a requested domain that is no web address is named, not searched as a company", () => {
  const domains = ["acme.example", "n/a", "n.a", "-acme.example", "acme-.example", "acme.example.", "acme.e1", "123", "192.0.2.7", "ada@acme.example"];
  const bad = domains.slice(1);
  const found = prepare([known, ...bad.map((domain) => ({ ...fresh, domain }))], bad.map((d, i) => person(i, d)), { domains });
  assert.deepEqual(items(found.companyItems).map((i) => i.title), ["Acme Inc"]);
  assert.equal(found.people, "none");
  assert.deepEqual(reasons(found.leftOut).filter((r) => r.endsWith("this is no web address")), bad.map((d) => d + ": this is no web address"));
});

test("the same company or person is prepared once, the CRM's own record first", () => {
  const inCrm = person(1, "acme.example", { sourceProvider: "crm", original: { id: "crm:p:w:3", name: "Person 1" } });
  const once = prepare([{ ...known, sourceProvider: "apollo", original: { id: "o" } }, known], [person(1, "acme.example"), inCrm, person(2, "acme.example"), person(3, "acme.example", { original: { id: "p2" } })]);
  assert.deepEqual(items(once.companyItems).map((i) => i.recordId), ["crm:p:w:7"]);
  assert.deepEqual(items(once.contactItems).map((i) => [i.title, i.recordId]), [["Person 1", "crm:p:w:3"], ["Person 2", ""]]);
});

test("the limit per company and the limit of 50 records hold, and who is over them is named", () => {
  const two = prepare([known, fresh], [1, 2, 3].map((i) => person(i, "acme.example")).concat(person(4, "globex.example")), { limit: 2 });
  assert.deepEqual(items(two.contactItems).map((i) => i.title), ["Person 1", "Person 2", "Person 4"]);
  assert.deepEqual(reasons(two.leftOut), ["Person 3: the limit of people for this company is reached"]);
  const domains = ["a", "b", "c"].map((d) => d + ".example");
  const many = prepare(domains.map((domain) => ({ ...fresh, domain, original: { id: domain } })), domains.flatMap((d, c) => Array.from({ length: 30 }, (_, i) => person(c * 100 + i, d))), { domains, limit: 99 });
  assert.equal(items(many.companyItems).length + items(many.contactItems).length, 50);
  const count = (why) => many.leftOut.filter((l) => l.error === why).length;
  assert.deepEqual([count("the limit of people for this company is reached"), count("one review holds at most 50 records")], [15, 28]);
});

const filed = [["a1", "company", "Acme", "crm:p:w:7"], ["a2", "company", "Globex", ""], ["c1", "contact", "Person 1", ""], ["c2", "contact", "Person 2", "crm:p:w:7"]]
  .map(([artifactId, kind, title, recordId]) => ({ artifactId, kind, title, recordId }));
const targets = filed.map(({ artifactId }) => ({ artifactId, representationRevisionId: "r-" + artifactId }));
const answer = (more = {}, review = {}) => JSON.stringify({ approved: true, review: { envelopeVersion: 1, decision: "approved", targets, ...review }, ...more });
const check = (text, artifacts = filed) => extract(steps.review_answer_check, { answer: text, artifacts });

test("only a complete approval releases the items, companies first", () => {
  const ok = check(answer({}, { targets: [...targets].reverse() }));
  assert.equal(ok.verdict, "approved");
  const released = extract(steps.release_targets, JSON.parse(ok.targets));
  assert.deepEqual(released.targets, targets);
  assert.deepEqual(released.records.map((r) => [r.artifactId, r.kind, r.update]), [["a1", "company", true], ["a2", "company", false], ["c1", "contact", false], ["c2", "contact", true]]);
  for (const [name, text, artifacts] of [
    ["no JSON", "yes"], ["not approved", answer({ approved: false })], ["another decision", answer({}, { decision: "rejected" })],
    ["one item missing", answer({}, { targets: targets.slice(1) })], ["one item twice", answer({}, { targets: [...targets.slice(1), targets[1]] })],
    ["an unknown item", answer({}, { targets: [...targets.slice(1), { artifactId: "x", representationRevisionId: "r" }] })],
    ["an unknown kind", answer(), filed.map((f, i) => (i ? f : { ...f, kind: "list" }))],
    ["one CRM record twice", answer(), filed.map((f) => (f.artifactId === "a2" ? { ...f, recordId: "crm:p:w:7" } : f))],
  ]) assert.deepEqual(check(text, artifacts), { verdict: "refused", targets: "[]" }, name);
});

test("the run names what was saved, what was not and why; only confirmed records count", () => {
  const records = filed.map((f) => ({ artifactId: f.artifactId, kind: f.kind, name: f.title, update: f.recordId !== "" }));
  const failure = (more) => ({ artifactId: null, domain: null, listId: null, contactId: null, ...more });
  const value = {
    records, addedToList: 0, listId: "L",
    written: [{ artifactId: "a1", id: "crm:p:w:7", name: "Acme" }, { artifactId: "c2", id: "crm:p:w:8", name: "Person 2" }],
    failures: [failure({ artifactId: "c1", name: "Person 1", error: "The company is not in the CRM." }), failure({ name: "Person 2", error: "no such list", listId: "L", contactId: "crm:p:w:8" })],
    searchFailures: [{ name: "apollo-people-search", error: "no_match", domain: "none.example" }], leftOut: [{ name: "Person 9", error: "one review holds at most 50 records" }],
  };
  const end = extract(steps.written_records, value);
  assert.deepEqual([end.accountIds, end.contactIds], [["crm:p:w:7"], ["crm:p:w:8"]]);
  assert.deepEqual(end.crmContacts, [{ id: "8", name: "Person 2", provider: "p", workspace: "w" }]);
  assert.equal(end.failures.length, 5);
  assert.equal(end.summary, [
    "Saved to the CRM: 1 company and 1 person.", "Added to the CRM list: 0 people.",
    "Not saved: Globex (the CRM did not confirm the write); Person 1 (The company is not in the CRM).", "Not added to the list: Person 2 (no such list).",
    "Left out before the review: Person 9 (one review holds at most 50 records).", "Apollo found nobody at: none.example.",
  ].join(" "));
  assert.throws(() => extract(steps.written_records, { ...value, written: [{ artifactId: "x", id: "crm:p:w:8", name: "X" }] }), /was not released/);
});

test("the write step passes only the item and its revision, companies before people, once each", () => {
  const { system } = steps.write_records.data;
  for (const words of ["every company comes before the first person", 'Pass only {"artifactId": target.artifactId, "representationRevisionId": target.representationRevisionId}', "Never retry", "exactly one call per item"]) assert.ok(system.includes(words), words);
});

test("the flow and both model steps name the same provider and no model version", () => {
  const stated = [flow.metadata.cinatra.llm, steps.search.data.cinatra_llm, steps.write_records.data.cinatra_llm];
  for (const one of stated) assert.deepEqual(one, stated[0]);
  assert.deepEqual(Object.keys(stated[0]), ["preferredProvider"]);
});
