import test from "node:test";
import assert from "node:assert/strict";
import { assertLayout, assertSelection } from "./check-postgres-layout.mjs";

const project = "streamer";
const volume = "streamer_pgdata19";
const image =
  "postgres:19-alpine@sha256:5ff02674c0b20dbb699e58729e56619dec69c9f3f691f303b629c0326f552c89";
const owned = { name: volume, project, key: "pgdata19" };
const current = {
  name: "streamer-db-19",
  project,
  service: "db19",
  image,
  mounts: [
    { type: "volume", name: volume, destination: "/var/lib/postgresql" },
  ],
};
const check = (containers, volumes) =>
  assertLayout({ project, volume, image, containers, volumes });

test("fresh and verified repeated starts", () => {
  assert.doesNotThrow(() => check([], []));
  assert.doesNotThrow(() => check([current], [owned]));
});
test("blocks old, ambiguous, foreign and unknown layouts", () => {
  for (const [containers, volumes] of [
    [[], [{ name: "streamer_pgdata", project, key: "pgdata" }]],
    [[{ ...current, image: image.replace("19-", "17-") }], [owned]],
    [
      [
        {
          ...current,
          mounts: [
            {
              type: "volume",
              name: volume,
              destination: "/var/lib/postgresql/data",
            },
            {
              type: "volume",
              name: "anonymous",
              destination: "/var/lib/postgresql",
            },
          ],
        },
      ],
      [owned],
    ],
    [[{ ...current, project: "other" }], [owned]],
    [[], [owned]],
    [[{ ...current, name: "streamer-db", service: "db" }], [owned]],
    [[{ ...current, name: "streamer-db", service: "db" }], []],
    [[current], [{ ...owned, project: "other" }]],
    [[{ ...current, mounts: [] }], [owned]],
  ])
    assert.throws(() => check(containers, volumes), /PostgreSQL layout/);
});

test("first use requires the exact project prefix", () => {
  assert.throws(
    () => assertSelection("fresh", project, undefined),
    /Explicitly select/,
  );
  assert.throws(
    () => assertSelection("fresh", project, "other"),
    /Explicitly select/,
  );
  assert.throws(
    () => assertSelection("existing", project, "other"),
    /Explicitly select/,
  );
  assert.doesNotThrow(() => assertSelection("fresh", project, project));
  assert.doesNotThrow(() => assertSelection("existing", project, undefined));
});

test("legacy server or volume blocks a new project", () => {
  const legacyServer = {
    name: "streamer-server",
    project: "streamer",
    service: "server",
    mounts: [],
  };
  assert.throws(() => check([legacyServer], []), /PostgreSQL layout/);
  assert.throws(
    () =>
      check(
        [],
        [{ name: "streamer_pgdata", project: "streamer", key: "pgdata" }],
      ),
    /PostgreSQL layout/,
  );
});

test("orphaned volumes from a previous Streamer project block fresh startup", () => {
  for (const volume of [
    { name: "streamer_pgdata19", project: "streamer", key: "pgdata19" },
    {
      name: "streamer-luna-old_pgdata19",
      project: "streamer-luna-old",
      key: "pgdata19",
    },
    { name: "custom-prefix_pgdata19", project: null, key: null },
  ])
    assert.throws(() => check([], [volume]), /PostgreSQL layout/);
});
