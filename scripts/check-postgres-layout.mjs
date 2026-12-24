import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const POSTGRES_IMAGE =
  "postgres:19-alpine@sha256:5ff02674c0b20dbb699e58729e56619dec69c9f3f691f303b629c0326f552c89";

export function assertLayout({ project, volume, image, containers, volumes }) {
  const fail = () => {
    throw new Error(
      "PostgreSQL layout is existing or ambiguous; inventory and back up the source volume before selecting a new installation.",
    );
  };
  if (
    !/^[a-z0-9][a-z0-9_-]*$/.test(project) ||
    volume !== project + "_pgdata19" ||
    image !== POSTGRES_IMAGE
  )
    fail();
  const relatedVolumes = volumes.filter(
    (v) =>
      v.name === volume ||
      v.name.endsWith("_pgdata19") ||
      v.key === "pgdata19" ||
      v.name === project + "_pgdata" ||
      v.name === "streamer_pgdata" ||
      (v.project === "streamer" && v.key === "pgdata") ||
      (v.project === project && ["pgdata", "pgdata19"].includes(v.key)),
  );
  const relatedContainers = containers.filter(
    (c) =>
      ["streamer-db", "streamer-db-19", "streamer-server"].includes(c.name) ||
      (c.project === project && ["db", "db19", "server"].includes(c.service)) ||
      c.mounts.some((m) => relatedVolumes.some((v) => v.name === m.name)),
  );
  if (!relatedVolumes.length && !relatedContainers.length) return "fresh";
  if (relatedVolumes.length !== 1) fail();
  const [v] = relatedVolumes;
  if (v.name !== volume || v.project !== project || v.key !== "pgdata19")
    fail();
  if (!relatedContainers.length) {
    if (
      containers.some(
        (c) =>
          c.name === "streamer-server-19" ||
          (c.project === project && c.service === "server19"),
      )
    )
      fail();
    return "retained";
  }
  if (relatedContainers.length !== 1) fail();
  const [c] = relatedContainers;
  if (
    c.name !== "streamer-db-19" ||
    c.project !== project ||
    c.service !== "db19" ||
    c.image !== image ||
    c.mounts.length !== 1 ||
    c.mounts[0].type !== "volume" ||
    c.mounts[0].name !== volume ||
    c.mounts[0].destination !== "/var/lib/postgresql"
  )
    fail();
  return "existing";
}

export function assertSelection(layout, project, prefix) {
  if ((layout !== "existing" || prefix) && prefix !== project) {
    throw new Error(
      "Explicitly select the PostgreSQL 19 volume with STREAMER_POSTGRES19_PREFIX=" +
        project +
        " after inventory.",
    );
  }
}

function docker(args, env) {
  try {
    return execFileSync("docker", args, {
      encoding: "utf8",
      env,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error(
      "Cannot verify PostgreSQL layout with Docker; startup blocked.",
    );
  }
}

// A removed Compose container leaves its volume behind. Check the data
// read-only before allowing Compose to attach that explicitly selected volume.
export function verifyRetainedVolume(volume, environment, runDocker = docker) {
  if (!/^[a-z0-9][a-z0-9_-]*_pgdata19$/.test(volume))
    throw new Error("Invalid PostgreSQL volume.");
  try {
    const endpoint = environment.DOCKER_CONTEXT
      ? runDocker(
          ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
          environment,
        )
      : environment.DOCKER_HOST ||
        runDocker(
          ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
          environment,
        );
    if (!endpoint.startsWith("unix://") && !endpoint.startsWith("npipe://"))
      throw new Error("Local Docker is required.");
    runDocker(
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--no-healthcheck",
        "--user=postgres",
        "--label=streamer.layout-probe=true",
        "--mount",
        `type=volume,source=${volume},target=/var/lib/postgresql,readonly,volume-nocopy`,
        "--entrypoint=/bin/sh",
        POSTGRES_IMAGE,
        "-ec",
        'test ! -e /var/lib/postgresql/PG_VERSION && test ! -e /var/lib/postgresql/data/PG_VERSION && test "$(cat /var/lib/postgresql/19/docker/PG_VERSION 2>/dev/null)" = 19 && test -s /var/lib/postgresql/19/docker/global/pg_control',
      ],
      environment,
    );
  } catch {
    throw new Error(
      "Retained PostgreSQL volume could not be verified read-only; startup blocked.",
    );
  }
}

export function checkPostgresLayout(environment = process.env) {
  const probeEnv = {
    ...environment,
    STREAMER_POSTGRES19_PREFIX: "streamer",
  };
  const config = JSON.parse(
    docker(["compose", "config", "--format", "json"], probeEnv),
  );
  const project = config.name;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project))
    throw new Error("Invalid Compose project.");
  const volume = project + "_pgdata19";
  const env = { ...environment, STREAMER_POSTGRES19_PREFIX: project };
  const db = config.services?.db19;
  const server = config.services?.server19;
  if (
    config.services?.server ||
    server?.container_name !== "streamer-server-19" ||
    !server?.depends_on?.db19 ||
    db?.image !== POSTGRES_IMAGE ||
    db.container_name !== "streamer-db-19" ||
    db.volumes?.length !== 1 ||
    db.volumes[0].source !== "pgdata19" ||
    db.volumes[0].target !== "/var/lib/postgresql" ||
    config.volumes?.pgdata19?.name !==
      probeEnv.STREAMER_POSTGRES19_PREFIX + "_pgdata19"
  )
    throw new Error("Unexpected PostgreSQL Compose definition.");
  const ids = docker(["container", "ls", "-aq"], env)
    .split(/\s+/)
    .filter(Boolean);
  const containerFormat =
    '{"name":{{json .Name}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"image":{{json .Config.Image}},"mounts":[{{range $i, $m := .Mounts}}{{if $i}},{{end}}{"type":{{json $m.Type}},"name":{{json $m.Name}},"destination":{{json $m.Destination}}}{{end}}]}';
  const containers = ids.map((id) => {
    const c = JSON.parse(
      docker(["container", "inspect", "--format", containerFormat, id], env),
    );
    c.name = c.name.replace(/^\//, "");
    return c;
  });
  const names = docker(["volume", "ls", "-q"], env)
    .split(/\s+/)
    .filter(Boolean);
  const volumeFormat =
    '{"name":{{json .Name}},"project":{{json (index .Labels "com.docker.compose.project")}},"key":{{json (index .Labels "com.docker.compose.volume")}}}';
  const volumes = names.map((name) =>
    JSON.parse(
      docker(["volume", "inspect", "--format", volumeFormat, name], env),
    ),
  );
  const layout = assertLayout({
    project,
    volume,
    image: db.image,
    containers,
    volumes,
  });
  assertSelection(layout, project, environment.STREAMER_POSTGRES19_PREFIX);
  if (layout === "retained") verifyRetainedVolume(volume, env);
  return env;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    checkPostgresLayout();
    console.log("PostgreSQL layout verified.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
