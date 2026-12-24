import { api } from "../../api";
import { streamEngineManager } from "../../streamEngine/StreamEngineManager";
import { getBridgeClient } from "../../bridge/BridgeClient";
import { usePlayerStore } from "../../../stores/playerStore";
import { useAuthStore } from "../../../stores/authStore";
import {
  makePlaybackPlan,
  makePlannedMediaCandidate,
} from "../../../test-utils/playbackPlan";
import {
  createPlaybackPlan,
  getPlaybackPlan,
  getPlaybackPlanAfterPartialDiscovery,
  getPlaybackPlanWithBridgeRetry,
  getReadyPlanStreams,
  prefetchPlaybackPlan,
  resetPlaybackPlanCacheForTests,
  resolvePlaybackPlan,
  resolveFirstPlayablePlanStream,
} from "../PlaybackPlanService";

jest.mock("../../api", () => ({
  api: {
    post: jest.fn(),
  },
}));
jest.mock("../../streamEngine/bridgeReadinessRuntime", () => ({
  ensureBridgeReadiness: jest.fn(async () => {
    const {
      streamEngineManager: manager,
    } = require("../../streamEngine/StreamEngineManager");
    return {
      bridgeAvailable:
        manager.bridgeAvailable || (await manager.detectBridge()),
    };
  }),
}));

jest.mock("../../streamEngine/StreamEngineManager", () => ({
  streamEngineManager: {
    bridgeStatus: "available",
    getBridgeSnapshot: jest.fn(() => ({
      available: false,
      status: "available",
      diagnostics: { status: "available" },
      url: "http://192.168.1.25:11470",
    })),
    subscribeBridge: jest.fn(() => jest.fn()),
    getBridgeUrl: jest.fn(() => "http://192.168.1.25:11470"),
    getBridgeDiagnostics: jest.fn(() => ({
      status: "available",
      url: "http://192.168.1.25:11470",
    })),
    detectBridge: jest.fn(() => Promise.resolve(true)),
    getPlaybackUri: jest.fn(),
  },
}));

jest.mock("../../bridge/BridgeClient", () => {
  class MockBridgeClientError extends Error {}
  return {
    BridgeClientError: MockBridgeClientError,
    getBridgeClient: jest.fn(),
  };
});

