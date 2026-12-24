import { act, renderHook } from "@testing-library/react-native";
import * as Crypto from "expo-crypto";
import type { Stream } from "@streamer/shared";
import { usePlaybackSessionBinding } from "../../../hooks/usePlaybackSessionBinding";
import { usePlaybackSessionStore } from "../../../stores/playbackSessionStore";
import {
  makePlaybackPlan,
  makePlannedMediaCandidate,
} from "../../../test-utils/playbackPlan";
import {
  hasPlaybackProgressed,
  startPlaybackStallWatchdog,
  watchPlaybackRecoveryDeadline,
} from "../../../components/player/playbackStallWatchdog";
import { streamEngineManager } from "../../streamEngine/StreamEngineManager";
import {
  cancelPlaybackSession,
  resolvePlaybackSession,
  confirmPlaybackProgress,
  markPlaybackLeaseStarted,
  reportPlaybackStall,
  getPlaybackRemainingBudgetMs,
  getPlaybackRecoveryRemainingMs,
  expirePlaybackRecovery,
  getConfirmedPlaybackPosition,
  getAutomaticPlaybackAttemptCount,
  getPlaybackFirstFrameTimeoutMs,
  advancePlaybackSessionAfterFailure,
} from "../PlaybackSessionPlaybackService";

jest.mock("expo-crypto", () => ({ randomUUID: jest.fn() }));
jest.mock("../../streamEngine/StreamEngineManager", () => ({
  streamEngineManager: {
    resolveEngine: jest.fn(),
    bridgeAvailable: true,
    bridgeStatus: "available",
    getBridgeUrl: jest.fn(),
  },
}));
jest.mock("../../streamEngine/bridgeReadinessRuntime", () => ({
  ensureBridgeReadiness: jest.fn().mockResolvedValue({ bridgeAvailable: true }),
  ensureTorrentNetworkReadiness: jest
    .fn()
    .mockResolvedValue({ torrentNetworkProbe: { status: "unknown" } }),
}));

const primary = {
  url: "https://cdn.example.test/first.mp4",
  title: "First",
} as Stream;
const second = {
  url: "https://cdn.example.test/second.mp4",
  title: "Second",
} as Stream;

function createFixture(count = 2) {
  const streams = [
    primary,
    second,
    { url: "https://cdn.example.test/third.mp4", title: "Third" } as Stream,
  ];
  const candidates = streams.slice(0, count).map((stream, rank) =>
    makePlannedMediaCandidate({
      id: `00000000-0000-4000-8000-${String(101 + rank).padStart(12, "0")}`,
      rank,
      kind: "direct",
      stream,
    }),
  );
  return usePlaybackSessionStore.getState().createSession({
    plan: makePlaybackPlan({
      state: "ready",
      plan: {
        mode: "direct",
        selectedCandidate: candidates[0],
        fallbackCandidates: candidates.slice(1),
      },
    }),
    content: { type: "movie", id: "fixture" },
    deviceProfile: {
      platform: "ios",
      maxQuality: "1080p",
      network: "local",
      supports: {
        h264: true,
        h265: true,
        av1: false,
        mp4: true,
        mkv: false,
        hls: true,
        dolbyVision: false,
        aac: true,
        ac3: false,
        eac3: false,
      },
    },
  });
}

function bindingOptions(
  sessionId: string,
  candidateId: string,
  attemptId: string,
) {
  const noop = jest.fn();
  return {
    mediaInfo: { type: "movie" as const, itemId: "fixture", title: "Fixture" },
    planningLaunchId: null,
    playbackSessionId: sessionId,
    playbackCandidateId: candidateId,
    playbackAttemptId: attemptId,
    playbackUri: primary.url!,
    setPlaybackUri: noop,
    setStreamStatus: noop,
    setRuntimeState: noop,
    setSessionStream: noop,
    advanceToNextFallback: jest.fn(() => null),
    setPlaybackPlanningFailure: noop,
    recordDiagnostic: noop,
    dispatchRuntimeViewEvent: noop,
    setFallbackStatusMessage: noop,
    setBuffering: noop,
    setPlaying: noop,
    setRuntimeFailure: noop,
    getFallbackStatusMessage: () => "Fallback",
    abortSeekableHandoff: noop,
    requestLegacyFallback: noop,
  };
}

