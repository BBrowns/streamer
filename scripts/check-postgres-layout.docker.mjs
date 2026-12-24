import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  assertLayout,
  assertSelection,
  POSTGRES_IMAGE,
  verifyRetainedVolume,
} from "./check-postgres-layout.mjs";
import {
  checkImage,
  docker,
  inspectContainer,
  inspectVolume,
  sameVolume,
} from "./test-postgres-persistence.mjs";

const OWNER_LABEL = "streamer.layout-test.owner";

export function cleanupOwnedVolume(
  record,
  {
    list = () => docker(["volume", "ls", "-q"]).split("\n"),
    inspect = (name) => inspectVolume(name, OWNER_LABEL),
    remove = (name) => docker(["volume", "rm", name]),
  } = {},
) {
  if (!list().includes(record.name)) return;
  const current = inspect(record.name);
  if (
    current.name !== record.name ||
    current.owner !== record.owner ||
    !current.created ||
    (record.created && !sameVolume(record, current))
  )
    throw new Error("Volume ownership changed.");
  remove(record.name);
}

// Run only against a local Docker daemon. All resources are disposable.
async function main() {
  if (process.argv.length !== 2) throw new Error("No arguments are accepted.");
  const endpoint = process.env.DOCKER_CONTEXT
    ? docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
    : process.env.DOCKER_HOST ||
      docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
  if (!endpoint.startsWith("unix://") && !endpoint.startsWith("npipe://"))
    throw new Error("A local Docker endpoint is required.");

  const image = checkImage(19);
  assert.deepEqual(Object.keys(image.volumes), ["/var/lib/postgresql"]);
  const owner = randomBytes(16).toString("hex");
  const ownerLabel = OWNER_LABEL;
  const project = "luna-layout-" + owner;
  const volume = project + "_pgdata19";
  const name = "luna-layout-container-" + owner;
  let recordedVolume;
  let containerId;
  let createAttempted = false;
  const cleanupErrors = [];

  function removeContainer() {
    const info = inspectContainer(containerId || name, ownerLabel);
    if (info.owner !== owner || (containerId && info.id !== containerId))
      throw new Error("Container ownership changed.");
    docker(["container", "rm", "-f", info.id]);
    containerId = undefined;
    createAttempted = false;
  }

  try {
    assert.ok(
      !docker(["volume", "ls", "-q"]).split("\n").includes(volume),
      "Volume must be fresh.",
    );
    assert.ok(
      !docker(["container", "ls", "-a", "--format", "{{.Names}}"])
        .split("\n")
        .includes(name),
      "Container must be fresh.",
    );
    // Keep the intended identity even if creation or inspection fails.
    recordedVolume = { name: volume, owner, created: null };
    docker([
      "volume",
      "create",
      "--label",
      ownerLabel + "=" + owner,
      "--label",
      "com.docker.compose.project=" + project,
      "--label",
      "com.docker.compose.volume=pgdata19",
      volume,
    ]);
    recordedVolume = inspectVolume(volume, ownerLabel);
    assert.equal(recordedVolume.owner, owner);
    assert.ok(recordedVolume.created);
    assert.throws(
      () => verifyRetainedVolume(volume, process.env),
      /could not be verified read-only/,
    );

    createAttempted = true;
    containerId = docker([
      "create",
      "--name",
      name,
      "--pull=never",
      "--network=none",
      "--label",
      ownerLabel + "=" + owner,
      "--env",
      "POSTGRES_PASSWORD=synthetic-fixture",
      "--mount",
      `type=volume,source=${volume},target=/var/lib/postgresql,volume-nocopy`,
      POSTGRES_IMAGE,
    ]);
    const info = inspectContainer(containerId, ownerLabel);
    assert.equal(info.id, containerId);
    assert.equal(info.owner, owner);
    assert.equal(info.mounts.length, 1);
    assert.equal(info.mounts[0].Name, volume);
    assert.equal(info.mounts[0].Destination, "/var/lib/postgresql");
    docker(["container", "start", containerId]);

    const deadline = Date.now() + 90000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        docker([
          "exec",
          containerId,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
          "-d",
          "postgres",
        ]);
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    assert.ok(ready, "PostgreSQL readiness timeout.");
    assert.equal(
      docker([
        "exec",
        containerId,
        "psql",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-Atc",
        "SHOW data_directory",
      ]),
      "/var/lib/postgresql/19/docker",
    );
    removeContainer();
    assert.ok(sameVolume(recordedVolume, inspectVolume(volume, ownerLabel)));
    const layout = assertLayout({
      project,
      volume,
      image: POSTGRES_IMAGE,
      containers: [],
      volumes: [{ name: volume, project, key: "pgdata19" }],
    });
    assert.equal(layout, "retained");
    assertSelection(layout, project, project);
    verifyRetainedVolume(volume, process.env);
    console.log("Retained PostgreSQL 19 volume verified read-only.");
  } finally {
    if (createAttempted) {
      try {
        removeContainer();
      } catch {
        cleanupErrors.push("container " + name);
      }
    }
    if (recordedVolume?.owner === owner) {
      try {
        cleanupOwnedVolume(recordedVolume);
      } catch {
        cleanupErrors.push("volume " + volume);
      }
    }
    if (cleanupErrors.length)
      throw new Error(
        "Could not clean up owned resources: " + cleanupErrors.join(", "),
      );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
