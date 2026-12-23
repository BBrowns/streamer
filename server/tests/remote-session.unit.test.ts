import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  redis: null as null | { get: ReturnType<typeof vi.fn> },
}));
const broadcast = vi.hoisted(() => vi.fn());
vi.mock("../src/config/logger.js", () => ({
  logger: { warn: vi.fn(), debug: vi.fn() },
}));
vi.mock("../src/services/redis.js", () => ({
  get redis() {
    return state.redis;
  },
}));
vi.mock("../src/modules/sync/sync.service.js", () => ({
  syncService: { broadcast },
}));

import { sessionService } from "../src/modules/sessions/session.service.js";

describe("remote session storage boundary", () => {
  it("does not write or broadcast when Redis is unconfigured", async () => {
    state.redis = null;
    await expect(
      sessionService.updateSession("user-1", "device-1", { status: "playing" }),
    ).resolves.toBeUndefined();
    await expect(sessionService.getSessions("user-1")).resolves.toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("strictly validates update data before accessing storage", async () => {
    const get = vi.fn();
    state.redis = { get };
    try {
      await expect(
        sessionService.updateSession("user-1", "device-1", {
          deviceId: "other",
        } as never),
      ).rejects.toThrow();
      expect(get).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      state.redis = null;
    }
  });
});
