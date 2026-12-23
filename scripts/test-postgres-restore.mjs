import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  IMAGES,
  checkImage,
  docker,
  effectiveMount,
  inspectContainer,
  inspectVolume,
  recordAnonymousVolumes,
  sameVolume,
  validateCreate,
} from "./test-postgres-persistence.mjs";

export function assertNoInput(args) {
  if (args.length)
    throw new Error("No arguments or database URLs are accepted");
}

export function assertMajor(version, major) {
  if (Number(String(version).split(".")[0]) !== major)
    throw new Error("Unexpected PostgreSQL major");
}

export function assertEmptyTarget(tableCount) {
  if (tableCount !== 0) throw new Error("Restore target must be empty");
}

export function assertMount(major, data, intended, volume, mounts) {
  const expected =
    major === 17
      ? "/var/lib/postgresql/data"
      : major === 19
        ? "/var/lib/postgresql"
        : null;
  const expectedData =
    major === 17 ? expected : "/var/lib/postgresql/19/docker";
  const effective = effectiveMount(mounts, data);
  if (
    !expected ||
    typeof volume !== "string" ||
    !volume ||
    intended !== expected ||
    data !== expectedData ||
    effective?.Type !== "volume" ||
    effective.Name !== volume ||
    effective.Destination !== expected
  )
    throw new Error("Unsafe database mount");
}

function expectRejected(operation, message) {
  try {
    operation();
  } catch (error) {
    if (error.message === message) return true;
    throw error;
  }
  throw new Error("Negative control unexpectedly accepted");
}

function ordered(snapshot) {
  const groups = ["users", "library", "progress"];
  const result = {};
  for (const group of groups) {
    if (!Array.isArray(snapshot?.[group]))
      throw new Error("Missing snapshot group");
    const rows = [...snapshot[group]].sort((a, b) =>
      String(a.id).localeCompare(String(b.id), "en"),
    );
    if (
      new Set(rows.map((row) => row.id)).size !== rows.length ||
      rows.some((row) => !row.id)
    )
      throw new Error("Invalid or duplicate key");
    result[group] = rows;
  }
  const users = new Set(result.users.map((row) => row.id));
  for (const row of [...result.library, ...result.progress]) {
    if (!users.has(row.userId)) throw new Error("Broken user relation");
  }
  for (const row of result.progress) {
    if (
      !result.library.some(
        (item) =>
          item.userId === row.userId &&
          item.itemId === row.itemId &&
          item.type === row.type,
      )
    )
      throw new Error("Broken title relation");
  }
  return result;
}

export function compareSnapshots(before, after) {
  const a = ordered(before),
    b = ordered(after);
  if (!isDeepStrictEqual(a, b))
    throw new Error("Snapshot counts, keys, relations or values differ");
  return {
    counts: Object.fromEntries(
      Object.entries(a).map(([key, rows]) => [key, rows.length]),
    ),
    checksum: createHash("sha256").update(JSON.stringify(a)).digest("hex"),
  };
}

const label = "streamer.luna-a02.owner";
const random = () => randomBytes(16).toString("hex");
const mountsByMajor = {
  17: "/var/lib/postgresql/data",
  19: "/var/lib/postgresql",
};
const volumeNames = () =>
  new Set(docker(["volume", "ls", "--format", "{{.Name}}"]).split("\n"));
const containerNames = () =>
  new Set(
    docker(["container", "ls", "-a", "--format", "{{.Names}}"]).split("\n"),
  );

function cleanEnvironment() {
  const env = {};
  // Keep the toolchain reachable without inheriting application configuration.
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "SYSTEMROOT",
    "NVM_BIN",
    "npm_config_prefix",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.NODE_ENV = "test";
  env.JWT_SECRET = random() + random();
  env.LOG_LEVEL = "silent";
  return env;
}