describe("stall recovery chain", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    let id = 1;
    jest
      .mocked(Crypto.randomUUID)
      .mockImplementation(
        () =>
          `00000000-0000-4000-8000-${String(id++).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`,
      );
    jest.mocked(streamEngineManager.resolveEngine).mockImplementation(
      (stream) =>
        ({
          canPlay: () => true,
          getPlaybackUri: jest.fn(async () => stream.url!),
          getEngineType: () => "test",
          getAudioTracks: () => [],
          getSubtitles: () => [],
          setSubtitle: () => {},
          on: () => {},
          off: () => {},
          stop: jest.fn(),
        }) as ReturnType<typeof streamEngineManager.resolveEngine>,
    );
    usePlaybackSessionStore.getState().clearAllSessions();
  });
  afterEach(() => {
    const id = usePlaybackSessionStore.getState().activeSessionId;
    if (id) cancelPlaybackSession(id, "Test cleanup");
    usePlaybackSessionStore.getState().clearAllSessions();
    jest.useRealTimers();
  });

  it("starts exactly one replacement after ten minutes of playback and 15 seconds without progress", async () => {
    const session = createFixture();
    const first = await resolvePlaybackSession(session.id);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const { result } = await renderHook(() =>
      usePlaybackSessionBinding(
        bindingOptions(session.id, first.candidateId, first.attemptId),
      ),
    );
    expect(
      confirmPlaybackProgress(session.id, first.candidateId, first.attemptId),
    ).toBe(true);
    let lastProgressAt = performance.now();
    let recovery: Promise<boolean> | undefined;
    const stall = jest.fn(() => {
      recovery = result.current.reportStall();
    });
    const stop = startPlaybackStallWatchdog(
      () => ({
        now: performance.now(),
        lastProgressAt,
        hasStarted: true,
        isPlaying: true,
        isVisible: true,
        isSeeking: false,
        isCasting: false,
        fallbackInFlight: false,
        fallbackAlreadyTriggered: false,
      }),
      stall,
    );
    for (let second = 0; second < 600; second++) {
      jest.advanceTimersByTime(1000);
      lastProgressAt = performance.now();
    }
    jest.advanceTimersByTime(14999);
    expect(stall).not.toHaveBeenCalled();
    expect(
      usePlaybackSessionStore.getState().sessions[session.id].attempts,
    ).toHaveLength(1);
    await act(async () => {
      jest.advanceTimersByTime(1);
      expect(stall).toHaveBeenCalledTimes(1);
      await recovery;
    });
    stop();
    expect(
      usePlaybackSessionStore.getState().sessions[session.id].attempts,
    ).toHaveLength(2);
    await act(async () => {
      await result.current.reportStall();
    });
    expect(
      usePlaybackSessionStore.getState().sessions[session.id].attempts,
    ).toHaveLength(2);
    expect(
      await reportPlaybackStall(session.id, first.candidateId, first.attemptId),
    ).toMatchObject({ ok: false });
  });

  it("rejects stalls before the first frame and keeps a terminal startup error terminal", async () => {
    const session = createFixture();
    const first = await resolvePlaybackSession(session.id);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(
      await reportPlaybackStall(session.id, first.candidateId, first.attemptId),
    ).toMatchObject({ ok: false });
    expect(
      usePlaybackSessionStore.getState().sessions[session.id].attempts,
    ).toHaveLength(1);
    const result = await advancePlaybackSessionAfterFailure(
      session.id,
      first.candidateId,
      first.attemptId,
      {
        code: "PLAYBACK_TIMEOUT",
        message: "Startup failed",
        retryable: true,
        shouldFallback: false,
      },
    );
    expect(result).toMatchObject({ ok: false });
    expect(
      usePlaybackSessionStore.getState().sessions[session.id].attempts,
    ).toHaveLength(1);
  });

  it("keeps a second stall and late preparation inside the original recovery deadline", async () => {
    const session = createFixture(3);
    const first = await resolvePlaybackSession(session.id);
    if (!first.ok) throw new Error("Initial source did not prepare");
    expect(
      confirmPlaybackProgress(session.id, first.candidateId, first.attemptId),
    ).toBe(true);
    jest.advanceTimersByTime(600_000);
    const replacement = await reportPlaybackStall(
      session.id,
      first.candidateId,
      first.attemptId,
    );
    if (!replacement.ok) throw new Error("Replacement did not prepare");
    expect(
      markPlaybackLeaseStarted(
        session.id,
        replacement.candidateId,
        replacement.attemptId,
      ),
    ).toBe(true);
    expect(getPlaybackFirstFrameTimeoutMs(session.id)).toBe(60_000);
    jest.advanceTimersByTime(119_999);
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(1);
    let finishLate!: (uri: string) => void;
    const late = new Promise<string>((resolve) => {
      finishLate = resolve;
    });
    const engine = {
      canPlay: () => true,
      getPlaybackUri: jest.fn(() => late),
      getEngineType: () => "test",
      getAudioTracks: () => [],
      getSubtitles: () => [],
      setSubtitle: () => {},
      on: () => {},
      off: () => {},
      stop: jest.fn(),
    } as ReturnType<typeof streamEngineManager.resolveEngine>;
    jest.mocked(streamEngineManager.resolveEngine).mockReturnValue(engine);
    const recovering = reportPlaybackStall(
      session.id,
      replacement.candidateId,
      replacement.attemptId,
    );
    await jest.advanceTimersByTimeAsync(1);
    expect(await recovering).toMatchObject({ ok: false });
    finishLate("https://cdn.example.test/late.mp4");
    await Promise.resolve();
    expect(engine.stop).toHaveBeenCalled();
    expect(usePlaybackSessionStore.getState().sessions[session.id].status).toBe(
      "failed",
    );
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(0);
  });

  it("expires recovery after a frame when only the buffered edge advances", async () => {
    const session = createFixture();
    const first = await resolvePlaybackSession(session.id);
    if (!first.ok) throw new Error("Initial source did not prepare");
    confirmPlaybackProgress(
      session.id,
      first.candidateId,
      first.attemptId,
      600,
    );
    const replacement = await reportPlaybackStall(
      session.id,
      first.candidateId,
      first.attemptId,
    );
    if (!replacement.ok) throw new Error("Replacement did not prepare");
    markPlaybackLeaseStarted(
      session.id,
      replacement.candidateId,
      replacement.attemptId,
    );
    const expired = jest.fn(() =>
      expirePlaybackRecovery(
        session.id,
        replacement.candidateId,
        replacement.attemptId,
      ),
    );
    const stop = watchPlaybackRecoveryDeadline(
      () => getPlaybackRecoveryRemainingMs(session.id),
      expired,
    );
    let buffered = 0;
    for (let second = 0; second < 119; second++) {
      expect(
        hasPlaybackProgressed(
          { currentTime: 0, bufferedPosition: buffered },
          { currentTime: 0, bufferedPosition: buffered + 1 },
        ),
      ).toBe(true);
      buffered++;
      jest.advanceTimersByTime(1000);
    }
    jest.advanceTimersByTime(999);
    expect(expired).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(usePlaybackSessionStore.getState().sessions[session.id].status).toBe(
      "failed",
    );
    expect(
      confirmPlaybackProgress(
        session.id,
        replacement.candidateId,
        replacement.attemptId,
        601,
      ),
    ).toBe(false);
    stop();
  });

  it("ends recovery only after confirmed forward progress", async () => {
    const session = createFixture(3);
    const first = await resolvePlaybackSession(session.id);
    if (!first.ok) throw new Error("Initial source did not prepare");
    confirmPlaybackProgress(
      session.id,
      first.candidateId,
      first.attemptId,
      600,
    );
    const replacement = await reportPlaybackStall(
      session.id,
      first.candidateId,
      first.attemptId,
    );
    if (!replacement.ok) throw new Error("Replacement did not prepare");
    markPlaybackLeaseStarted(
      session.id,
      replacement.candidateId,
      replacement.attemptId,
    );
    jest.advanceTimersByTime(20_000);
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(100_000);
    expect(
      confirmPlaybackProgress(
        session.id,
        replacement.candidateId,
        replacement.attemptId,
        1,
      ),
    ).toBe(false);
    expect(getConfirmedPlaybackPosition(session.id)).toBe(600);
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(100_000);
    expect(
      confirmPlaybackProgress(
        session.id,
        replacement.candidateId,
        replacement.attemptId,
        601,
      ),
    ).toBe(true);
    expect(getAutomaticPlaybackAttemptCount(session.id)).toBe(1);
    const third = await reportPlaybackStall(
      session.id,
      replacement.candidateId,
      replacement.attemptId,
    );
    expect(third).toMatchObject({ ok: true });
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(120_000);
    expect(
      await reportPlaybackStall(session.id, first.candidateId, first.attemptId),
    ).toMatchObject({ ok: false });
  });
  it("bounds first-frame waiting by the original startup deadline and monotonic time", async () => {
    const session = createFixture();
    jest.advanceTimersByTime(70_000);
    const first = await resolvePlaybackSession(session.id);
    if (!first.ok) throw new Error("Initial source did not prepare");
    expect(getPlaybackRemainingBudgetMs(session.id)).toBe(50_000);
    expect(getPlaybackFirstFrameTimeoutMs(session.id)).toBe(50_000);
    const wallTime = Date.now();
    try {
      jest.setSystemTime(new Date(wallTime - 3_600_000));
      jest.advanceTimersByTime(10_000);
      expect(getPlaybackRemainingBudgetMs(session.id)).toBe(40_000);
      expect(getPlaybackFirstFrameTimeoutMs(session.id)).toBe(40_000);
    } finally {
      jest.setSystemTime(new Date(wallTime + 10_000));
    }
  });

  it("cancels a pending replacement and ignores its late completion", async () => {
    const session = createFixture();
    const first = await resolvePlaybackSession(session.id);
    if (!first.ok) throw new Error("Initial source did not prepare");
    confirmPlaybackProgress(session.id, first.candidateId, first.attemptId);
    let finishLate!: (uri: string) => void;
    const pending = new Promise<string>((resolve) => {
      finishLate = resolve;
    });
    const engine = {
      canPlay: () => true,
      getPlaybackUri: jest.fn(() => pending),
      getEngineType: () => "test",
      getAudioTracks: () => [],
      getSubtitles: () => [],
      setSubtitle: () => {},
      on: () => {},
      off: () => {},
      stop: jest.fn(),
    } as ReturnType<typeof streamEngineManager.resolveEngine>;
    jest.mocked(streamEngineManager.resolveEngine).mockReturnValue(engine);
    const recovery = reportPlaybackStall(
      session.id,
      first.candidateId,
      first.attemptId,
    );
    for (
      let turn = 0;
      turn < 30 && !jest.mocked(engine.getPlaybackUri).mock.calls.length;
      turn++
    ) {
      await Promise.resolve();
    }
    cancelPlaybackSession(session.id, "Viewer closed");
    expect(await recovery).toMatchObject({ ok: false });
    finishLate("https://cdn.example.test/late.mp4");
    await Promise.resolve();
    expect(engine.stop).toHaveBeenCalled();
    expect(usePlaybackSessionStore.getState().sessions[session.id].status).toBe(
      "cancelled",
    );
  });
});
