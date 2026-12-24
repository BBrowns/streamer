import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";

export const IMAGES = Object.freeze({
  17: "postgres:17-alpine@sha256:3430fe182f5065a6ea505c3d432d2c7fff18fbab954df8f277c1dbf4c70124af",
  19: "postgres:19-alpine@sha256:5ff02674c0b20dbb699e58729e56619dec69c9f3f691f303b629c0326f552c89",
});

export function coversPath(mount, path) {
  if (!posix.isAbsolute(mount) || !posix.isAbsolute(path)) return false;
  const parent = posix.normalize(mount);
  const child = posix.normalize(path);
  const relative = posix.relative(parent, child);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith("../") &&
      !posix.isAbsolute(relative))
  );
}

export function effectiveMount(mounts, path) {
  return mounts
    .filter((mount) => coversPath(mount.Destination, path))
    .sort(
      (a, b) =>
        posix.normalize(b.Destination).length -
        posix.normalize(a.Destination).length,
    )[0];
}

export function validateCreate(request, state) {
  if (
    !Object.values(IMAGES).includes(request.image) ||
    request.image !== state.image
  )
    throw new Error("Unapproved image");
  if (request.name !== state.expectedName || state.names.has(request.name))
    throw new Error("Container name is not fresh");
  if (!state.volumes.has(request.volume))
    throw new Error("Volume is not owned");
}

// Keep discovered identities even if a subsequent Docker inspection fails.
export function recordAnonymousVolumes(info, request, records, inspect) {
  for (const entry of info.mounts) {
    if (entry.Type !== "volume") throw new Error("Unexpected mount type");
    if (entry.Name === request.volume && entry.Destination === request.mount)
      continue;
    if (
      !Object.hasOwn(request.declared ?? {}, entry.Destination) ||
      !/^[a-f0-9]{64}$/.test(entry.Name) ||
      request.before.has(entry.Name)
    )
      throw new Error("Unidentified additional volume");
    if (!records.has(entry.Name)) {
      records.set(entry.Name, {
        name: entry.Name,
        created: null,
        owner: null,
        anonymous: true,
        containerId: info.id,
      });
    }
    const anon = inspect(entry.Name);
    if (anon.name !== entry.Name || anon.owner)
      throw new Error("Unexpected anonymous volume ownership");
    records.set(anon.name, { ...anon, anonymous: true, containerId: info.id });
  }
}

const label = "streamer.luna-a01.owner";
const expected = {
  17: { mount: "/var/lib/postgresql/data", data: "/var/lib/postgresql/data" },
  19: { mount: "/var/lib/postgresql", data: "/var/lib/postgresql/19/docker" },
};

export function docker(args) {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120000,
      maxBuffer: 1024 * 1024,
    }).trim();
  } catch {
    // Docker errors can contain environment arguments or host paths.
    throw new Error(
      "Docker command failed: " + args[0] + " " + (args[1] ?? ""),
    );
  }
}

export function inspectContainer(id, ownerLabel = label) {
  const format =
    '{"id":{{json .Id}},"owner":{{json (index .Config.Labels "' +
    ownerLabel +
    '")}},"mounts":[{{range $i, $m := .Mounts}}{{if $i}},{{end}}{"Type":{{json $m.Type}},"Name":{{json $m.Name}},"Destination":{{json $m.Destination}},"RW":{{json $m.RW}}}{{end}}]}';
  return JSON.parse(docker(["container", "inspect", "--format", format, id]));
}

export function inspectVolume(name, ownerLabel = label) {
  const format =
    '{"name":{{json .Name}},"created":{{json .CreatedAt}},"owner":{{json (index .Labels "' +
    ownerLabel +
    '")}}}';
  return JSON.parse(docker(["volume", "inspect", "--format", format, name]));
}

export function sameVolume(a, b) {
  return a.name === b.name && a.created === b.created && a.owner === b.owner;
}

export function checkImage(major) {
  const image = IMAGES[major];
  const format =
    '{"id":{{json .Id}},"volumes":{{json .Config.Volumes}},"pgdata":"{{range .Config.Env}}{{if eq (index (split . "=") 0) "PGDATA"}}{{index (split . "=") 1}}{{end}}{{end}}"}';
  const config = JSON.parse(
    docker(["image", "inspect", "--format", format, image]),
  );
  if (
    !config.id ||
    config.pgdata !== expected[major].data ||
    !Object.hasOwn(config.volumes ?? {}, expected[major].mount)
  )
    throw new Error("Unexpected image PGDATA or declared volume for " + major);
  return config;
}

