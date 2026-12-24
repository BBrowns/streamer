"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  isLoopbackHostname,
  parseDatabaseTarget,
  parseEnvFile,
  prepareDevelopmentDatabase,
  preflightDatabase,
  resolveDatabaseConfiguration,
  startComposeDatabase,
  synchronizeDevelopmentSchema,
} = require("./dev-database.cjs");

test("parses quoted server environment values without changing URL fragments", () => {
  assert.deepEqual(
    parseEnvFile(
      [
        "# comment",
        'DATABASE_URL="postgresql://streamer:secret@127.0.0.1:5432/streamer_db?schema=public#fragment"',
        "STREAMER_DEV_DATABASE=external # separately managed",
      ].join("\n"),
    ),
    {
      DATABASE_URL:
        "postgresql://streamer:secret@127.0.0.1:5432/streamer_db?schema=public#fragment",
      STREAMER_DEV_DATABASE: "external",
    },
  );
});

test("recognizes only loopback PostgreSQL hosts as Compose-managed candidates", () => {
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("db"), false);
  assert.equal(isLoopbackHostname("postgres.example.test"), false);

  assert.deepEqual(
    parseDatabaseTarget(
      "postgresql://streamer:secret@[::1]:5433/streamer_db?schema=public",
    ),
    { hostname: "::1", port: 5433, isLoopback: true },
  );
});

test("uses process environment values over server/.env values", () => {
  const configuration = resolveDatabaseConfiguration({
    environment: {
      DATABASE_URL: "postgresql://user:secret@db.example.test:5432/external",
      STREAMER_DEV_DATABASE: "external",
    },
    fileEnvironment: {
      DATABASE_URL:
        "postgresql://streamer:streamer_dev@127.0.0.1:5432/streamer_db",
      STREAMER_DEV_DATABASE: "auto",
    },
  });

  assert.equal(configuration.mode, "external");
  assert.deepEqual(configuration.target, {
    hostname: "db.example.test",
    port: 5432,
    isLoopback: false,
  });
});

test("does not silently replace an explicitly blank DATABASE_URL from the shell", () => {
  assert.throws(
    () =>
      resolveDatabaseConfiguration({
        environment: { DATABASE_URL: "" },
        fileEnvironment: {
          DATABASE_URL:
            "postgresql://streamer:streamer_dev@127.0.0.1:5432/streamer_db",
        },
      }),
    /DATABASE_URL is not configured/,
  );
});

test("starts Compose only for an unavailable loopback database in auto mode", async () => {
  let startCalls = 0;
  const messages = [];
  const result = await preflightDatabase({
    configuration: {
      mode: "auto",
      target: { hostname: "127.0.0.1", port: 5432, isLoopback: true },
    },
    canConnect: async () => false,
    startDatabase: async () => {
      startCalls += 1;
    },
    waitForConnection: async () => true,
    log: (message) => messages.push(message),
  });

  assert.equal(startCalls, 1);
  assert.equal(result.action, "started-compose");
  assert.match(messages.join("\n"), /127\.0\.0\.1:5432/);
  assert.doesNotMatch(messages.join("\n"), /streamer_dev|secret/);
});

test("external mode never starts Compose for an unavailable loopback database", async () => {
  let startCalls = 0;

  await assert.rejects(
    preflightDatabase({
      configuration: {
        mode: "external",
        target: { hostname: "localhost", port: 5432, isLoopback: true },
      },
      canConnect: async () => false,
      startDatabase: async () => {
        startCalls += 1;
      },
      log: () => {},
    }),
    /prevents Docker Compose/,
  );

  assert.equal(startCalls, 0);
});

test("remote databases are never started through Docker Compose", async () => {
  let startCalls = 0;

  await assert.rejects(
    preflightDatabase({
      configuration: {
        mode: "auto",
        target: {
          hostname: "db.example.test",
          port: 5432,
          isLoopback: false,
        },
      },
      canConnect: async () => false,
      startDatabase: async () => {
        startCalls += 1;
      },
      log: () => {},
    }),
    /only manages loopback databases/,
  );

  assert.equal(startCalls, 0);
});

test("Compose startup addresses only the db service and waits for PostgreSQL", async () => {
  const commands = [];

  await startComposeDatabase({
    checkLayout: () => ({}),
    commandRunner: async (command, args) => {
      commands.push([command, args]);
      return 0;
    },
    log: () => {},
    now: () => 0,
  });

  assert.deepEqual(commands, [
    ["docker", ["compose", "up", "-d", "db19"]],
    [
      "docker",
      [
        "compose",
        "exec",
        "-T",
        "db19",
        "pg_isready",
        "-U",
        "streamer",
        "-d",
        "streamer_db",
      ],
    ],
  ]);
  assert.equal(
    commands.flat().includes("server"),
    false,
    "the local API container must not be started by the database helper",
  );
});

test("prepare blocks an ambiguous layout before starting Compose or synchronizing", async () => {
  const commands = [];
  await assert.rejects(
    prepareDevelopmentDatabase({
      configuration: {
        mode: "auto",
        target: { hostname: "localhost", port: 5432, isLoopback: true },
      },
      canConnect: async () => false,
      checkLayout: () => {
        throw new Error("PostgreSQL layout is existing or ambiguous");
      },
      commandRunner: async (...args) => {
        commands.push(args);
        return 0;
      },
      log: () => {},
    }),
    /PostgreSQL layout/,
  );
  assert.deepEqual(commands, []);
});

test("prepare synchronizes a reachable loopback development database", async () => {
  const commands = [];
  const messages = [];

  const result = await prepareDevelopmentDatabase({
    configuration: {
      mode: "auto",
      target: { hostname: "127.0.0.1", port: 5432, isLoopback: true },
    },
    canConnect: async () => true,
    commandRunner: async (command, args) => {
      commands.push([command, args]);
      return 0;
    },
    log: (message) => messages.push(message),
  });

  assert.equal(result.preflight.action, "connected");
  assert.equal(result.schema.action, "schema-synchronized");
  assert.deepEqual(commands, [
    ["npm", ["run", "db:push", "--workspace=server"]],
  ]);
  assert.match(messages.join("\n"), /schema is up to date/);
});

test("external mode never synchronizes a database implicitly", async () => {
  let commandCalls = 0;
  const result = await synchronizeDevelopmentSchema(
    {
      mode: "external",
      target: { hostname: "127.0.0.1", port: 5432, isLoopback: true },
    },
    {
      commandRunner: async () => {
        commandCalls += 1;
        return 0;
      },
      log: () => {},
    },
  );

  assert.equal(result.action, "schema-sync-skipped");
  assert.equal(commandCalls, 0);
});

test("remote databases never synchronize implicitly", async () => {
  let commandCalls = 0;
  const result = await synchronizeDevelopmentSchema(
    {
      mode: "auto",
      target: {
        hostname: "postgres.example.test",
        port: 5432,
        isLoopback: false,
      },
    },
    {
      commandRunner: async () => {
        commandCalls += 1;
        return 0;
      },
      log: () => {},
    },
  );

  assert.equal(result.action, "schema-sync-skipped");
  assert.equal(commandCalls, 0);
});

test("prepare stops when Prisma refuses a schema change", async () => {
  await assert.rejects(
    prepareDevelopmentDatabase({
      configuration: {
        mode: "compose",
        target: { hostname: "localhost", port: 5432, isLoopback: true },
      },
      canConnect: async () => true,
      commandRunner: async () => 1,
      log: () => {},
    }),
    /could not be synchronized/,
  );
});
