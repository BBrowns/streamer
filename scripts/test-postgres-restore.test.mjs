import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoInput,
  assertSuiteResults,
  assertMajor,
  assertEmptyTarget,
  assertMount,
  compareSnapshots,
} from "./test-postgres-restore.mjs";

const snapshot = () => ({
  users: [{ id: "u1", email: "fixture@example.test" }],
  library: [
    { id: "l1", userId: "u1", type: "movie", itemId: "t1", title: "Fixture" },
  ],
  progress: [
    {
      id: "p1",
      userId: "u1",
      type: "movie",
      itemId: "t1",
      currentTime: 12,
      duration: 100,
    },
  ],
});

test("rejects all user-supplied arguments, including database URLs", () => {
  assert.doesNotThrow(() => assertNoInput([]));
  for (const args of [
    ["postgresql://example/db"],
    ["--database-url", "anything"],
    ["--help"],
  ])
    assert.throws(() => assertNoInput(args));
});

test("detects wrong major and a populated restore target", () => {
  assert.doesNotThrow(() => assertMajor("19.0", 19));
  assert.throws(() => assertMajor("17.8", 19));
  assert.doesNotThrow(() => assertEmptyTarget(0));
  assert.throws(() => assertEmptyTarget(1));
});

test("legacy mount cannot be a restore target", () => {
  const parent = {
    Type: "volume",
    Name: "owned",
    Destination: "/var/lib/postgresql",
  };
  assert.doesNotThrow(() =>
    assertMount(
      19,
      "/var/lib/postgresql/19/docker",
      "/var/lib/postgresql",
      "owned",
      [parent],
    ),
  );
  assert.throws(() =>
    assertMount(
      19,
      "/var/lib/postgresql/19/docker",
      "/var/lib/postgresql/data",
      "owned",
      [
        parent,
        {
          Type: "volume",
          Name: "owned",
          Destination: "/var/lib/postgresql/data",
        },
      ],
    ),
  );
});

test("compares sorted keys, relations and control values", () => {
  const original = snapshot();
  assert.doesNotThrow(() => compareSnapshots(original, snapshot()));
  const missing = snapshot();
  missing.progress = [];
  assert.throws(() => compareSnapshots(original, missing));
  const orphan = snapshot();
  orphan.progress[0].userId = "missing";
  assert.throws(() => compareSnapshots(original, orphan));
  const changed = snapshot();
  changed.progress[0].currentTime = 13;
  assert.throws(() => compareSnapshots(original, changed));
});

test("comparison is independent of row order and rejects broken title relations", () => {
  const before = snapshot();
  before.users.push({ id: "u2", email: "second@example.test" });
  const after = structuredClone(before);
  after.users.reverse();
  assert.doesNotThrow(() => compareSnapshots(before, after));
  after.progress[0].itemId = "missing";
  assert.throws(() => compareSnapshots(before, after), /title relation/);
});

test("duplicate keys are rejected even when both snapshots match", () => {
  const invalid = snapshot();
  invalid.users.push({ ...invalid.users[0] });
  assert.throws(() => compareSnapshots(invalid, invalid), /duplicate key/);
});

test("integration results require the exact permitted skipped test", () => {
  const permitted =
    "Live searchable add-on evidence returns The Matrix through TorrentClaw's deployed tc-search catalog";
  const report = (suite, assertions) => ({
    success: true,
    testResults: [{ name: "/tests/" + suite, assertionResults: assertions }],
  });
  const passed = { fullName: "ordinary test", status: "passed" };
  const skipped = { fullName: permitted, status: "skipped" };
  const search = "search-addon.integration.test.ts";
  const api = "api.integration.test.ts";
  assert.deepEqual(assertSuiteResults(api, report(api, [passed])), {
    passed: 1,
    skipped: 0,
  });
  assert.deepEqual(
    assertSuiteResults(search, report(search, [passed, skipped])),
    { passed: 1, skipped: 1 },
  );
  for (const invalid of [
    report(search, [passed, { ...skipped, fullName: "different test" }]),
    report(search, [passed]),
    report(search, [passed, skipped, skipped]),
    report(search, [passed, { ...skipped, status: "failed" }]),
    report(api, [passed, skipped]),
    report(search, []),
    { ...report(search, [passed, skipped]), success: false },
    report(api, [passed, skipped]),
  ])
    assert.throws(() => assertSuiteResults(search, invalid));
  assert.throws(() => assertSuiteResults(api, report(api, [passed, skipped])));
});