describe("PlaybackPlanService", () => {
  const getPlaybackUri =
    streamEngineManager.getPlaybackUri as jest.MockedFunction<
      typeof streamEngineManager.getPlaybackUri
    >;

  beforeEach(() => {
    resetPlaybackPlanCacheForTests();
    jest.clearAllMocks();
    useAuthStore.setState({
      isAuthenticated: true,
      isHydrated: true,
      credentialsHydrated: true,
      streamServerToken: null,
    });
    (streamEngineManager as any).bridgeAvailable = false;
    (streamEngineManager as any).bridgeStatus = "available";
    (
      streamEngineManager.getBridgeUrl as jest.MockedFunction<
        typeof streamEngineManager.getBridgeUrl
      >
    ).mockReturnValue("http://192.168.1.25:11470");
    (
      streamEngineManager.getBridgeDiagnostics as jest.MockedFunction<
        typeof streamEngineManager.getBridgeDiagnostics
      >
    ).mockReturnValue({
      status: "available",
      url: "http://192.168.1.25:11470",
    });
    usePlayerStore.setState({
      preferredQualities: ["2160p", "1080p", "720p", "480p"],
      preferredAudioLang: null,
      preferredSubtitleLang: null,
      autoPlayNext: true,
    });
    (getBridgeClient as jest.Mock).mockReturnValue({
      negotiate: jest.fn().mockResolvedValue({
        kind: "v1",
        hello: {
          protocol: {
            name: "streamer-bridge",
            current: 1,
            supported: [1],
          },
        },
      }),
      getCapabilities: jest.fn().mockResolvedValue({
        protocolVersion: 1,
        health: "ready",
        capabilities: {
          jobs: {
            deliveries: [
              { delivery: "range-http", available: true },
              { delivery: "progressive-fmp4", available: true },
              { delivery: "seekable-cache", available: true },
            ],
          },
          cast: { available: true },
        },
      }),
    });
  });

  afterEach(() => {
    resetPlaybackPlanCacheForTests();
    jest.useRealTimers();
  });

  it("sends exact selected qualities and their upper bound to the planner", async () => {
    usePlayerStore.setState({ preferredQualities: ["2160p", "1080p"] });
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt123", action: "play" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan/v3",
      expect.objectContaining({
        version: 3,
        deviceProfile: expect.objectContaining({
          maxQuality: "2160p",
        }),
        preferences: {
          allowedQualities: ["2160p", "1080p"],
        },
      }),
    );
  });

  it("does not expose persisted zero episode sentinels to the planner", async () => {
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      }),
    });

    await createPlaybackPlan({
      type: "movie",
      id: "tt123",
      season: 0,
      episode: 0,
      action: "play",
    } as any);

    const payload = (api.post as jest.Mock).mock.calls[0][1];
    expect(payload).not.toHaveProperty("season");
    expect(payload).not.toHaveProperty("episode");
  });

  it("keeps all four selectable qualities as an exact allowlist", async () => {
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt123", action: "play" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan/v3",
      expect.objectContaining({
        preferences: {
          allowedQualities: ["2160p", "1080p", "720p", "480p"],
        },
      }),
    );
  });

  it("fails closed without advertising an unsupported bridge", async () => {
    (streamEngineManager as any).bridgeStatus = "unsupported";
    (
      streamEngineManager.getBridgeDiagnostics as jest.MockedFunction<
        typeof streamEngineManager.getBridgeDiagnostics
      >
    ).mockReturnValue({
      status: "unsupported",
      url: "http://192.168.1.25:11470",
      reason: "native-architecture-mismatch",
      message: "node-datachannel was installed for another arch",
    });
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "bridgeUnavailable",
        userMessage: "Bridge is unavailable.",
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt123", action: "play" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan/v3",
      expect.objectContaining({
        version: 3,
        executionNodes: [
          expect.objectContaining({ executionTarget: "on-device" }),
        ],
      }),
    );
    expect((api.post as jest.Mock).mock.calls[0][1]).not.toHaveProperty(
      "bridge",
    );
  });

  it("does not probe bridge capabilities before browser pairing", async () => {
    useAuthStore.setState({ streamServerToken: null });
    (
      streamEngineManager.getBridgeDiagnostics as jest.MockedFunction<
        typeof streamEngineManager.getBridgeDiagnostics
      >
    ).mockReturnValue({
      status: "available",
      url: "http://192.168.1.25:11470",
      auth: { required: true, configured: true },
    });
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "needsBridge",
        userMessage: "Pair the browser with the desktop bridge.",
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt-auth", action: "play" });

    expect(getBridgeClient).not.toHaveBeenCalled();
    expect((api.post as jest.Mock).mock.calls[0][1].executionNodes).toEqual([
      expect.objectContaining({ executionTarget: "on-device" }),
    ]);
  });

  it("includes the local audio language preference when requesting a playback plan", async () => {
    usePlayerStore.setState({
      preferredAudioLang: "es",
      preferredSubtitleLang: "nl",
    });
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt123", action: "play" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan/v3",
      expect.objectContaining({
        preferences: expect.objectContaining({
          preferredAudioLanguage: "es",
          preferredSubtitleLanguage: "nl",
        }),
      }),
    );
  });

  it("keeps the quality allowlist while omitting invalid bridge URLs from v3", async () => {
    usePlayerStore.setState({
      preferredAudioLang: null,
      preferredSubtitleLang: null,
    });
    (
      streamEngineManager.getBridgeUrl as jest.MockedFunction<
        typeof streamEngineManager.getBridgeUrl
      >
    ).mockReturnValue("https://bridge.example.com");
    (
      streamEngineManager.getBridgeDiagnostics as jest.MockedFunction<
        typeof streamEngineManager.getBridgeDiagnostics
      >
    ).mockReturnValue({
      status: "wrong-url",
      url: "https://bridge.example.com",
      reason: "not-local-or-lan",
    });
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      }),
    });

    await createPlaybackPlan({ type: "movie", id: "tt123", action: "play" });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan/v3",
      expect.objectContaining({
        preferences: {
          allowedQualities: ["2160p", "1080p", "720p", "480p"],
        },
      }),
    );
    const payload = (api.post as jest.Mock).mock.calls[0][1];
    expect(payload).not.toHaveProperty("bridge");
    expect(payload.executionNodes).toEqual([
      expect.objectContaining({ executionTarget: "on-device" }),
    ]);
  });

  it("falls back to planner v2 only when the v3 endpoint is unsupported", async () => {
    const plan = makePlaybackPlan({ state: "notFound" });
    (api.post as jest.Mock)
      .mockRejectedValueOnce({ response: { status: 404 } })
      .mockResolvedValueOnce({ data: plan });

    await expect(
      createPlaybackPlan({ type: "movie", id: "tt-v2", action: "play" }),
    ).resolves.toEqual(plan);

    expect((api.post as jest.Mock).mock.calls.map((call) => call[0])).toEqual([
      "/api/playback/plan/v3",
      "/api/playback/plan",
    ]);
    expect((api.post as jest.Mock).mock.calls[1][2]).toEqual({
      headers: {
        "X-Playback-Planner-Compatibility": "v3-unsupported-fallback",
      },
    });
  });

  it("uses planner v2 when bridge negotiation explicitly selects legacy", async () => {
    (getBridgeClient as jest.Mock).mockReturnValue({
      negotiate: jest.fn().mockResolvedValue({ kind: "legacy" }),
    });
    const plan = makePlaybackPlan({ state: "notFound" });
    (api.post as jest.Mock).mockResolvedValueOnce({ data: plan });

    await createPlaybackPlan({
      type: "movie",
      id: "tt-legacy",
      action: "play",
    });

    expect(api.post).toHaveBeenCalledWith(
      "/api/playback/plan",
      expect.objectContaining({ bridge: expect.any(Object) }),
      {
        headers: {
          "X-Playback-Planner-Compatibility": "legacy-negotiated",
        },
      },
    );
  });

  it("rejects malformed planner responses at the client boundary", async () => {
    (api.post as jest.Mock).mockResolvedValueOnce({
      data: { state: "ready" },
    });

    await expect(
      createPlaybackPlan({ type: "movie", id: "tt123", action: "play" }),
    ).rejects.toThrow();
  });

  it("coalesces concurrent planner callers and reuses the short-lived plan cache", async () => {
    const candidate = makePlannedMediaCandidate();
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    (api.post as jest.Mock).mockResolvedValue({ data: plan });
    const input = {
      type: "movie" as const,
      id: "tt-coalesced",
      action: "play" as const,
    };

    const [first, second] = await Promise.all([
      getPlaybackPlan(input),
      getPlaybackPlan(input),
    ]);
    const cached = await getPlaybackPlan(input);

    expect(first).toEqual(plan);
    expect(second).toEqual(plan);
    expect(cached).toEqual(plan);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("starts one bridge detection while concurrent plans are requested", async () => {
    const candidate = makePlannedMediaCandidate();
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    (api.post as jest.Mock).mockResolvedValue({ data: plan });

    await Promise.all([
      getPlaybackPlanWithBridgeRetry({
        type: "movie",
        id: "tt-bridge-one",
        action: "play",
      }),
      getPlaybackPlanWithBridgeRetry({
        type: "movie",
        id: "tt-bridge-two",
        action: "play",
      }),
    ]);

    expect(streamEngineManager.detectBridge).toHaveBeenCalledTimes(1);
  });

  it("reuses a complete prefetched plan for Play Best", async () => {
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "direct",
        selectedCandidate: makePlannedMediaCandidate(),
        fallbackCandidates: [],
      },
    });
    (api.post as jest.Mock).mockResolvedValue({ data: plan });
    const input = {
      type: "movie" as const,
      id: "tt-prefetched-complete",
      action: "play" as const,
    };

    await expect(prefetchPlaybackPlan(input)).resolves.toEqual(plan);
    await expect(getPlaybackPlanAfterPartialDiscovery(input)).resolves.toEqual(
      plan,
    );

    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it("keeps a confirmed bridge ready while a direct plan is requested", async () => {
    (streamEngineManager as any).bridgeAvailable = true;
    const candidate = makePlannedMediaCandidate();
    (api.post as jest.Mock).mockResolvedValue({
      data: makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: candidate,
          fallbackCandidates: [],
        },
      }),
    });

    await getPlaybackPlanWithBridgeRetry({
      type: "movie",
      id: "tt-confirmed-bridge",
      action: "cast",
    });

    expect(streamEngineManager.detectBridge).not.toHaveBeenCalled();
  });

  it("lets a cancelled Play abort an attached Detail prefetch", async () => {
    let requestSignal: AbortSignal | undefined;
    (api.post as jest.Mock).mockImplementation(
      (_url: string, _payload: unknown, config?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          requestSignal = config?.signal;
          config?.signal?.addEventListener(
            "abort",
            () => {
              const error = new Error("cancelled");
              error.name = "CanceledError";
              reject(error);
            },
            { once: true },
          );
        }),
    );
    const input = {
      type: "movie" as const,
      id: "tt-cancel",
      action: "play" as const,
    };
    const prefetchController = new AbortController();
    const playerController = new AbortController();

    const prefetched = prefetchPlaybackPlan(input, prefetchController.signal);
    const playerPlan = getPlaybackPlan(input, {
      signal: playerController.signal,
    });
    playerController.abort();

    await expect(playerPlan).rejects.toMatchObject({ name: "AbortError" });
    await expect(prefetched).resolves.toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(requestSignal).toBeUndefined();
  });

  it("force-refreshes a partial plan until the warmed cache returns complete", async () => {
    jest.useFakeTimers();
    const candidate = makePlannedMediaCandidate();
    const partial = makePlaybackPlan({
      state: "ready",
      sourceDiscovery: { status: "partial", usableCandidateCount: 1 },
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    const complete = makePlaybackPlan({
      state: "ready",
      sourceDiscovery: { status: "complete", usableCandidateCount: 1 },
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    (api.post as jest.Mock)
      .mockResolvedValueOnce({ data: partial })
      .mockResolvedValueOnce({ data: complete });

    const planPromise = getPlaybackPlanAfterPartialDiscovery({
      type: "movie",
      id: "tt-partial",
      action: "play",
    });

    await jest.advanceTimersByTimeAsync(750);

    await expect(planPromise).resolves.toEqual(complete);
    expect(api.post).toHaveBeenCalledTimes(2);
  });

  it("does not let an older partial in-flight response overwrite a forced refresh", async () => {
    const candidate = makePlannedMediaCandidate();
    const partial = makePlaybackPlan({
      state: "ready",
      sourceDiscovery: { status: "partial", usableCandidateCount: 1 },
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    const complete = makePlaybackPlan({
      state: "ready",
      sourceDiscovery: { status: "complete", usableCandidateCount: 1 },
      plan: {
        mode: "direct",
        selectedCandidate: candidate,
        fallbackCandidates: [],
      },
    });
    const resolveRequests: Array<(value: { data: unknown }) => void> = [];
    (api.post as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequests.push(resolve);
        }),
    );
    const input = {
      type: "movie" as const,
      id: "tt-force",
      action: "play" as const,
    };

    const initial = getPlaybackPlan(input);
    const forced = getPlaybackPlan(input, { forceRefresh: true });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(resolveRequests).toHaveLength(2);

    resolveRequests[1]({ data: complete });
    await expect(forced).resolves.toEqual(complete);
    resolveRequests[0]({ data: partial });
    await expect(initial).resolves.toEqual(partial);

    await expect(getPlaybackPlan(input)).resolves.toEqual(complete);
  });

  it("returns selected and fallback streams in planner order", () => {
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "bridge",
        playbackUrl: "http://bridge.test/api/gateway/jobs/job-1/stream",
        selectedCandidate: makePlannedMediaCandidate({
          id: "torrent-1",
          kind: "torrent",
          stream: { infoHash: "torrent-1", title: "Torrent source" },
          requiresBridge: true,
        }),
        fallbackCandidates: [
          makePlannedMediaCandidate({
            id: "direct-1",
            kind: "direct",
            stream: {
              url: "https://cdn.example.test/movie.mp4",
              title: "Direct source",
            },
            rank: 1,
          }),
        ],
      },
    });

    const streams = getReadyPlanStreams(plan);

    expect(streams).toEqual([
      {
        infoHash: "torrent-1",
        title: "Torrent source",
        url: "http://bridge.test/api/gateway/jobs/job-1/stream",
      },
      {
        url: "https://cdn.example.test/movie.mp4",
        title: "Direct source",
      },
    ]);
  });

  it("tries fallback streams when the selected source cannot resolve", async () => {
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "bridge",
        selectedCandidate: makePlannedMediaCandidate({
          id: "stale-torrent",
          kind: "torrent",
          stream: { infoHash: "stale-torrent", title: "Stale torrent" },
          requiresBridge: true,
        }),
        fallbackCandidates: [
          makePlannedMediaCandidate({
            id: "direct-fallback",
            kind: "direct",
            stream: {
              url: "https://cdn.example.test/fallback.mp4",
              title: "Fallback",
            },
            rank: 1,
          }),
        ],
      },
    });

    getPlaybackUri
      .mockRejectedValueOnce(new Error("No peers found"))
      .mockResolvedValueOnce("https://cdn.example.test/fallback.mp4");

    const resolved = await resolveFirstPlayablePlanStream(plan);

    expect(getPlaybackUri).toHaveBeenCalledTimes(2);
    expect(getPlaybackUri).toHaveBeenNthCalledWith(1, {
      infoHash: "stale-torrent",
      title: "Stale torrent",
    });
    expect(getPlaybackUri).toHaveBeenNthCalledWith(2, {
      url: "https://cdn.example.test/fallback.mp4",
      title: "Fallback",
    });
    expect(resolved).toEqual({
      stream: {
        url: "https://cdn.example.test/fallback.mp4",
        title: "Fallback",
      },
      uri: "https://cdn.example.test/fallback.mp4",
      attemptedStreams: 2,
      errors: ["No peers found"],
    });
  });

  it("returns resolve diagnostics when every planned source fails", async () => {
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "bridge",
        selectedCandidate: makePlannedMediaCandidate({
          id: "dead-torrent",
          kind: "torrent",
          stream: { infoHash: "dead-torrent", title: "Dead torrent" },
          requiresBridge: true,
        }),
        fallbackCandidates: [
          makePlannedMediaCandidate({
            id: "empty-direct",
            kind: "direct",
            stream: {
              url: "https://cdn.example.test/empty.mp4",
              title: "Empty direct",
            },
            rank: 1,
          }),
        ],
      },
    });

    getPlaybackUri
      .mockRejectedValueOnce(new Error("No peers found"))
      .mockResolvedValueOnce("");

    const result = await resolvePlaybackPlan(plan);

    expect(result).toEqual({
      resolved: null,
      attemptedStreams: 2,
      errors: ["No peers found", "Source did not return a playback URL"],
      remainingStreams: [],
    });
  });

  it("returns remaining streams for player-level fallback after first playback failure", async () => {
    const plan = makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "direct",
        playbackUrl: "https://cdn.example.test/first.mp4",
        selectedCandidate: makePlannedMediaCandidate({
          id: "first",
          kind: "direct",
          stream: {
            url: "https://cdn.example.test/original-first.mp4",
            title: "First",
          },
        }),
        fallbackCandidates: [
          makePlannedMediaCandidate({
            id: "second",
            kind: "direct",
            stream: {
              url: "https://cdn.example.test/second.mp4",
              title: "Second",
            },
            rank: 1,
          }),
        ],
      },
    });

    getPlaybackUri.mockResolvedValueOnce("https://cdn.example.test/first.mp4");

    const result = await resolvePlaybackPlan(plan);

    expect(result.resolved?.stream).toEqual({
      url: "https://cdn.example.test/first.mp4",
      title: "First",
    });
    expect(result.remainingStreams).toEqual([
      {
        url: "https://cdn.example.test/second.mp4",
        title: "Second",
      },
    ]);
  });
  it.each(["play", "download", "cast"] as const)(
    "keeps S0E2 and S1E2 separate in warm %s plans in both orders",
    async (action) => {
      const plan = makePlaybackPlan({
        state: "ready",
        plan: {
          mode: "direct",
          selectedCandidate: makePlannedMediaCandidate(),
          fallbackCandidates: [],
        },
      });
      (api.post as jest.Mock).mockResolvedValue({ data: plan });
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        resetPlaybackPlanCacheForTests();
        (api.post as jest.Mock).mockClear();
        for (const season of [...order, ...order]) {
          await getPlaybackPlan({
            type: "series",
            id: "series-special",
            season,
            episode: 2,
            action,
          });
        }
        expect(api.post).toHaveBeenCalledTimes(2);
        expect(
          (api.post as jest.Mock).mock.calls.map((call) => call[1].season),
        ).toEqual(order);
        expect(
          (api.post as jest.Mock).mock.calls.map((call) => call[1].episode),
        ).toEqual([2, 2]);
      }
    },
  );

  it.each([
    [undefined, 2],
    [0, undefined],
    [-1, 2],
    [0.5, 2],
    [0, 0],
    [0, 1.5],
    [0, -2],
  ])(
    "omits incomplete or invalid series coordinates %s/%s",
    async (season, episode) => {
      (api.post as jest.Mock).mockResolvedValue({
        data: makePlaybackPlan({
          state: "ready",
          plan: {
            mode: "direct",
            selectedCandidate: makePlannedMediaCandidate(),
            fallbackCandidates: [],
          },
        }),
      });
      await createPlaybackPlan({
        type: "series",
        id: "series-invalid",
        season,
        episode,
        action: "play",
      });
      const payload = (api.post as jest.Mock).mock.calls[0][1];
      expect(payload).not.toHaveProperty("season");
      expect(payload).not.toHaveProperty("episode");
    },
  );
});