function runNpm(args, env, timeout = 180000) {
  const result = spawnSync("npm", args, {
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0)
    throw new Error("Isolated npm command failed: " + args[1]);
  return (result.stdout ?? "").replace(/\x1b\[[0-9;]*m/g, "");
}

function sql(id, database, statement) {
  if (!/^luna_[a-z0-9_]+$/.test(database) && database !== "postgres")
    throw new Error("Invalid internal database name");
  const result = spawnSync(
    "docker",
    [
      "exec",
      id,
      "psql",
      "-X",
      "-U",
      "probe",
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-v",
      "VERBOSITY=sqlstate",
      "-tA",
      "-c",
      statement,
    ],
    {
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    const code =
      /ERROR:\s*([0-9A-Z]{5})/.exec(result.stderr ?? "")?.[1] ?? "unknown";
    throw new Error("Fixture SQL failed (" + code + ")");
  }
  return result.stdout.trim();
}

function snapshot(id, database) {
  const query = `SELECT json_build_object(
    'users', (SELECT coalesce(json_agg(t ORDER BY t.id), '[]'::json) FROM
      (SELECT id, email, display_name AS "displayName" FROM users) t),
    'library', (SELECT coalesce(json_agg(t ORDER BY t.id), '[]'::json) FROM
      (SELECT id, user_id AS "userId", type::text AS type, item_id AS "itemId", title FROM library_items) t),
    'progress', (SELECT coalesce(json_agg(t ORDER BY t.id), '[]'::json) FROM
      (SELECT id, user_id AS "userId", type::text AS type, item_id AS "itemId",
       season, episode, "current_time" AS "currentTime", duration, duration_source AS "durationSource", title
       FROM watch_progress) t))`;
  return JSON.parse(sql(id, database, query));
}

function tableCount(id, database) {
  return Number(
    sql(
      id,
      database,
      "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'",
    ),
  );
}

// PostgreSQL 19 catalogs NOT NULL constraints separately. Column nullability
// covers them on both majors; compare the remaining constraints by definition.
function schemaSignature(id, database) {
  return sql(
    id,
    database,
    `SELECT jsonb_build_object(
    'columns', (SELECT jsonb_agg(jsonb_build_array(table_name, column_name, data_type,
      udt_schema, udt_name, is_nullable, column_default, character_maximum_length,
      numeric_precision, numeric_scale, datetime_precision)
      ORDER BY table_name, ordinal_position)
      FROM information_schema.columns WHERE table_schema = 'public'),
    'constraints', (SELECT jsonb_agg(jsonb_build_array(r.relname, c.conname,
      c.contype, c.convalidated, pg_get_constraintdef(c.oid, true))
      ORDER BY r.relname, c.conname)
      FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public'
      AND c.contype IN ('p', 'u', 'f', 'c', 'x')),
    'indexes', (SELECT jsonb_agg(jsonb_build_array(tablename, indexname, indexdef)
      ORDER BY tablename, indexname) FROM pg_indexes WHERE schemaname = 'public'),
    'enums', (SELECT jsonb_agg(jsonb_build_array(t.typname, e.enumlabel)
      ORDER BY t.typname, e.enumsortorder)
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public')
  )::text`,
  );
}

function assertSameSchema(leftId, leftDb, rightId, rightDb) {
  const left = JSON.parse(schemaSignature(leftId, leftDb));
  const right = JSON.parse(schemaSignature(rightId, rightDb));
  const differences = Object.keys(left).filter(
    (key) => !isDeepStrictEqual(left[key], right[key]),
  );
  if (differences.length)
    throw new Error("Schema differs: " + differences.join(", "));
}

const permittedExternalSkip =
  "Live searchable add-on evidence returns The Matrix through TorrentClaw's deployed tc-search catalog";

export function assertSuiteResults(suite, report) {
  const unexpected = () => {
    throw new Error("Unexpected integration results: " + suite);
  };
  if (
    report?.success !== true ||
    !Array.isArray(report.testResults) ||
    report.testResults.length !== 1
  )
    unexpected();
  const result = report.testResults[0];
  if (
    typeof result?.name !== "string" ||
    basename(result.name) !== suite ||
    !Array.isArray(result.assertionResults)
  )
    unexpected();
  let passed = 0;
  let skipped = 0;
  for (const assertion of result.assertionResults) {
    if (assertion?.status === "passed") passed++;
    else if (
      assertion?.status === "skipped" &&
      suite === "search-addon.integration.test.ts" &&
      assertion.fullName === permittedExternalSkip
    )
      skipped++;
    else unexpected();
  }
  if (
    !passed ||
    skipped !== (suite === "search-addon.integration.test.ts" ? 1 : 0)
  )
    unexpected();
  return { passed, skipped };
}

function seed(id, database) {
  sql(
    id,
    database,
    `BEGIN;
    INSERT INTO users (id,email,password_hash,display_name,updated_at)
      VALUES ('user-1','fixture@example.test','synthetic-hash','Fixture', '2026-01-01');
    INSERT INTO library_items (id,user_id,type,item_id,title)
      VALUES ('item-1','user-1','movie','title-1','Synthetic title');
    INSERT INTO watch_progress (id,user_id,type,item_id,season,episode,"current_time",duration,title,duration_source)
      VALUES ('progress-1','user-1','movie','title-1',0,0,42,120,'Synthetic title','observed');
    COMMIT;`,
  );
}

function main() {
  assertNoInput(process.argv.slice(2));
  const owner = random(),
    password = random() + random();
  const containers = new Map(),
    volumes = new Map(),
    pending = new Map();
  const cleanupErrors = [],
    evidence = { migrations: {}, integration: [], cleanupErrors };
  let directory, dumpPath, failure;
  const reportPaths = [];

  function removeContainer(id) {
    const info = inspectContainer(id, label);
    if (info.id !== id || info.owner !== owner)
      throw new Error("Container ownership changed");
    const request = containers.get(id);
    if (!request) throw new Error("Missing container record");
    recordAnonymousVolumes(info, request, volumes, (name) =>
      inspectVolume(name, label),
    );
    docker(["container", "rm", "-f", id]);
    containers.delete(id);
  }

  function createVolume() {
    const name = "luna-a02-" + random();
    if (volumeNames().has(name)) throw new Error("Volume name exists");
    volumes.set(name, { name, created: null, owner, anonymous: false });
    docker(["volume", "create", "--label", label + "=" + owner, name]);
    const info = inspectVolume(name, label);
    if (info.owner !== owner || info.name !== name)
      throw new Error("Volume ownership mismatch");
    volumes.set(name, { ...info, anonymous: false });
    return name;
  }

  function createContainer(major, volume, options, declared) {
    const name = "luna-a02-" + random(),
      recorded = volumes.get(volume);
    if (
      !recorded ||
      recorded.anonymous ||
      !sameVolume(recorded, inspectVolume(volume, label))
    )
      throw new Error("Volume ownership changed");
    validateCreate(
      { image: IMAGES[major], name, volume },
      {
        image: IMAGES[major],
        expectedName: name,
        names: containerNames(),
        volumes: new Set([volume]),
      },
    );
    const mount = mountsByMajor[major],
      before = volumeNames();
    const request = { volume, mount, declared, before };
    pending.set(name, request);
    const id = docker([
      "container",
      "create",
      "--pull",
      "never",
      "--name",
      name,
      "--label",
      label + "=" + owner,
      "--mount",
      "type=volume,source=" +
        volume +
        ",target=" +
        mount +
        (options.tool ? ",readonly" : ""),
      ...options.args,
      IMAGES[major],
      ...(options.command ?? []),
    ]);
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new Error("Invalid container identity");
    containers.set(id, request);
    pending.delete(name);
    const info = inspectContainer(id, label);
    if (info.id !== id || info.owner !== owner)
      throw new Error("Container ownership mismatch");
    recordAnonymousVolumes(info, request, volumes, (name) =>
      inspectVolume(name, label),
    );
    return { id, volume, mount, mounts: info.mounts };
  }

  function startDatabase(major, declared) {
    const volume = createVolume();
    const db = createContainer(
      major,
      volume,
      {
        args: [
          "--publish",
          "127.0.0.1::5432",
          "--env",
          "POSTGRES_USER=probe",
          "--env",
          "POSTGRES_PASSWORD=" + password,
        ],
      },
      declared,
    );
    docker(["container", "start", db.id]);
    const deadline = Date.now() + 90000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        docker([
          "exec",
          db.id,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "probe",
          "-d",
          "postgres",
        ]);
        ready = true;
        break;
      } catch {
        // Synchronous bounded wait; no other work is active during startup.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
    }
    if (!ready) throw new Error("Database startup timeout");
    const version = sql(db.id, "postgres", "SHOW server_version");
    const data = sql(db.id, "postgres", "SHOW data_directory");
    assertMajor(version, major);
    assertMount(major, data, db.mount, volume, db.mounts);
    const ports = JSON.parse(
      docker([
        "container",
        "inspect",
        "--format",
        '{{json (index .NetworkSettings.Ports "5432/tcp")}}',
        db.id,
      ]),
    );
    if (
      ports?.length !== 1 ||
      ports[0].HostIp !== "127.0.0.1" ||
      !/^\d+$/.test(ports[0].HostPort)
    )
      throw new Error("Unexpected port binding");
    db.port = Number(ports[0].HostPort);
    evidence.migrations[major] = {
      version,
      dataDirectory: data,
      mount: db.mount,
      covered: true,
      loopback: true,
    };
    return db;
  }

  function url(db, name) {
    if (
      !/^luna_[a-z0-9_]+$/.test(name) ||
      !Number.isInteger(db.port) ||
      db.port < 1 ||
      db.port > 65535
    )
      throw new Error("Invalid fixture database");
    return (
      "postgresql://probe:" +
      password +
      "@127.0.0.1:" +
      db.port +
      "/" +
      name +
      "?schema=public"
    );
  }

  function createDatabase(db, name) {
    if (!/^luna_[a-z0-9_]+$/.test(name))
      throw new Error("Invalid database name");
    sql(db.id, "postgres", 'CREATE DATABASE "' + name + '"');
    assertEmptyTarget(tableCount(db.id, name));
  }

  function migrate(db, name, env) {
    runNpm(["run", "db:migrate:deploy", "--workspace=server"], {
      ...env,
      DATABASE_URL: url(db, name),
    });
    const applied = Number(
      sql(
        db.id,
        name,
        'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
      ),
    );
    const expected = readdirSync("server/prisma/migrations", {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory()).length;
    if (applied !== expected || applied < 1)
      throw new Error("Migration count mismatch");
    return applied;
  }

  try {
    assertNoInput(process.argv.slice(2));
    const endpoint = process.env.DOCKER_CONTEXT
      ? docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
      : process.env.DOCKER_HOST ||
        docker([
          "context",
          "inspect",
          "--format",
          "{{.Endpoints.docker.Host}}",
        ]);
    if (!endpoint.startsWith("unix://") && !endpoint.startsWith("npipe://"))
      throw new Error("Local Docker context required");
    docker(["info", "--format", "{{.ServerVersion}}"]);
    const configs = { 17: checkImage(17), 19: checkImage(19) };
    const env = cleanEnvironment();
    const source = startDatabase(17, configs[17].volumes);
    const target = startDatabase(19, configs[19].volumes);
    createDatabase(source, "luna_source");
    evidence.migrations.source = migrate(source, "luna_source", env);
    seed(source.id, "luna_source");
    const before = snapshot(source.id, "luna_source");
    if (
      before.users.length !== 1 ||
      before.library.length !== 1 ||
      before.progress.length !== 1
    )
      throw new Error("Synthetic seed missing");
    evidence.before = compareSnapshots(before, before);

    createDatabase(target, "luna_zero");
    evidence.migrations.zero = migrate(target, "luna_zero", env);
    assertSameSchema(source.id, "luna_source", target.id, "luna_zero");
    const zero = snapshot(target.id, "luna_zero");
    if (Object.values(zero).some((rows) => rows.length))
      throw new Error("Fresh database is populated");
    evidence.migrations.zeroSchemaMatches = true;

    // Apply the historical migration prefix to a separate database, populate
    // it, then let Prisma deploy the pending migration over the existing rows.
    createDatabase(target, "luna_upgrade");
    const migrations = readdirSync("server/prisma/migrations", {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    if (
      migrations.length < 2 ||
      migrations.some((name) => !/^[0-9]{14}_[a-z0-9_]+$/.test(name))
    )
      throw new Error("Unexpected migration inventory");
    for (const migration of migrations.slice(0, -1)) {
      const statement = readFileSync(
        "server/prisma/migrations/" + migration + "/migration.sql",
        "utf8",
      );
      sql(target.id, "luna_upgrade", statement);
      runNpm(
        [
          "exec",
          "--workspace=server",
          "--offline",
          "--",
          "prisma",
          "migrate",
          "resolve",
          "--applied",
          migration,
        ],
        { ...env, DATABASE_URL: url(target, "luna_upgrade") },
      );
    }
    seed(target.id, "luna_upgrade");
    const upgradeBefore = snapshot(target.id, "luna_upgrade");
    if (
      upgradeBefore.users.length !== 1 ||
      upgradeBefore.library.length !== 1 ||
      upgradeBefore.progress.length !== 1
    )
      throw new Error("Populated migration fixture missing");
    const upgraded = migrate(target, "luna_upgrade", env);
    const upgradeAfter = snapshot(target.id, "luna_upgrade");
    assertSameSchema(source.id, "luna_source", target.id, "luna_upgrade");
    evidence.migrations.populatedUpgrade = {
      priorApplied: migrations.length - 1,
      applied: upgraded,
      preserved: compareSnapshots(upgradeBefore, upgradeAfter),
      schemaMatches: true,
    };

    directory = mkdtempSync(join(tmpdir(), "streamer-luna-a02-"));
    dumpPath = join(directory, "fixture.dump");
    // Run the 19 client in the source network namespace. Its own volume is read-only.
    const toolVolume = createVolume();
    const tool = createContainer(
      19,
      toolVolume,
      {
        tool: true,
        args: [
          "--network",
          "container:" + source.id,
          "--env",
          "PGPASSWORD=" + password,
          "--entrypoint",
          "pg_dump",
        ],
        command: [
          "-h",
          "127.0.0.1",
          "-p",
          "5432",
          "-U",
          "probe",
          "-d",
          "luna_source",
          "--format=custom",
          "--no-owner",
          "--no-acl",
        ],
      },
      configs[19].volumes,
    );
    const toolVersions = ["pg_dump", "pg_restore"].map((toolName) =>
      docker(["exec", target.id, toolName, "--version"]),
    );
    if (toolVersions.some((version) => !/\b19\./.test(version)))
      throw new Error("Unexpected dump or restore tool major");
    let dump;
    try {
      dump = execFileSync("docker", ["container", "start", "-a", tool.id], {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120000,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      throw new Error("Logical dump failed");
    }
    if (dump.length < 100) throw new Error("Invalid logical dump");
    writeFileSync(dumpPath, dump, { mode: 0o600, flag: "wx" });
    evidence.dumpBytes = dump.length;
    evidence.toolMajor = 19;
    createDatabase(target, "luna_restore");
    assertMount(
      19,
      sql(target.id, "postgres", "SHOW data_directory"),
      target.mount,
      target.volume,
      target.mounts,
    );
    assertEmptyTarget(tableCount(target.id, "luna_restore"));
    restore(target.id, "luna_restore", readFileSync(dumpPath), true);
    evidence.after = compareSnapshots(
      before,
      snapshot(target.id, "luna_restore"),
    );
    assertSameSchema(source.id, "luna_source", target.id, "luna_restore");
    evidence.restoredSchemaMatches = true;
    const targetData = sql(target.id, "postgres", "SHOW data_directory");
    evidence.negativeControls = {
      wrongMajor: expectRejected(
        () => assertMajor("19.0", 17),
        "Unexpected PostgreSQL major",
      ),
      legacyMount: expectRejected(
        () =>
          assertMount(
            19,
            targetData,
            "/var/lib/postgresql/data",
            target.volume,
            target.mounts,
          ),
        "Unsafe database mount",
      ),
      populatedTarget: expectRejected(
        () => assertEmptyTarget(tableCount(target.id, "luna_restore")),
        "Restore target must be empty",
      ),
    };

    createDatabase(target, "luna_interrupted");
    assertEmptyTarget(tableCount(target.id, "luna_interrupted"));
    const interrupted = restore(
      target.id,
      "luna_interrupted",
      dump.subarray(0, Math.floor(dump.length * 0.65)),
      false,
    );
    if (!interrupted || tableCount(target.id, "luna_interrupted") !== 0)
      throw new Error("Interrupted restore did not roll back");
    evidence.interrupted = {
      rejected: true,
      targetRolledBack: true,
      sourceReadable: compareSnapshots(
        before,
        snapshot(source.id, "luna_source"),
      ),
    };

    // Unit suites parse DATABASE_URL at import time. Give them a separate,
    // empty fixture database, keeping the restored target and source untouched.
    createDatabase(source, "luna_unit");
    const unitOutput = runNpm(["run", "test:unit", "--workspace=server"], {
      ...env,
      DATABASE_URL: url(source, "luna_unit"),
    });
    const unitPassed = Number(
      unitOutput.match(/Tests\s+(\d+) passed/)?.[1] ?? 0,
    );
    if (!unitPassed || /\d+ skipped/.test(unitOutput))
      throw new Error("Unexpected server unit test results");
    evidence.serverUnit = { passed: unitPassed, isolated: true };

    const suites = readdirSync("server/tests")
      .filter((file) => file.endsWith(".integration.test.ts"))
      .sort();
    if (!suites.length) throw new Error("No integration suites found");
    for (const [major, db] of [
      [17, source],
      [19, target],
    ]) {
      for (let index = 0; index < suites.length; index++) {
        const name = "luna_test_" + major + "_" + index;
        createDatabase(db, name);
        const reportPath = join(
          directory,
          "integration-" + major + "-" + index + ".json",
        );
        reportPaths.push(reportPath);
        runNpm(
          [
            "run",
            "test:server:integration",
            "--",
            "tests/" + suites[index],
            "--",
            "--reporter=json",
            "--outputFile=" + reportPath,
          ],
          {
            ...env,
            STREAMER_TEST_DATABASE_URL: url(db, name),
          },
        );
        const { passed, skipped } = assertSuiteResults(
          suites[index],
          JSON.parse(readFileSync(reportPath, "utf8")),
        );
        evidence.integration.push({
          major,
          suite: suites[index],
          passed,
          skipped,
          isolated: true,
        });
      }
    }
  } catch (error) {
    failure =
      error.message === "Command failed" ? "Docker tool failed" : error.message;
  } finally {
    for (const [name, request] of pending) {
      try {
        if (!containerNames().has(name)) continue;
        const info = inspectContainer(name, label);
        if (info.owner !== owner) throw new Error("Ownership changed");
        containers.set(info.id, request);
      } catch {
        cleanupErrors.push("container-name:" + name);
      }
    }
    for (const id of containers.keys()) {
      try {
        removeContainer(id);
      } catch {
        cleanupErrors.push("container:" + id);
      }
    }
    for (const [name, recorded] of volumes) {
      try {
        if (!recorded.anonymous && !volumeNames().has(name)) continue;
        const current = inspectVolume(name, label);
        const matches = recorded.created
          ? sameVolume(recorded, current)
          : !recorded.anonymous &&
            current.name === name &&
            current.owner === owner;
        if (!matches || (!recorded.anonymous && current.owner !== owner))
          throw new Error("Ownership changed");
        docker(["volume", "rm", name]);
      } catch {
        cleanupErrors.push("volume:" + name);
      }
    }
    for (const reportPath of reportPaths) {
      try {
        unlinkSync(reportPath);
      } catch (error) {
        if (error.code !== "ENOENT") cleanupErrors.push("integration-report");
      }
    }
    if (dumpPath) {
      try {
        unlinkSync(dumpPath);
      } catch (error) {
        if (error.code !== "ENOENT") cleanupErrors.push("dump");
      }
    }
    if (directory) {
      try {
        rmdirSync(directory);
      } catch {
        cleanupErrors.push("dump-directory");
      }
    }
    console.log(
      JSON.stringify({ ...evidence, ...(failure ? { failure } : {}) }, null, 2),
    );
  }
  if (failure || cleanupErrors.length) process.exitCode = 1;
}

function restore(id, database, dump, mustSucceed) {
  if (!/^luna_(restore|interrupted)$/.test(database))
    throw new Error("Invalid restore destination");
  const result = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      id,
      "pg_restore",
      "-U",
      "probe",
      "-d",
      database,
      "--single-transaction",
      "--exit-on-error",
      "--no-owner",
      "--no-acl",
    ],
    {
      input: dump,
      timeout: 120000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.status === null)
    throw new Error("Restore process failed");
  if (mustSucceed && result.status !== 0) throw new Error("Restore failed");
  if (
    !mustSucceed &&
    (result.status === 0 ||
      !/end of file|could not read|input file|unexpected|invalid archive|could not find block/i.test(
        String(result.stderr),
      ))
  )
    throw new Error(
      "Interrupted restore did not fail as an incomplete archive",
    );
  return result.status !== 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch {
    console.error("No arguments or database URLs are accepted");
    process.exitCode = 1;
  }
}
