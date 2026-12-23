import assert from "node:assert/strict";
import test from "node:test";
import {
  IMAGES,
  coversPath,
  effectiveMount,
  validateCreate,
} from "./test-postgres-persistence.mjs";

test("mount coverage follows path segments", () => {
  assert.equal(coversPath("/data", "/data"), true);
  assert.equal(coversPath("/data", "/data/19/docker"), true);
  assert.equal(coversPath("/data", "/data2"), false);
  assert.equal(coversPath("/data", "/data/../elsewhere"), false);
  assert.equal(coversPath("/data", "data/file"), false);
});

test("effective mount is the deepest covering mount", () => {
  const parent = { Destination: "/data", Name: "parent" };
  const child = { Destination: "/data/19", Name: "child" };
  assert.equal(effectiveMount([parent, child], "/data/19/docker"), child);
  assert.equal(effectiveMount([parent], "/data2"), undefined);
});

test("creation rejects unknown images, existing names and external volumes", () => {
  const state = {
    image: IMAGES[17],
    names: new Set(["existing"]),
    volumes: new Set(["owned"]),
    expectedName: "probe",
  };
  const request = { image: IMAGES[17], name: "probe", volume: "owned" };
  assert.doesNotThrow(() => validateCreate(request, state));
  assert.throws(() => validateCreate({ ...request, image: "other" }, state));
  assert.throws(() => validateCreate({ ...request, name: "existing" }, state));
  assert.throws(() =>
    validateCreate({ ...request, volume: "external" }, state),
  );
});

test("an existing name is rejected even when it matches the requested name", () => {
  const request = { image: IMAGES[19], name: "existing", volume: "owned" };
  assert.throws(
    () =>
      validateCreate(request, {
        image: IMAGES[19],
        expectedName: "existing",
        names: new Set(["existing"]),
        volumes: new Set(["owned"]),
      }),
    /name/,
  );
});

test("an unpinned tag cannot be authorized by caller state", () => {
  const request = {
    image: "postgres:19-alpine",
    name: "probe",
    volume: "owned",
  };
  assert.throws(
    () =>
      validateCreate(request, {
        image: request.image,
        expectedName: "probe",
        names: new Set(),
        volumes: new Set(["owned"]),
      }),
    /image/,
  );
});

test("anonymous volume identities remain recorded when inspection fails", async () => {
  const { recordAnonymousVolumes } =
    await import("./test-postgres-persistence.mjs");
  const name = "a".repeat(64);
  const records = new Map();
  const info = {
    id: "container",
    mounts: [{ Type: "volume", Name: name, Destination: "/data" }],
  };
  const request = {
    volume: "named",
    mount: "/data/old",
    declared: { "/data": {} },
    before: new Set(),
  };
  assert.throws(
    () =>
      recordAnonymousVolumes(info, request, records, () => {
        throw new Error("inspect failed");
      }),
    /inspect failed/,
  );
  assert.equal(records.get(name).containerId, "container");
  assert.equal(records.get(name).created, null);
  recordAnonymousVolumes(info, request, records, () => ({
    name,
    created: "time",
    owner: "",
  }));
  assert.equal(records.get(name).created, "time");
});

test("existing anonymous-looking volumes are never adopted", async () => {
  const { recordAnonymousVolumes } =
    await import("./test-postgres-persistence.mjs");
  const name = "b".repeat(64);
  const records = new Map();
  assert.throws(
    () =>
      recordAnonymousVolumes(
        {
          id: "container",
          mounts: [{ Type: "volume", Name: name, Destination: "/data" }],
        },
        {
          volume: "named",
          mount: "/data/old",
          declared: { "/data": {} },
          before: new Set([name]),
        },
        records,
        () => assert.fail("must not inspect"),
      ),
    /Unidentified/,
  );
  assert.equal(records.size, 0);
});
