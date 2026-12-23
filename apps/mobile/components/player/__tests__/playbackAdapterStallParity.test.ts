import {
  hasConfirmedPlaybackStart,
  applyPlaybackIntent,
  restoreLatestFallbackPosition,
  isCurrentPlaybackLease,
  shouldPlayWhenSourceReady,
  startPlaybackStallWatchdog,
  hasPlaybackProgressed,
} from "../playbackStallWatchdog";
import {
  HlsWebVideoAdapter,
  createHlsPlayerFacade,
} from "../../../services/playback/mediaPlayerAdapters/HlsWebVideoAdapter";
import { NativeExpoVideoAdapter } from "../../../services/playback/mediaPlayerAdapters/NativeExpoVideoAdapter";

it("cancels a superseded fallback seek and immediately restores the latest position", async () => {
  const pending = { resumeAt: 12 };
  const seekController = { current: null as AbortController | null };
  const lifecycle = new AbortController();
  const signals: AbortSignal[] = [];
  const seek = jest.fn((position: number, signal: AbortSignal) => {
    signals.push(signal);
    if (position === 42) return Promise.resolve(position);
    return new Promise<number>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")), {
        once: true,
      });
    });
  });
  const restored = restoreLatestFallbackPosition({
    pending,
    signal: lifecycle.signal,
    isCurrent: () => true,
    seekController,
    seek,
  });
  pending.resumeAt = 42;
  seekController.current?.abort();
  await expect(restored).resolves.toBe(42);
  expect(seek.mock.calls.map(([position]) => position)).toEqual([12, 42]);
  expect(signals[0].aborted).toBe(true);
  expect(seekController.current).toBeNull();
});

it("stops fallback restoration when its lifecycle ends", async () => {
  const lifecycle = new AbortController();
  const seekController = { current: null as AbortController | null };
  const seek = jest.fn(
    (_position: number, signal: AbortSignal) =>
      new Promise<number>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")), {
          once: true,
        });
      }),
  );
  const restored = restoreLatestFallbackPosition({
    pending: { resumeAt: 12 },
    signal: lifecycle.signal,
    isCurrent: () => true,
    seekController,
    seek,
  });
  lifecycle.abort();
  await expect(restored).rejects.toThrow("cancelled");
  expect(seek).toHaveBeenCalledTimes(1);
  expect(seekController.current).toBeNull();
});

it("keeps an explicit pause through repeated HLS readiness and resumes only on play", () => {
  const stream = {};
  const pausedStream = { current: null as unknown };
  const options = {
    current: true,
    stream,
    pausedStream,
    pending: null,
    pause: jest.fn(),
  };
  expect(applyPlaybackIntent("pause", options)).toBe(true);
  expect(pausedStream.current).toBe(stream);
  const ready = {
    restoring: false,
    pausedAfterHandoff: pausedStream.current === stream,
    resumeAfterHandoff: null,
    isHls: true,
    isPlaying: false,
  };
  expect(shouldPlayWhenSourceReady(ready)).toBe(false);
  expect(applyPlaybackIntent("play", options)).toBe(true);
  expect(pausedStream.current).toBeNull();
  expect(applyPlaybackIntent("play", { ...options, current: false })).toBe(
    false,
  );
});

it("queues playback intent while a fallback seek is pending", () => {
  const pending = { shouldPlay: true };
  const pause = jest.fn();
  const options = {
    current: true,
    stream: {},
    pausedStream: { current: null as unknown },
    pending,
    pause,
  };
  expect(applyPlaybackIntent("pause", options)).toBe(false);
  expect(pending.shouldPlay).toBe(false);
  expect(pause).toHaveBeenCalledTimes(1);
  expect(applyPlaybackIntent("play", options)).toBe(false);
  expect(pending.shouldPlay).toBe(true);
});

it("keeps HLS paused while fallback position is being restored", () => {
  const ready = {
    restoring: true,
    pausedAfterHandoff: false,
    resumeAfterHandoff: null,
    isHls: true,
    isPlaying: false,
  };
  expect(shouldPlayWhenSourceReady(ready)).toBe(false);
  expect(shouldPlayWhenSourceReady({ ...ready, restoring: false })).toBe(true);
  expect(
    shouldPlayWhenSourceReady({
      ...ready,
      restoring: false,
      pausedAfterHandoff: true,
    }),
  ).toBe(false);
  expect(
    shouldPlayWhenSourceReady({
      ...ready,
      restoring: false,
      resumeAfterHandoff: false,
    }),
  ).toBe(false);
});