async function main() {
  const owner = randomBytes(16).toString("hex");
  const containers = new Set();
  const requests = new Map();
  const pendingCreates = new Map();
  const volumes = new Map();
  const results = [];
  let failure;
  const cleanupErrors = [];
  const names = () =>
    new Set(
      docker(["container", "ls", "-a", "--format", "{{.Names}}"]).split("\n"),
    );
  const volumeNames = () =>
    new Set(docker(["volume", "ls", "--format", "{{.Name}}"]).split("\n"));

  function removeContainer(id) {
    const info = inspectContainer(id);
    if (info.id !== id || info.owner !== owner)
      throw new Error("Container ownership changed");
    const request = requests.get(id);
    if (!request) throw new Error("Missing container creation record");
    recordAnonymousVolumes(info, request, volumes, inspectVolume);
    docker(["container", "rm", "-f", id]);
    requests.delete(id);
    containers.delete(id);
  }

  function createVolume() {
    const name = "luna-a01-" + randomBytes(16).toString("hex");
    if (volumeNames().has(name)) throw new Error("Volume name exists");
    // Record the intended name before the command, including timeout cases.
    volumes.set(name, { name, created: null, owner, anonymous: false });
    docker(["volume", "create", "--label", label + "=" + owner, name]);
    const info = inspectVolume(name);
    if (info.name !== name || info.owner !== owner)
      throw new Error("Volume ownership mismatch");
    volumes.set(name, { ...info, anonymous: false });
    return name;
  }

  function createContainer(major, volume, mount, declared, diagnostic = false) {
    const name = "luna-a01-" + randomBytes(16).toString("hex");
    const recorded = volumes.get(volume);
    if (
      !recorded ||
      recorded.anonymous ||
      !sameVolume(recorded, inspectVolume(volume))
    )
      throw new Error("Named volume ownership changed");
    validateCreate(
      { image: IMAGES[major], name, volume },
      {
        image: IMAGES[major],
        expectedName: name,
        names: names(),
        volumes: new Set([volume]),
      },
    );
    const before = volumeNames();
    const request = { volume, mount, declared, before };
    pendingCreates.set(name, request);
    const id = docker([
      "container",
      "create",
      "--pull",
      "never",
      "--network",
      "none",
      "--name",
      name,
      "--label",
      label + "=" + owner,
      "--env",
      "POSTGRES_USER=probe",
      "--env",
      "POSTGRES_DB=probe",
      "--env",
      "POSTGRES_PASSWORD=" + owner,
      "--mount",
      "type=volume,source=" + volume + ",target=" + mount,
      ...(diagnostic ? ["--entrypoint", "sh"] : []),
      IMAGES[major],
      ...(diagnostic
        ? [
            "-c",
            'mkdir -p "$PGDATA" && chown postgres:postgres "$PGDATA" && exec su -s /bin/sh -c \'initdb -D "$PGDATA" -U probe --auth=trust >/dev/null && exec postgres -D "$PGDATA"\' postgres',
          ]
        : []),
    ]);
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid container ID");
    containers.add(id);
    requests.set(id, request);
    pendingCreates.delete(name);
    const info = inspectContainer(id);
    if (info.id !== id || info.owner !== owner)
      throw new Error("Container ownership mismatch");
    recordAnonymousVolumes(info, request, volumes, inspectVolume);
    return { id, mounts: info.mounts };
  }

  function sql(id, statement) {
    return docker([
      "exec",
      id,
      "psql",
      "-X",
      "-U",
      "probe",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-tA",
      "-c",
      statement,
    ]);
  }

  async function start(id) {
    docker(["container", "start", id]);
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const status = docker([
        "container",
        "inspect",
        "--format",
        "{{.State.Status}}",
        id,
      ]);
      if (status === "exited" || status === "dead") {
        const logs = spawnSync("docker", ["logs", id], {
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        });
        const output = (logs.stdout ?? "") + (logs.stderr ?? "");
        const legacy =
          /(?:unused mount|old databases|previously in the location|data in \/var\/lib\/postgresql\/data)/i.test(
            output,
          );
        const reason =
          [
            [/not found/i, "command-not-found"],
            [/permission denied/i, "permission-denied"],
            [/not empty/i, "directory-not-empty"],
            [/cannot be run as root/i, "root-user"],
            [/syntax error|unterminated/i, "shell-syntax"],
          ].find(([pattern]) => pattern.test(output))?.[1] ?? "unclassified";
        throw new Error(
          legacy
            ? "Image rejected legacy data mount"
            : "PostgreSQL container exited: " + reason,
        );
      }
      try {
        docker([
          "exec",
          id,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "probe",
          "-d",
          "postgres",
        ]);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw new Error("PostgreSQL readiness timeout");
  }

  try {
    const contextEndpoint = () =>
      docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    const endpoint = process.env.DOCKER_CONTEXT
      ? contextEndpoint()
      : process.env.DOCKER_HOST || contextEndpoint();
    if (!endpoint.startsWith("unix://") && !endpoint.startsWith("npipe://"))
      throw new Error("A local Docker endpoint is required");
    docker(["info", "--format", "{{.ServerVersion}}"]);
    // Validate both images before creating any resources.
    const configs = { 17: checkImage(17), 19: checkImage(19) };
    for (const [major, mount, negative] of [
      [17, expected[17].mount, false],
      [19, expected[19].mount, false],
      [19, "/var/lib/postgresql/data", true],
    ]) {
      const row = { requestedMajor: major, intendedMount: mount, negative };
      results.push(row);
      const volume = createVolume();
      let first = createContainer(major, volume, mount, configs[major].volumes);
      let diagnostic = false;
      if (negative) {
        try {
          await start(first.id);
          row.standardStartup = "started";
        } catch (error) {
          if (error.message !== "Image rejected legacy data mount") throw error;
          row.standardStartup = "rejected-legacy-mount";
          removeContainer(first.id);
          // The image rejects the old mount. Bypass its entrypoint only in this
          // isolated diagnostic to measure where PostgreSQL itself writes.
          diagnostic = true;
          first = createContainer(
            major,
            volume,
            mount,
            configs[major].volumes,
            true,
          );
          row.diagnosticEntrypoint = true;
        }
      }
      row.anonymousVolumes = first.mounts
        .filter((entry) => volumes.get(entry.Name)?.anonymous)
        .map((entry) => ({ id: entry.Name, destination: entry.Destination }));
      row.effectiveMount =
        effectiveMount(first.mounts, configs[major].pgdata) ?? null;
      row.covered =
        row.effectiveMount?.Name === volume &&
        row.effectiveMount?.Destination === mount;
      row.anonymousParent = first.mounts.some(
        (entry) =>
          entry.Name !== volume &&
          coversPath(entry.Destination, configs[major].pgdata),
      );
      await start(first.id);
      row.version = sql(first.id, "SHOW server_version");
      row.observedMajor = Number(row.version.split(".")[0]);
      row.dataDirectory = sql(first.id, "SHOW data_directory");
      row.effectiveMount =
        effectiveMount(first.mounts, row.dataDirectory) ?? null;
      row.covered =
        row.effectiveMount?.Name === volume &&
        row.effectiveMount?.Destination === mount;
      row.anonymousParent = first.mounts.some(
        (entry) =>
          entry.Name !== volume &&
          coversPath(entry.Destination, row.dataDirectory),
      );
      if (
        row.observedMajor !== major ||
        row.dataDirectory !== expected[major].data ||
        row.covered === negative ||
        (!negative && !row.covered) ||
        (negative && !row.anonymousParent)
      )
        throw new Error("Unexpected version, PGDATA or mount coverage");
      sql(first.id, "CREATE TABLE luna_probe (value text NOT NULL)");
      sql(first.id, "INSERT INTO luna_probe VALUES ('" + owner + "')");
      removeContainer(first.id);
      const second = createContainer(
        major,
        volume,
        mount,
        configs[major].volumes,
        diagnostic,
      );
      row.anonymousVolumes.push(
        ...second.mounts
          .filter((entry) => volumes.get(entry.Name)?.anonymous)
          .map((entry) => ({ id: entry.Name, destination: entry.Destination })),
      );
      const replacementMount = effectiveMount(second.mounts, row.dataDirectory);
      if (
        !replacementMount ||
        (negative
          ? replacementMount.Name === volume
          : replacementMount.Name !== volume)
      )
        throw new Error("Unexpected replacement mount");
      if (negative && replacementMount.Name === row.effectiveMount.Name)
        throw new Error("Anonymous volume unexpectedly reused");
      await start(second.id);
      const exists =
        sql(
          second.id,
          "SELECT to_regclass('public.luna_probe') IS NOT NULL",
        ) === "t";
      row.rowRetained =
        exists && sql(second.id, "SELECT value FROM luna_probe") === owner;
      if (row.rowRetained === negative)
        throw new Error("Unexpected row retention");
    }
  } catch (error) {
    failure = error.message;
  } finally {
    // A create command may have succeeded even if its response was lost.
    for (const [name, request] of pendingCreates) {
      try {
        if (!names().has(name)) continue;
        const info = inspectContainer(name);
        if (info.owner !== owner)
          throw new Error("Container ownership changed");
        containers.add(info.id);
        requests.set(info.id, request);
      } catch {
        cleanupErrors.push("container-name:" + name);
      }
    }
    for (const id of [...containers]) {
      try {
        removeContainer(id);
      } catch {
        cleanupErrors.push("container:" + id);
      }
    }
    for (const [name, recorded] of volumes) {
      try {
        if (!recorded.anonymous && !volumeNames().has(name)) continue;
        const current = inspectVolume(name);
        const matches = recorded.created
          ? sameVolume(recorded, current)
          : !recorded.anonymous &&
            current.name === name &&
            current.owner === owner;
        if (!matches || (!recorded.anonymous && current.owner !== owner))
          throw new Error("Volume identity changed");
        docker(["volume", "rm", name]);
      } catch {
        cleanupErrors.push("volume:" + name);
      }
    }
    for (const row of results)
      row.cleanup = cleanupErrors.length ? "leftovers-reported" : "removed";
    console.log(
      JSON.stringify(
        { results, cleanupErrors, ...(failure ? { failure } : {}) },
        null,
        2,
      ),
    );
  }
  if (failure || cleanupErrors.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
