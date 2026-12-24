/** Runtime elapsed time, unaffected by wall-clock adjustments. */
export function playbackMonotonicNow() {
  return performance.now();
}

export const PLAYBACK_STALL_TIMEOUT_MS = 15_000;
export const PLAYBACK_STALL_CHECK_INTERVAL_MS = 1_000;
export const PLAYBACK_SEEK_GRACE_PERIOD_MS = 10_000;

// Avoid treating tiny floating-point jitter as progress, while still keeping
// a deliberately slow but advancing stream out of the fallback path.
const PLAYBACK_PROGRESS_EPSILON_SECONDS = 0.05;

export interface PlaybackProgressSnapshot {
  currentTime: number | null | undefined;
  bufferedPosition: number | null | undefined;
}

/** Keep explicit playback intent authoritative across repeated readiness events. */
export function applyPlaybackIntent(
  intent: "play" | "pause",
  options: {
    current: boolean;
    stream: unknown;
    pausedStream: { current: unknown };
    pending: { shouldPlay: boolean } | null;
    pause: () => void;
  },
) {
  if (!options.current) return false;
  if (options.pending) {
    options.pending.shouldPlay = intent === "play";
    if (intent === "pause") {
      options.pausedStream.current = options.stream;
      options.pause();
    }
    return false;
  }
  options.pausedStream.current = intent === "pause" ? options.stream : null;
  return true;
}

/** A newer seek replaces an in-flight fallback seek without waiting for its timeout. */
export async function restoreLatestFallbackPosition(options: {
  pending: { resumeAt: number };
  signal: AbortSignal;
  isCurrent: () => boolean;
  seekController: { current: AbortController | null };
  seek: (position: number, signal: AbortSignal) => Promise<number>;
}): Promise<number> {
  for (;;) {
    if (options.signal.aborted || !options.isCurrent()) {
      const error = new Error("Fallback restoration was cancelled.");
      error.name = "AbortError";
      throw error;
    }
    const position = options.pending.resumeAt;
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.seekController.current = controller;
    options.signal.addEventListener("abort", abort, { once: true });
    try {
      const actual = await options.seek(position, controller.signal);
      if (!controller.signal.aborted && options.pending.resumeAt === position)
        return actual;
    } catch (error) {
      if (
        !controller.signal.aborted ||
        options.signal.aborted ||
        !options.isCurrent()
      )
        throw error;
    } finally {
      options.signal.removeEventListener("abort", abort);
      if (options.seekController.current === controller)
        options.seekController.current = null;
    }
  }
}

/** A pending position restore owns playback until its seek completes. */
export function shouldPlayWhenSourceReady(options: {
  restoring: boolean;
  pausedAfterHandoff: boolean;
  resumeAfterHandoff: boolean | null;
  isHls: boolean;
  isPlaying: boolean;
}) {
  return (
    !options.restoring &&
    !options.pausedAfterHandoff &&
    options.resumeAfterHandoff !== false &&
    (options.isHls || options.isPlaying)
  );
}

export interface PlaybackLeaseIdentity {
  stream: unknown;
  sessionId: string | null;
  candidateId: string | null;
  attemptId: string | null;
}

/** Ignore callbacks from a replaced or terminated playback lease. */
export function isCurrentPlaybackLease(
  expected: PlaybackLeaseIdentity,
  current: PlaybackLeaseIdentity,
  session?: { selectedCandidateId?: string | null; status: string } | null,
) {
  return (
    expected.stream === current.stream &&
    expected.sessionId === current.sessionId &&
    expected.candidateId === current.candidateId &&
    expected.attemptId === current.attemptId &&
    (!expected.sessionId ||
      (!!session &&
        session.selectedCandidateId === expected.candidateId &&
        !["completed", "failed", "cancelled"].includes(session.status)))
  );
}