function controlledVideo() {
  const listeners = new Map<string, Set<() => void>>();
  const ranges = { length: 1, start: () => 0, end: () => 2 };
  const video = {
    paused: false,
    ended: false,
    currentTime: 0,
    duration: Infinity,
    volume: 1,
    muted: false,
    playbackRate: 1,
    buffered: ranges,
    seekable: ranges,
    addEventListener(name: string, fn: () => void) {
      const set = listeners.get(name) ?? new Set();
      set.add(fn);
      listeners.set(name, set);
    },
    removeEventListener(name: string, fn: () => void) {
      listeners.get(name)?.delete(fn);
    },
    dispatch(name: string) {
      for (const fn of listeners.get(name) ?? []) fn();
    },
    listenerCount() {
      return [...listeners.values()].reduce((n, set) => n + set.size, 0);
    },
    play: jest.fn(async () => {}),
    pause: jest.fn(),
    load: jest.fn(),
    removeAttribute: jest.fn(),
  };
  return video;
}

describe("HLS stall parity", () => {
  it("starts the same watchdog on the adapter's first frame and cleans up", () => {
    jest.useFakeTimers();
    const video = controlledVideo();
    const adapter = new HlsWebVideoAdapter();
    adapter.mount(video as unknown as HTMLVideoElement);
    const player = createHlsPlayerFacade(adapter);
    let started = false;
    let lastProgressAt = performance.now();
    const stall = jest.fn();
    const first = player.addListener?.("firstFrameRendered", () => {
      started = true;
      lastProgressAt = performance.now();
    });
    const time = player.addListener?.("timeUpdate", (event) => {
      if (
        hasPlaybackProgressed(
          { currentTime: 0, bufferedPosition: 2 },
          {
            currentTime: event?.currentTime as number,
            bufferedPosition: event?.bufferedPosition as number,
          },
        )
      )
        lastProgressAt = performance.now();
    });
    const stop = startPlaybackStallWatchdog(
      () => ({
        now: performance.now(),
        lastProgressAt,
        hasStarted: started,
        isPlaying: true,
        isVisible: true,
        isSeeking: false,
        isCasting: false,
        fallbackInFlight: false,
        fallbackAlreadyTriggered: false,
      }),
      stall,
    );
    video.dispatch("playing");
    expect(started).toBe(true);
    for (let second = 0; second < 600; second++) {
      jest.advanceTimersByTime(1000);
      video.currentTime = second + 1;
      video.dispatch("timeupdate");
    }
    jest.advanceTimersByTime(14999);
    expect(stall).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(stall).toHaveBeenCalledTimes(1);
    stop();
    first?.remove?.();
    time?.remove?.();
    adapter.unmount();
    expect(video.listenerCount()).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
});

it("makes the same stall decisions for Expo and HLS with live buffer and seek events", () => {
  jest.useFakeTimers();
  const video = controlledVideo();
  video.seekable = { length: 0, start: () => 0, end: () => 0 };
  const hls = new HlsWebVideoAdapter();
  hls.mount(video as unknown as HTMLVideoElement);
  const nativeListeners = new Map<
    string,
    Set<(payload?: Record<string, unknown>) => void>
  >();
  const native = {
    currentTime: 0,
    bufferedPosition: 2,
    duration: Infinity,
    playing: true,
    play() {},
    pause() {},
    seekBy() {},
    async replaceAsync() {},
    addListener(name: string, fn: (payload?: Record<string, unknown>) => void) {
      const set = nativeListeners.get(name) ?? new Set();
      set.add(fn);
      nativeListeners.set(name, set);
      return { remove: () => set.delete(fn) };
    },
  };
  const emitNative = (name: string, payload: Record<string, unknown>) => {
    for (const fn of nativeListeners.get(name) ?? []) fn(payload);
  };
  let seeking = false;
  const states = [0, 1].map(() => ({
    started: false,
    last: performance.now(),
    progress: { currentTime: undefined, bufferedPosition: undefined } as {
      currentTime: number | undefined;
      bufferedPosition: number | undefined;
    },
    stall: jest.fn(),
  }));
  const observe = (index: number, time: number, buffer: number) => {
    const state = states[index];
    const next = { currentTime: time, bufferedPosition: buffer };
    if (hasPlaybackProgressed(state.progress, next))
      state.last = performance.now();
    state.progress = next;
  };
  const unsub = hls.subscribe((event) => {
    if (event.type === "first_frame_rendered") states[0].started = true;
    if (event.type === "time_updated")
      observe(0, event.currentTime, event.bufferedPosition);
  });
  const expo = new NativeExpoVideoAdapter(native, "ios");
  const nativeSub = expo.subscribe((event) => {
    if (event.type === "time_updated")
      observe(1, event.currentTime, event.bufferedPosition);
  });
  const stops = states.map((state) =>
    startPlaybackStallWatchdog(
      () => ({
        now: performance.now(),
        lastProgressAt: state.last,
        hasStarted: state.started,
        isPlaying: true,
        isVisible: true,
        isSeeking: seeking,
        isCasting: false,
        fallbackInFlight: false,
        fallbackAlreadyTriggered: false,
      }),
      state.stall,
    ),
  );
  try {
    video.dispatch("playing");
    states[1].started = true; // Expo VideoView's onFirstFrameRender callback.
    video.currentTime = native.currentTime = 1;
    video.dispatch("timeupdate");
    emitNative("timeUpdate", { currentTime: 1 });
    jest.advanceTimersByTime(14000);
    // A live playlist can have no finite duration while its buffer advances.
    expect(hls.snapshot().duration).toBe(0);
    video.buffered.end = () => 4;
    native.bufferedPosition = 4;
    video.dispatch("progress");
    emitNative("timeUpdate", { currentTime: 1 });
    jest.advanceTimersByTime(14000);
    states.forEach((state) => expect(state.stall).not.toHaveBeenCalled());
    seeking = true;
    jest.advanceTimersByTime(2000);
    states.forEach((state) => expect(state.stall).not.toHaveBeenCalled());
    states.forEach((state) => {
      state.last = performance.now();
    });
    seeking = false;
    jest.advanceTimersByTime(15000);
    states.forEach((state) => expect(state.stall).toHaveBeenCalledTimes(1));
  } finally {
    stops.forEach((stop) => stop());
    unsub();
    nativeSub();
    hls.unmount();
    expect(video.listenerCount()).toBe(0);
    expect(
      [...nativeListeners.values()].reduce((n, set) => n + set.size, 0),
    ).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  }
});

it("requires forward playback outside a seek before accepting a time update as start", () => {
  const before = { currentTime: 0, bufferedPosition: 2 };
  const jump = { currentTime: 45, bufferedPosition: 50 };
  expect(hasConfirmedPlaybackStart(before, jump, true, true)).toBe(false);
  expect(hasConfirmedPlaybackStart(before, jump, false, false)).toBe(false);
  expect(
    hasConfirmedPlaybackStart(
      before,
      { currentTime: 0, bufferedPosition: 8 },
      true,
      false,
    ),
  ).toBe(false);
  expect(
    hasConfirmedPlaybackStart(
      jump,
      { currentTime: 45.2, bufferedPosition: 50 },
      true,
      false,
    ),
  ).toBe(true);
});

it("rejects late callbacks after a lease switch or cancellation", () => {
  const lease = {
    stream: {},
    sessionId: "session",
    candidateId: "candidate",
    attemptId: "attempt",
  };
  const session = { selectedCandidateId: "candidate", status: "playing" };
  expect(isCurrentPlaybackLease(lease, lease, session)).toBe(true);
  expect(
    isCurrentPlaybackLease(lease, { ...lease, attemptId: "next" }, session),
  ).toBe(false);
  expect(
    isCurrentPlaybackLease(lease, lease, { ...session, status: "cancelled" }),
  ).toBe(false);
  expect(
    isCurrentPlaybackLease(lease, lease, {
      ...session,
      selectedCandidateId: "next",
    }),
  ).toBe(false);
});

it("does not schedule a resume from a previous HLS source after replacement", async () => {
  jest.useFakeTimers();
  const video = controlledVideo();
  video.paused = true;
  let rejectOld!: (reason: Error) => void;
  video.play.mockImplementationOnce(
    () =>
      new Promise<void>((_, reject) => {
        rejectOld = reject;
      }),
  );
  const adapter = new HlsWebVideoAdapter();
  try {
    adapter.mount(video as unknown as HTMLVideoElement);
    adapter.play();
    adapter.clearSource();
    adapter.play();
    rejectOld(new Error("old play rejected"));
    await Promise.resolve();
    await Promise.resolve();
    expect(jest.getTimerCount()).toBe(0);
    adapter.pause();
    expect(adapter.snapshot().playbackIntended).toBe(false);
  } finally {
    adapter.destroy();
    expect(video.listenerCount()).toBe(0);
    jest.useRealTimers();
  }
});
