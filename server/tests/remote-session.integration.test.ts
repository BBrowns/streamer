import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import type { Hono } from "hono";
import jwt from "jsonwebtoken";

const redisImage =
  "redis:7-alpine@sha256:ff02b58f971e7d7d156a1267e283fcbbeee91773b6aa36c49dac28ecfe28eadf";
const secret = "synthetic-remote-session-test-secret";
let container: StartedTestContainer | undefined;
let app: Hono;
let redis: NonNullable<(typeof import("../src/services/redis.js"))["redis"]>;
let disconnect: (typeof import("../src/services/redis.js"))["disconnectRedis"];
let broadcast: ReturnType<typeof vi.spyOn>;

function request(
  user: string,
  method: string,
  body?: unknown,
  device = "device-1",
) {
  const token = jwt.sign(
    { userId: user, email: "fixture@example.test", sid: "test-session" },
    secret,
    { expiresIn: "15m" },
  );
  return app.request("/api/sessions" + (method === "POST" ? "/update" : ""), {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "X-Device-Id": device,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function makeApp() {
  const { Hono } = await import("hono");
  const { SessionService } =
    await import("../src/modules/auth/session.service.js");
  vi.spyOn(SessionService, "heartbeat").mockResolvedValue(1);
  const { syncService } = await import("../src/modules/sync/sync.service.js");
  const observer = vi.spyOn(syncService, "broadcast");
  const { sessionRouter } =
    await import("../src/modules/sessions/session.routes.js");
  const { errorHandler } =
    await import("../src/middleware/error.middleware.js");
  const result = new Hono();
  result.onError(errorHandler);
  result.route("/api/sessions", sessionRouter);
  return { app: result, broadcast: observer };
}

describe("remote device sessions", () => {
  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("JWT_SECRET", secret);
    container = await new GenericContainer(redisImage)
      .withExposedPorts(6379)
      .withStartupTimeout(120_000)
      .start();
    vi.stubEnv(
      "REDIS_URL",
      "redis://" + container.getHost() + ":" + container.getMappedPort(6379),
    );
    const redisModule = await import("../src/services/redis.js");
    disconnect = redisModule.disconnectRedis;
    expect(await redisModule.connectRedis()).toBe("connected");
    if (!redisModule.redis) throw new Error("Redis not configured");
    redis = redisModule.redis;
    ({ app, broadcast } = await makeApp());
  }, 120_000);

  afterAll(async () => {
    try {
      await disconnect?.();
    } finally {
      try {
        await container?.stop();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }
  }, 120_000);

  it("merges validated updates, renews TTL and broadcasts only to the owner", async () => {
    expect(
      (
        await request("user-1", "POST", {
          status: "playing",
          itemId: "title-1",
          position: 10,
        })
      ).status,
    ).toBe(200);
    const key = "playback:session:user-1:device-1";
    expect(await redis.ttl(key)).toBeGreaterThan(86390);
    await redis.expire(key, 60);
    await redis.expire("playback:user-sessions:user-1", 60);
    expect((await request("user-1", "POST", { position: 20 })).status).toBe(
      200,
    );
    expect(await redis.ttl(key)).toBeGreaterThan(86390);
    expect(await redis.ttl("playback:user-sessions:user-1")).toBeGreaterThan(
      86390,
    );
    const result = await request("user-1", "GET");
    expect(result.status).toBe(200);
    const body = (await result.json()) as { sessions: unknown[] };
    expect(body.sessions).toEqual([
      expect.objectContaining({
        deviceId: "device-1",
        status: "playing",
        itemId: "title-1",
        position: 20,
      }),
    ]);
    expect(await (await request("user-2", "GET")).json()).toEqual({
      sessions: [],
    });
    expect(broadcast).toHaveBeenLastCalledWith("user-1", "SESSION_UPDATE", {
      sessions: body.sessions,
    });
  });

  it("rejects a body deviceId without writing or broadcasting", async () => {
    const key = "playback:session:user-1:device-1";
    const before = await redis.get(key);
    const calls = broadcast.mock.calls.length;
    expect(
      (
        await request("user-1", "POST", {
          deviceId: "other-device",
          status: "idle",
        })
      ).status,
    ).toBe(400);
    expect(await redis.get(key)).toBe(before);
    expect(await redis.exists("playback:session:user-1:other-device")).toBe(0);
    expect(broadcast.mock.calls.length).toBe(calls);
  });

  it("keeps the test-mode fallback when Redis is not configured", async () => {
    await disconnect();
    vi.restoreAllMocks();
    vi.resetModules();
    vi.stubEnv("REDIS_URL", "");
    ({ app, broadcast } = await makeApp());
    const redisModule = await import("../src/services/redis.js");
    expect(await redisModule.connectRedis()).toBe("not_configured");
    expect(
      (await request("user-3", "POST", { status: "playing" })).status,
    ).toBe(200);
    expect(await (await request("user-3", "GET")).json()).toEqual({
      sessions: [],
    });
    expect(broadcast).not.toHaveBeenCalled();
  });
});
