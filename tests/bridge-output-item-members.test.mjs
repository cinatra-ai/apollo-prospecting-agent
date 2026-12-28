// Bridge-output item members — the search step and the write step each ask the model for exactly the
// shape this file declares, so every field the node's own instructions tell the
// model to append to `failures[]` has to be a declared member of the item.
//
// The runtime sends an object level with no declared members CLOSED and EMPTY
// (the strict structured-output contract has no open map), so an undeclared
// member arrives as nothing at all. These assertions pin the members against
// the failure sites that the two system prompts spell out.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const oas = JSON.parse(readFileSync(join(root, "cinatra/oas.json"), "utf8"));
const components = oas.$referenced_components ?? {};

function output(nodeId, title) {
  const node = components[nodeId];
  assert.ok(node, `no component ${nodeId}`);
  const found = (node.outputs ?? []).find((out) => out?.title === title);
  assert.ok(found, `node ${nodeId} declares no output ${title}`);
  return found;
}

function itemsOf(prop) {
  return prop.items ?? prop.json_schema?.items;
}

for (const node of ["search", "write_records"]) test("each model step's failures output declares its item members" + ": " + node, () => {
  const failures = output(node, "failures");
  assert.equal(failures.type, "array");
  const items = itemsOf(failures);
  assert.ok(
    items && typeof items === "object" && !Array.isArray(items),
    "failures declares no items object",
  );
  assert.equal(items.type, "object");
  const members = items.properties;
  assert.ok(
    members && typeof members === "object",
    "failures[] declares no members (properties)",
  );
  assert.deepEqual(Object.keys(members).sort(), [
    ...(node === "write_records" ? ["artifactId"] : []),
    "contactId",
    "domain",
    "error",
    "listId",
    "name",
  ]);
});

for (const node of ["search", "write_records"]) test("name and error are declared strings and required on every failure entry" + ": " + node, () => {
  const items = itemsOf(output(node, "failures"));
  assert.equal(items.properties?.name?.type, "string");
  assert.equal(items.properties?.error?.type, "string");
  assert.deepEqual([...(items.required ?? [])].sort(), ["error", "name"]);
});

for (const node of ["search", "write_records"]) test("the per-site extras are declared nullable strings" + ": " + node, () => {
  const items = itemsOf(output(node, "failures"));
  for (const member of ["domain", "listId", "contactId", ...(node === "write_records" ? ["artifactId"] : [])]) {
    assert.deepEqual(items.properties?.[member]?.type, ["string", "null"], member);
  }
});

for (const node of ["search", "write_records"]) test("every declared failure member carries a description" + ": " + node, () => {
  const items = itemsOf(output(node, "failures"));
  const members = items.properties;
  assert.ok(members && typeof members === "object", "failures[] declares no members");
  assert.equal(Object.keys(members).length, node === "write_records" ? 6 : 5);
  for (const [name, member] of Object.entries(members)) {
    assert.equal(typeof member.description, "string", name);
    assert.ok(member.description.length > 0, name);
  }
});
