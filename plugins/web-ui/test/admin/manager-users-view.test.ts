import assert from "node:assert/strict";
import test from "node:test";
import { mountPage } from "./fixture.ts";

const labels = (root: ParentNode) => [...root.querySelectorAll("button")].map((b) => b.textContent!.trim());
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent!.trim() === label);

const users = {
  users: [
    { principalId: "admin-alice", admin: { isAdmin: true, scopeId: "org:acme", role: "org_admin" } },
    { principalId: "mgr-mia", admin: { isAdmin: true, scopeId: "org:acme", role: "org_manager" } },
    { principalId: "user-uma", admin: { isAdmin: false } },
  ],
  grants: [{ role: "org_admin" }, { role: "org_manager" }],
  externalUsers: [],
};

test("a manager sees no role or teammate invite controls", async () => {
  const page = await mountPage("/settings/users", { "GET /users": users }, { fullAdmin: false });
  await page.settle();
  for (const hidden of ["Send invite", "Make admin", "Make manager", "Revoke"])
    assert.ok(!labels(page.host).includes(hidden), hidden);
  assert.equal(page.document.querySelector("#users-email"), null);
  page.close();
});

test("an org admin can make a member a manager, and revoke a manager while only one admin remains", async () => {
  const calls: unknown[] = [];
  const page = await mountPage("/settings/users", {
    "GET /users": users,
    "POST /grants": ({ body }) => (calls.push(["POST", body]), {}),
    "DELETE /grants/mgr-mia": ({ url }) => (calls.push(["DELETE", url.search]), {}),
  });
  await page.settle();
  assert.ok(labels(page.host).includes("Send invite"));
  assert.equal(button(page.host, "Make manager").length, 1);
  assert.deepEqual(
    button(page.host, "Revoke").map((b) => b.disabled),
    [true, false],
  );
  button(page.host, "Make manager")[0]!.click();
  await page.settle();
  button(page.host, "Revoke")[1]!.click();
  await page.settle();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["POST", { principalId: "user-uma", role: "org_manager", scopeId: "org:acme" }],
    ["DELETE", "?scope=org%3Aacme&role=org_admin"],
    ["DELETE", "?scope=org%3Aacme&role=org_manager"],
  ]);
  page.close();
});

test("a manager's user page has no impersonation or offboarding controls and stays clean when the keychain is refused", async () => {
  const page = await mountPage(
    "/settings/user?user=mgr-mia",
    {
      "GET /users/mgr-mia": { principalId: "mgr-mia", scopeId: "personal:mgr-mia", stats: { sessions: 0 } },
      "GET /keychain": { status: 403, body: { message: "this admin action is limited to org admins" } },
    },
    { fullAdmin: false },
  );
  await page.settle();
  assert.ok(!page.host.textContent!.includes("limited to org admins"));
  assert.ok(!page.host.textContent!.includes("Open web UI as this person"));
  assert.ok(!page.host.textContent!.includes("Credentials ("));
  assert.ok(!page.host.textContent!.includes("Offboarding"));
  page.close();
});