/** A position jump alone cannot establish that a first frame was played. */
export function hasConfirmedPlaybackStart(
  previous: PlaybackProgressSnapshot,
  next: PlaybackProgressSnapshot,
  isPlaying: boolean,
  isSeeking: boolean,
) {
  return (
    isPlaying &&
    !isSeeking &&
    typeof previous.currentTime === "number" &&
    typeof next.currentTime === "number" &&
    next.currentTime > previous.currentTime + PLAYBACK_PROGRESS_EPSILON_SECONDS
  );
}

/** Normalize platform event values before comparing position and buffer. */
export function normalizePlaybackProgress(
  currentTime: unknown,
  bufferedPosition: unknown,
) {
  const finite = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  return {
    currentTime: finite(currentTime),
    bufferedPosition: finite(bufferedPosition),
  };
}

export interface PlaybackStallWatchdogSnapshot {
  now: number;
  lastProgressAt: number;
  hasStarted: boolean;
  isPlaying: boolean;
  isVisible: boolean;
  isSeeking: boolean;
  isCasting: boolean;
  fallbackInFlight: boolean;
  fallbackAlreadyTriggered: boolean;
  timeoutMs?: number;
}

function hasAdvanced(
  next: number | null | undefined,
  previous: number | null | undefined,
) {
  return (
    typeof next === "number" &&
    Number.isFinite(next) &&
    (typeof previous !== "number" ||
      !Number.isFinite(previous) ||
      next > previous + PLAYBACK_PROGRESS_EPSILON_SECONDS)
  );
}

/**
 * A source is making progress when either the playhead or its buffered edge
 * moves forward. The buffer signal matters for low-bitrate starts where the
 * first `timeUpdate` can lag behind the first decoded segment.
 */
export function hasPlaybackProgressed(
  previous: PlaybackProgressSnapshot,
  next: PlaybackProgressSnapshot,
) {
  return (
    hasAdvanced(next.currentTime, previous.currentTime) ||
    hasAdvanced(next.bufferedPosition, previous.bufferedPosition)
  );
}

/**
 * Keep the policy separate from the player events so the player never treats
 * a manual pause, a hidden app, a user seek, or a cast handoff as a failed
 * source. The caller owns the one-shot flag before invoking fallback.
 */
export function shouldAdvanceAfterPlaybackStall({
  now,
  lastProgressAt,
  hasStarted,
  isPlaying,
  isVisible,
  isSeeking,
  isCasting,
  fallbackInFlight,
  fallbackAlreadyTriggered,
  timeoutMs = PLAYBACK_STALL_TIMEOUT_MS,
}: PlaybackStallWatchdogSnapshot) {
  if (
    !hasStarted ||
    !isPlaying ||
    !isVisible ||
    isSeeking ||
    isCasting ||
    fallbackInFlight ||
    fallbackAlreadyTriggered
  ) {
    return false;
  }

  return now - lastProgressAt >= timeoutMs;
}

/** Watches the same progress clock used by the player and fires once per lease. */
export function startPlaybackStallWatchdog(
  read: () => PlaybackStallWatchdogSnapshot | null,
  onStall: () => void,
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const check = () => {
    if (stopped) return;
    const snapshot = read();
    if (snapshot && shouldAdvanceAfterPlaybackStall(snapshot)) {
      stopped = true;
      onStall();
      return;
    }
    const remaining = snapshot
      ? (snapshot.timeoutMs ?? PLAYBACK_STALL_TIMEOUT_MS) -
        (snapshot.now - snapshot.lastProgressAt)
      : 0;
    timer = setTimeout(
      check,
      remaining > 0 ? remaining : PLAYBACK_STALL_CHECK_INTERVAL_MS,
    );
  };
  timer = setTimeout(check, read()?.timeoutMs ?? PLAYBACK_STALL_TIMEOUT_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Recovery expires even if media buffers or renders a frame without advancing. */
export function watchPlaybackRecoveryDeadline(
  remaining: () => number | null,
  onExpired: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const check = () => {
    if (stopped) return;
    const ms = remaining();
    if (ms === null) return;
    if (ms <= 0) {
      stopped = true;
      onExpired();
      return;
    }
    timer = setTimeout(check, ms);
  };
  check();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
