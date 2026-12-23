import type {
  PlaybackGatewayPhase,
  PlaybackRuntimeError,
  PlaybackRoute,
  PlaybackSession,
  PlaybackSessionStatus,
  PlaybackPlanCandidate,
  PlannedMediaCandidate,
  PlannedMediaCandidateV3,
  Stream,
} from "@streamer/shared";
import { usePlaybackSessionStore } from "../../stores/playbackSessionStore";
import { usePlayerStore } from "../../stores/playerStore";
import {
  ensureBridgeReadiness,
  ensureTorrentNetworkReadiness,
} from "../streamEngine/bridgeReadinessRuntime";
import {
  getDownloadEligibility,
  type DownloadEligibility,
} from "../downloadEligibility";
import {
  isStreamEngineCancellationError,
  type GatewayJobProgress,
  type IStreamEngine,
} from "../streamEngine/IStreamEngine";
import { streamEngineManager } from "../streamEngine/StreamEngineManager";
import {
  BridgeV1SourceAdapter,
  DirectSourceAdapter,
  HlsSourceAdapter,
  LegacyStreamEngineAdapter,
  SourcePreparationError,
  SourcePreparationRegistry,
  SourcePreparer,
  isSourcePreparationError,
  type PreparedSource,
  type PreparedMediaTimeline,
  type SourcePreparationAdapter,
} from "../sourcePreparation";
import { getUnsupportedWebCodecReason } from "../streamEngine/codecSupport";
import {
  createPlaybackRuntimeError,
  inferPlaybackErrorCodeFromMessages,
  runtimeErrorFromActionPreflight,
} from "./PlaybackErrors";
import { toPlaybackSessionError } from "./PlaybackSessionReducer";
import { addMobileBreadcrumb } from "../sentryBreadcrumbs";
import { recordPlaybackDebugEvent } from "./playbackDebug";
import {
  ActionPreflightError,
  buildActionBridgeHint,
  preflightStreamAction,
  requireActionPreflight,
} from "../actionPreflight";
import { getDeviceProfile } from "./deviceProfile";
import { getStableCandidateSourceIdentity } from "./partialDiscovery";

const TERMINAL_STATUSES = new Set<PlaybackSessionStatus>([
  "completed",
  "failed",
  "cancelled",
]);

const activeSourceBySession = new Map<string, PreparedSource>();
const activeReleaseBySession = new Map<string, Promise<void>>();
const preparationAbortBySession = new Map<string, AbortController>();
const resolutionBySession = new Map<
  string,
  Promise<PlaybackSessionInternalResolutionResult>
>();
// Resolution is deliberately separate from the persisted session. A session
// can be cancelled/removed while a bridge or torrent preparation promise is
// still unwinding, so late continuations need a cheap generation check before
// touching the store.
const resolutionGenerationBySession = new Map<string, number>();
const resolutionAbortBySession = new Map<string, AbortController>();
const lastGatewayBreadcrumbPhaseBySession = new Map<string, string>();
const MAX_AUTOMATIC_CANDIDATES = 5;
// Count attempts in the current recovery round, including its playing source.
// Confirmed forward progress starts a new round; failed sources remain excluded.
const automaticPlayAttemptCountBySession = new Map<string, number>();
const audioPreferenceBySession = new Map<string, string | null>();
const excludedRecoverySources = new Map<string, Set<string>>();
const PLAYBACK_RECOVERY_BUDGET_MS = 120_000;
const PLAYBACK_FIRST_FRAME_MS = 60_000;
// Runtime-only deadlines and lease confirmations never enter the persisted session.
const playbackRecoveryBySession = new Map<
  string,
  {
    deadline: number;
    recovery: boolean;
    playedAttemptId: string | null;
    firstFrameDeadline: number | null;
    confirmedPosition: number | null;
    confirmedAttemptId: string | null;
  }
>();

function playbackNow() {
  return performance.now();
}

function playbackBudget(session: PlaybackSession) {
  let budget = playbackRecoveryBySession.get(session.id);
  if (!budget) {
    // Convert the creation timestamp once, then use elapsed time throughout.
    const elapsed = Math.max(0, Date.now() - Date.parse(session.createdAt));
    budget = {
      deadline:
        playbackNow() +
        Math.max(
          0,
          Math.min(PLAYBACK_RECOVERY_BUDGET_MS, session.timeoutBudgetMs) -
            elapsed,
        ),
      recovery: false,
      playedAttemptId: null,
      firstFrameDeadline: null,
      confirmedPosition: null,
      confirmedAttemptId: null,
    };
    playbackRecoveryBySession.set(session.id, budget);
  }
  return budget;
}

/** Confirm the current lease has rendered media without ending recovery. */
export function markPlaybackLeaseStarted(
  sessionId: string,
  candidateId: string,
  attemptId: string,
) {
  const session = getSession(sessionId);
  const source = activeSourceBySession.get(sessionId);
  if (
    !session ||
    isTerminal(session) ||
    session.action !== "play" ||
    !source ||
    source.released ||
    source.attemptId !== attemptId ||
    session.selectedCandidateId !== candidateId ||
    !session.attempts.some(
      (attempt) =>
        attempt.id === attemptId &&
        attempt.candidateId === candidateId &&
        attempt.status === "ready",
    )
  )
    return false;
  playbackBudget(session).playedAttemptId = attemptId;
  return true;
}

/** Only observed forward playhead movement ends the recovery window. */
export function confirmPlaybackProgress(
  sessionId: string,
  candidateId: string,
  attemptId: string,
  position?: number,
) {
  const existingBudget = playbackRecoveryBySession.get(sessionId);
  if (existingBudget?.recovery && playbackNow() >= existingBudget.deadline)
    return false;
  if (!markPlaybackLeaseStarted(sessionId, candidateId, attemptId))
    return false;
  const budget = playbackBudget(getSession(sessionId)!);
  if (
    typeof position === "number" &&
    Number.isFinite(position) &&
    position >= 0
  ) {
    // A replacement may emit time updates before its resume seek completes.
    // Keep the previous position and deadline until continuity is restored.
    if (
      budget.confirmedAttemptId !== attemptId &&
      budget.confirmedPosition !== null &&
      position < budget.confirmedPosition - 0.5
    )
      return false;
    budget.confirmedPosition = position;
  }
  if (budget.confirmedAttemptId !== attemptId) {
    // A confirmed source closes the previous round. It counts as the first
    // candidate if a later failure starts another round.
    automaticPlayAttemptCountBySession.set(sessionId, 1);
    budget.confirmedAttemptId = attemptId;
  }
  budget.recovery = false;
  return true;
}

export function getAutomaticPlaybackAttemptCount(sessionId: string) {
  return (
    automaticPlayAttemptCountBySession.get(sessionId) ??
    getSession(sessionId)?.attempts.filter(
      (attempt) => attempt.status !== "pending",
    ).length ??
    0
  );
}

export function getConfirmedPlaybackPosition(sessionId: string) {
  return playbackRecoveryBySession.get(sessionId)?.confirmedPosition ?? null;
}

/** Null means no recovery round is currently open. */
export function getPlaybackRecoveryRemainingMs(sessionId: string) {
  const budget = playbackRecoveryBySession.get(sessionId);
  return budget?.recovery ? Math.max(0, budget.deadline - playbackNow()) : null;
}

export function expirePlaybackRecovery(
  sessionId: string,
  candidateId: string,
  attemptId: string,
) {
  const session = getSession(sessionId);
  if (
    !session ||
    isTerminal(session) ||
    session.action !== "play" ||
    session.selectedCandidateId !== candidateId ||
    activeSourceBySession.get(sessionId)?.attemptId !== attemptId ||
    getPlaybackRecoveryRemainingMs(sessionId) !== 0
  )
    return false;
  failPlaybackSession(
    sessionId,
    createPlaybackRuntimeError("PLAYBACK_TIMEOUT", undefined, {
      retryable: true,
      shouldFallback: false,
    }),
  );
  return true;
}

export function getPlaybackRemainingBudgetMs(sessionId: string) {
  const session = getSession(sessionId);
  return session ? getRemainingBudgetMs(session) : 0;
}

/** The first-frame wait shares the preparation or recovery deadline. */
export function getPlaybackFirstFrameTimeoutMs(sessionId: string) {
  const session = getSession(sessionId);
  if (!session) return 0;
  const budget = playbackBudget(session);
  if (budget.firstFrameDeadline === null) {
    budget.firstFrameDeadline = Math.min(
      budget.deadline,
      playbackNow() + PLAYBACK_FIRST_FRAME_MS,
    );
  }
  return Math.max(0, budget.firstFrameDeadline - playbackNow());
}

/** A stall may advance only the lease that actually played. */
export function canRecoverPlaybackStall(
  sessionId: string,
  candidateId: string,
  attemptId: string,
) {
  const session = getSession(sessionId);
  const source = activeSourceBySession.get(sessionId);
  const budget = playbackRecoveryBySession.get(sessionId);
  return Boolean(
    session &&
    session.action === "play" &&
    !isTerminal(session) &&
    source &&
    !source.released &&
    source.attemptId === attemptId &&
    session.selectedCandidateId === candidateId &&
    budget?.playedAttemptId === attemptId &&
    session.attempts.some(
      (attempt) =>
        attempt.id === attemptId &&
        attempt.candidateId === candidateId &&
        attempt.status === "ready",
    ),
  );
}

export function reportPlaybackStall(
  sessionId: string,
  candidateId: string,
  attemptId: string,
) {
  if (!canRecoverPlaybackStall(sessionId, candidateId, attemptId)) {
    return Promise.resolve({
      ok: false as const,
      sessionId,
      error: createPlaybackRuntimeError("SOURCE_UNAVAILABLE", undefined, {
        retryable: true,
        shouldFallback: false,
      }),
    });
  }
  return advancePlaybackSessionAfterFailure(
    sessionId,
    candidateId,
    attemptId,
    createPlaybackRuntimeError("PLAYBACK_TIMEOUT", undefined, {
      retryable: true,
      shouldFallback: true,
    }),
  );
}

/** Runtime-only continuity across a partial-discovery replacement, never persisted. */
export function inheritAutomaticPlayAttempts(
  sessionId: string,
  usedAttempts: number,
  previous: readonly PlaybackPlanCandidate[],
  previousSessionId?: string,
) {
  const previousBudget =
    previousSessionId && playbackRecoveryBySession.get(previousSessionId);
  if (previousBudget)
    playbackRecoveryBySession.set(sessionId, { ...previousBudget });
  automaticPlayAttemptCountBySession.set(sessionId, usedAttempts);
  excludedRecoverySources.set(
    sessionId,
    new Set([
      ...(previousSessionId
        ? (excludedRecoverySources.get(previousSessionId) ?? [])
        : []),
      ...previous
        .map(getStableCandidateSourceIdentity)
        .filter((id): id is string => id !== null),
    ]),
  );
}

/**
 * Runtime-only handoff for the active player. Deliberately excludes the
 * resolved URI and source payload so neither can leak into UI state or
 * persistence while the screen adopts the prepared runtime.
 */
export interface ActivePlaybackSourceRuntime {
  route?: PlaybackRoute;
  bridgeJobId?: string;
  runtime?: IStreamEngine;
  timeline?: PreparedMediaTimeline;
}

export function getActivePlaybackSourceRuntime(
  sessionId: string,
  attemptId: string,
): ActivePlaybackSourceRuntime | null {
  const source = activeSourceBySession.get(sessionId);
  const session = getSession(sessionId);
  const attempt = session?.attempts.find((item) => item.id === attemptId);
  if (
    !source ||
    source.released ||
    source.attemptId !== attemptId ||
    !session ||
    isTerminal(session) ||
    !attempt ||
    attempt.status !== "ready" ||
    session.selectedCandidateId !== attempt.candidateId
  ) {
    return null;
  }

  return {
    ...(source.route
      ? {
          route: {
            ...source.route,
            capabilities: { ...source.route.capabilities },
          },
        }
      : {}),
    ...(source.bridgeJobId ? { bridgeJobId: source.bridgeJobId } : {}),
    ...(source.runtime ? { runtime: source.runtime } : {}),
    ...(source.timeline ? { timeline: { ...source.timeline } } : {}),
  };
}

/**
 * Reuses the lease that already won the current attempt.
 *
 * The player route has two legitimate observers of a launch: the launch
 * binding joins the resolver to publish the attempt id, while the URI binding
 * resolves the opaque media location for the surface. Once the first resolver
 * has completed, the single-flight promise is gone. Without this guard a
 * second observer would treat the ready candidate as unattempted, cancel its
 * live HLS job and start the next candidate. The browser then receives a 410
 * for a URL that had just been reported ready.
 */
function getActiveSourceResolution(
  sessionId: string,
  action: SessionResolutionAction,
  startCandidateId?: string,
): PlaybackSessionInternalResolutionSuccess | null {
  const source = activeSourceBySession.get(sessionId);
  const session = getSession(sessionId);
  if (
    !source ||
    source.released ||
    !session ||
    isTerminal(session) ||
    session.action !== action
  ) {
    return null;
  }

  const attempt = session.attempts.find(
    (item) => item.id === source.attemptId && item.status === "ready",
  );
  if (
    !attempt ||
    session.selectedCandidateId !== attempt.candidateId ||
    (startCandidateId && startCandidateId !== attempt.candidateId)
  ) {
    return null;
  }

  let eligibility: DownloadEligibility | undefined;
  if (action === "download") {
    try {
      eligibility = requireOfflineDownloadEligibility(source.stream);
    } catch {
      return null;
    }
  }

  return {
    ok: true,
    sessionId,
    candidateId: attempt.candidateId,
    attemptId: attempt.id,
    stream: source.stream,
    uri: source.uri,
    route: source.route,
    bridgeJobId: source.bridgeJobId,
    runtime: source.runtime,
    ...(eligibility ? { eligibility } : {}),
  };
}

export interface PlaybackSessionResolutionSuccess {
  ok: true;
  sessionId: string;
  candidateId: string;
  attemptId: string;
  stream: Stream;
  uri: string;
  route?: PlaybackRoute;
  bridgeJobId?: string;
  runtime?: IStreamEngine;
  fallbackReason?: string;
}

export interface PlaybackSessionResolutionFailure {
  ok: false;
  sessionId: string;
  error: PlaybackRuntimeError;
}

export type PlaybackSessionResolutionResult =
  PlaybackSessionResolutionSuccess | PlaybackSessionResolutionFailure;

export interface PlaybackSessionDownloadResolutionSuccess extends PlaybackSessionResolutionSuccess {
  eligibility: DownloadEligibility;
}

export type PlaybackSessionDownloadResolutionResult =
  PlaybackSessionDownloadResolutionSuccess | PlaybackSessionResolutionFailure;

interface PlaybackSessionInternalResolutionSuccess extends PlaybackSessionResolutionSuccess {
  eligibility?: DownloadEligibility;
}

type PlaybackSessionInternalResolutionResult =
  PlaybackSessionInternalResolutionSuccess | PlaybackSessionResolutionFailure;

type SessionResolutionAction = "play" | "download" | "cast";

class PlaybackResolutionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlaybackResolutionTimeoutError";
  }
}

class TorrentNetworkBlockedError extends Error {
  constructor() {
    super(
      "This network may restrict torrent playback. Try another network or another source.",
    );
    this.name = "TorrentNetworkBlockedError";
  }
}

class DownloadEligibilityError extends Error {
  constructor(readonly eligibility: DownloadEligibility) {
    super(
      eligibility.reason ||
        "This source cannot be saved for verified offline playback.",
    );
    this.name = "DownloadEligibilityError";
  }
}

function getSession(sessionId: string) {
  return usePlaybackSessionStore.getState().sessions[sessionId] || null;
}

function isTerminal(session: PlaybackSession | null) {
  return !!session && TERMINAL_STATUSES.has(session.status);
}

function beginSessionResolution(sessionId: string) {
  resolutionAbortBySession.set(sessionId, new AbortController());
  const generation = (resolutionGenerationBySession.get(sessionId) ?? 0) + 1;
  resolutionGenerationBySession.set(sessionId, generation);
  return generation;
}

function invalidateSessionResolution(sessionId: string) {
  resolutionAbortBySession.get(sessionId)?.abort();
  resolutionAbortBySession.delete(sessionId);
  resolutionGenerationBySession.set(
    sessionId,
    (resolutionGenerationBySession.get(sessionId) ?? 0) + 1,
  );
}

function isSessionResolutionCurrent(sessionId: string, generation: number) {
  const session = getSession(sessionId);
  return (
    resolutionGenerationBySession.get(sessionId) === generation &&
    !!session &&
    !isTerminal(session)
  );
}

function failActiveSession(sessionId: string, error: PlaybackRuntimeError) {
  audioPreferenceBySession.delete(sessionId);
  const session = getSession(sessionId);
  if (!session || isTerminal(session)) return false;
  usePlaybackSessionStore.getState().failSession(sessionId, error);
  return true;
}

function cancelledResolution(
  sessionId: string,
  action: SessionResolutionAction,
): PlaybackSessionResolutionFailure {
  return {
    ok: false,
    sessionId,
    error: createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      getActionMessage(action, {
        play: "Playback preparation was cancelled.",
        download: "Download preparation was cancelled.",
        cast: "Cast preparation was cancelled.",
      }),
      { retryable: false, shouldFallback: false },
    ),
  };
}

function runtimeErrorFromSession(
  session: PlaybackSession,
): PlaybackRuntimeError {
  if (session.terminalError) {
    return {
      ...session.terminalError,
    };
  }

  if (session.status === "cancelled") {
    return createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      getActionMessage(session.action, {
        play: "Playback was cancelled.",
        download: "Download was cancelled.",
        cast: "Casting was cancelled.",
      }),
      {
        retryable: true,
        shouldFallback: false,
      },
    );
  }

  return createPlaybackRuntimeError("SOURCE_UNAVAILABLE", undefined, {
    retryable: true,
    shouldFallback: false,
  });
}

function getActionMessage(
  action: SessionResolutionAction,
  messages: Record<SessionResolutionAction, string>,
) {
  return messages[action];
}

function getErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";

  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : "";
}

function isRoutedCandidate(
  candidate: PlaybackPlanCandidate,
): candidate is PlannedMediaCandidateV3 {
  return "route" in candidate;
}

function sameRoute(
  left: PlaybackRoute | undefined,
  right: PlaybackRoute | undefined,
) {
  if (!left || !right) return left === right;

  return (
    left.candidateId === right.candidateId &&
    left.executionTarget === right.executionTarget &&
    left.delivery === right.delivery &&
    left.capabilities.seek === right.capabilities.seek &&
    left.capabilities.audioTracks === right.capabilities.audioTracks &&
    left.capabilities.embeddedSubtitles ===
      right.capabilities.embeddedSubtitles &&
    left.capabilities.externalSubtitles ===
      right.capabilities.externalSubtitles &&
    left.capabilities.cast === right.capabilities.cast &&
    left.capabilities.offline === right.capabilities.offline &&
    left.capabilities.thumbnails === right.capabilities.thumbnails
  );
}

function isAllowedBridgeDeliveryUpgrade(
  prepared: PlaybackRoute | undefined,
  expected: PlaybackRoute | undefined,
) {
  if (!prepared || !expected) return false;

  const runtimeDirectDeliveryDowngrade =
    (expected.delivery === "hls" || expected.delivery === "progressive-fmp4") &&
    prepared.delivery === "range-http";
  const preparedDeliveryIsAllowed =
    prepared.delivery === "progressive-fmp4" ||
    prepared.delivery === "seekable-cache" ||
    prepared.delivery === "hls" ||
    runtimeDirectDeliveryDowngrade;
  const preparedSeekIsAllowed =
    prepared.delivery === "progressive-fmp4" || prepared.delivery === "hls"
      ? prepared.capabilities.seek === "preparing" ||
        prepared.capabilities.seek === "immediate"
      : prepared.capabilities.seek === "immediate";

  return (
    (expected.delivery === "range-http" || runtimeDirectDeliveryDowngrade) &&
    preparedDeliveryIsAllowed &&
    expected.executionTarget !== "on-device" &&
    prepared.candidateId === expected.candidateId &&
    prepared.executionTarget === expected.executionTarget &&
    preparedSeekIsAllowed &&
    prepared.capabilities.audioTracks === expected.capabilities.audioTracks &&
    prepared.capabilities.embeddedSubtitles ===
      expected.capabilities.embeddedSubtitles &&
    prepared.capabilities.externalSubtitles ===
      expected.capabilities.externalSubtitles &&
    prepared.capabilities.cast === expected.capabilities.cast &&
    prepared.capabilities.offline === expected.capabilities.offline &&
    prepared.capabilities.thumbnails === expected.capabilities.thumbnails
  );
}

function buildRuntimeSourcePreparer(
  candidate: PlaybackPlanCandidate,
  session: PlaybackSession,
) {
  const adapters: SourcePreparationAdapter[] = [
    new DirectSourceAdapter(),
    new HlsSourceAdapter(),
  ];

  if (
    isRoutedCandidate(candidate) &&
    (candidate.route.executionTarget === "local-sidecar" ||
      candidate.route.executionTarget === "paired-bridge")
  ) {
    const bridgeUrl = buildActionBridgeHint({
      deviceProfile: session.deviceProfile,
    }).url;
    if (!bridgeUrl) {
      throw new SourcePreparationError(
        "BRIDGE_UNAVAILABLE",
        "The selected bridge route has no trusted runtime endpoint.",
        { retryable: true, shouldFallback: false },
      );
    }
    adapters.push(
      new BridgeV1SourceAdapter({
        executionTarget: candidate.route.executionTarget,
        baseUrl: bridgeUrl,
      }),
    );
  }

  return new SourcePreparer(
    new SourcePreparationRegistry(adapters),
    new LegacyStreamEngineAdapter(streamEngineManager),
  );
}

function candidateWithPreparationStream(
  candidate: PlaybackPlanCandidate,
  stream: Stream,
): PlaybackPlanCandidate {
  if (isRoutedCandidate(candidate)) return candidate;
  return {
    ...(candidate as PlannedMediaCandidate),
    stream,
  };
}

function toSafeRuntimeError(
  error: unknown,
  candidate: PlaybackPlanCandidate | null,
  fallbackAvailable: boolean,
): PlaybackRuntimeError {
  if (error instanceof ActionPreflightError) {
    return runtimeErrorFromActionPreflight(error.preflight, fallbackAvailable);
  }

  if (error instanceof TorrentNetworkBlockedError) {
    return createPlaybackRuntimeError("NETWORK_OFFLINE", error.message, {
      retryable: true,
      shouldFallback: fallbackAvailable,
      debugMessage: "torrent-network-probe:blocked",
    });
  }

  if (error instanceof DownloadEligibilityError) {
    const code =
      error.eligibility.mode === "bridge-torrent"
        ? "BRIDGE_UNAVAILABLE"
        : "SOURCE_UNAVAILABLE";
    return createPlaybackRuntimeError(code, error.message, {
      retryable: error.eligibility.mode === "bridge-torrent",
      shouldFallback: fallbackAvailable,
    });
  }

  if (isSourcePreparationError(error)) {
    // Only the legacy adapter lacks typed failure categories. Never let text
    // from a v1 source/FFmpeg failure override its authoritative classification.
    const legacyCode =
      candidate &&
      !isRoutedCandidate(candidate) &&
      error.code === "SOURCE_UNAVAILABLE"
        ? inferPlaybackErrorCodeFromMessages([getErrorMessage(error.cause)])
        : undefined;
    const code =
      legacyCode ||
      (error.code === "UNSUPPORTED_ROUTE"
        ? candidate?.requiresBridge
          ? "BRIDGE_UNSUPPORTED"
          : "SOURCE_UNAVAILABLE"
        : error.code === "SOURCE_STALLED"
          ? "GATEWAY_TIMEOUT"
          : error.code === "INTERNAL" ||
              error.code === "TRACKS_UNAVAILABLE" ||
              error.code === "RATE_LIMITED" ||
              error.code === "INVALID_SOURCE" ||
              error.code === "CANCELLED"
            ? "SOURCE_UNAVAILABLE"
            : error.code);
    const message =
      error.code === "SOURCE_STALLED"
        ? "This source stalled before becoming ready."
        : error.code === "RATE_LIMITED"
          ? "This source is temporarily rate-limited. Try again shortly."
          : error.code === "TRACKS_UNAVAILABLE"
            ? "The preferred audio is unavailable for this source."
            : error.code === "UNSUPPORTED_ROUTE"
              ? error.message
              : undefined;
    return createPlaybackRuntimeError(code, message, {
      retryable: error.retryable,
      retryAfterMs: error.retryAfterMs,
      // Preserve the intrinsic fallback policy on the error. Whether there
      // is a next candidate is decided by resolveCandidateChain; collapsing
      // the two here made the final candidate look non-fallbackable and
      // bypassed the aggregate terminal error classification.
      shouldFallback: error.shouldFallback,
      debugMessage: error.code,
    });
  }

  const rawMessage = getErrorMessage(error);
  const fallbackCode =
    candidate?.requiresBridge || candidate?.kind === "torrent"
      ? "BRIDGE_UNAVAILABLE"
      : "SOURCE_UNAVAILABLE";
  const code =
    error instanceof PlaybackResolutionTimeoutError
      ? candidate?.requiresBridge || candidate?.kind === "torrent"
        ? "GATEWAY_TIMEOUT"
        : "PLAYBACK_TIMEOUT"
      : inferPlaybackErrorCodeFromMessages([rawMessage]) || fallbackCode;

  return createPlaybackRuntimeError(code, undefined, {
    retryable: true,
    shouldFallback: true,
    debugMessage: rawMessage || undefined,
  });
}

function dispatchSessionStatus(
  sessionId: string,
  to: PlaybackSessionStatus,
  reason?: string,
) {
  const session = getSession(sessionId);
  if (!session || isTerminal(session) || session.status === to) return session;

  return usePlaybackSessionStore.getState().dispatchPlaybackEvent(sessionId, {
    type: "status_changed",
    from: session.status,
    to,
    reason,
  });
}

function getCandidateStream(
  sessionId: string,
  candidate: PlaybackPlanCandidate,
): Stream {
  const plan = usePlaybackSessionStore.getState().getRuntimePlan(sessionId);
  const playbackUrl =
    plan?.version === 2 && plan.plan?.selectedCandidate.id === candidate.id
      ? plan.plan?.playbackUrl
      : undefined;

  return playbackUrl
    ? {
        ...candidate.stream,
        url: playbackUrl,
      }
    : candidate.stream;
}

function requireOfflineDownloadEligibility(stream: Stream) {
  const eligibility = getDownloadEligibility(stream);
  if (!eligibility.canDownload || !eligibility.offlinePlayable) {
    throw new DownloadEligibilityError(eligibility);
  }
  return eligibility;
}

function getRemainingBudgetMs(session: PlaybackSession) {
  if (session.action === "play")
    return Math.max(0, playbackBudget(session).deadline - playbackNow());
  const deadline = Date.parse(session.createdAt) + session.timeoutBudgetMs;
  return Math.max(0, deadline - Date.now());
}

function getCandidateTimeoutMs(
  session: PlaybackSession,
  candidate: PlaybackPlanCandidate,
) {
  const plan = usePlaybackSessionStore.getState().getRuntimePlan(session.id);
  const timeoutBudget = plan?.timeoutBudget;
  const remainingMs = getRemainingBudgetMs(session);
  if (!timeoutBudget) return remainingMs;

  let candidateBudgetMs =
    candidate.kind === "hls"
      ? timeoutBudget.hlsProbeMs
      : timeoutBudget.directProbeMs;

  if (candidate.requiresBridge || candidate.kind === "torrent") {
    // A provider label can omit its real container. Reserve the remux window
    // for an unknown torrent too: after metadata the bridge may correctly
    // discover an MKV and upgrade the gateway job. Without this allowance the
    // outer client timeout could cancel a still-progressing remux a few
    // seconds before the bridge's authoritative readiness deadline.
    const mayRequireRemux =
      candidate.requiresRemux || candidate.container === "unknown";
    candidateBudgetMs =
      timeoutBudget.bridgeConnectMs +
      timeoutBudget.torrentMetadataMs +
      timeoutBudget.peerDiscoveryMs +
      (mayRequireRemux ? timeoutBudget.remuxReadyMs : 0);
  }

  return Math.min(candidateBudgetMs, remainingMs);
}

function createAllCandidatesFailedError(
  session: PlaybackSession | null,
  action: SessionResolutionAction,
): PlaybackRuntimeError {
  const failedAttempts =
    session?.attempts.filter((attempt) => attempt.status === "failed") ?? [];
  const lastAttemptError = failedAttempts.at(-1)?.error;

  if (failedAttempts.length <= 1 && lastAttemptError) {
    return { ...lastAttemptError, shouldFallback: false };
  }

  const debugMessage =
    failedAttempts
      .map((attempt) => `${attempt.sourceType}:${attempt.error?.code}`)
      .join("; ") || undefined;

  const errors = failedAttempts
    .map((attempt) => attempt.error)
    .filter((error): error is NonNullable<typeof error> => Boolean(error));
  const allTorrentNetworkBlocked =
    errors.length > 0 &&
    errors.every(
      (error) =>
        error.code === "NETWORK_OFFLINE" &&
        /network may restrict torrent playback/i.test(error.message),
    );
  const allNoPeers =
    errors.length > 0 && errors.every((error) => error.code === "NO_PEERS");
  const allMetadataStalled =
    errors.length > 0 &&
    errors.every(
      (error) =>
        error.code === "GATEWAY_TIMEOUT" &&
        /stalled|metadata/i.test(error.message),
    );
  const allEnglishTracksUnavailable =
    errors.length > 0 &&
    errors.every(
      (error) =>
        error.code === "SOURCE_UNAVAILABLE" &&
        /preferred audio|english audio/i.test(error.message),
    );

  if (allNoPeers) {
    return createPlaybackRuntimeError(
      "NO_PEERS",
      getActionMessage(action, {
        play: "None of the selected sources had peers available to start playback.",
        download:
          "None of the selected sources had peers available for download.",
        cast: "None of the selected sources had peers available for casting.",
      }),
      { retryable: true, shouldFallback: false, debugMessage },
    );
  }

  if (allTorrentNetworkBlocked) {
    return createPlaybackRuntimeError(
      "NETWORK_OFFLINE",
      getActionMessage(action, {
        play: "This network may restrict torrent playback. Try another network or choose another source.",
        download:
          "This network may restrict torrent downloads. Try another network or another source.",
        cast: "This network may restrict torrent casting. Try another network or another source.",
      }),
      { retryable: true, shouldFallback: false, debugMessage },
    );
  }

  if (allMetadataStalled) {
    return createPlaybackRuntimeError(
      "GATEWAY_TIMEOUT",
      "The selected torrent sources found peers, but their metadata was not ready in time.",
      { retryable: true, shouldFallback: false, debugMessage },
    );
  }

  if (allEnglishTracksUnavailable) {
    return createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      "The preferred audio was not available on the selected sources.",
      { retryable: true, shouldFallback: false, debugMessage },
    );
  }

  return createPlaybackRuntimeError(
    "NO_PLAYABLE_SOURCE",
    getActionMessage(action, {
      play: "No playable source worked for this title.",
      download: "No downloadable source worked for this title.",
      cast: "No castable source worked for this title.",
    }),
    {
      retryable: true,
      shouldFallback: false,
      debugMessage,
    },
  );
}

function createSessionBudgetExhaustedError(
  session: PlaybackSession,
  action: SessionResolutionAction,
): PlaybackRuntimeError {
  const hadBridgeAttempt = session.attempts.some(
    (attempt) => attempt.sourceType === "torrent",
  );
  const code = hadBridgeAttempt ? "GATEWAY_TIMEOUT" : "PLAYBACK_TIMEOUT";

  return createPlaybackRuntimeError(
    code,
    getActionMessage(action, {
      play: "Sources were found, but none became ready in time. Try another source or retry.",
      download:
        "Sources were found, but none became ready in time for download. Try another source or retry.",
      cast: "Sources were found, but none became ready in time for casting. Try another source or retry.",
    }),
    {
      retryable: true,
      shouldFallback: false,
      debugMessage: "playback-session-time-budget-exhausted",
    },
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  onTimeout?: () => void,
  signal?: AbortSignal,
  onLateValue?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = playbackNow() + Math.max(0, timeoutMs);
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (callback: () => void) => {
      if (settled) return;

      settled = true;
      signal?.removeEventListener("abort", handleAbort);

      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      callback();
    };

    const handleAbort = () =>
      finish(() => {
        timedOut = true;
        reject(new Error("Playback operation cancelled."));
      });
    const handleTimeout = () => {
      finish(() => {
        timedOut = true;
        // Mark the wrapper as settled before aborting the engine.
        // The cancellation rejection from the engine is therefore consumed
        // as a late result instead of replacing the timeout.
        try {
          onTimeout?.();
        } catch (cleanupError) {
          console.warn(
            "[PlaybackSession] Failed to stop timed-out engine:",
            cleanupError,
          );
        }

        reject(new PlaybackResolutionTimeoutError(message));
      });
    };

    promise.then(
      (value) => {
        if (!settled && playbackNow() >= deadline) handleTimeout();
        if (timedOut) onLateValue?.(value);
        else finish(() => resolve(value));
      },
      (error) => finish(() => reject(error)),
    );

    if (signal?.aborted) {
      handleAbort();
      return;
    }
    signal?.addEventListener("abort", handleAbort, { once: true });
    if (timeoutMs <= 0) {
      handleTimeout();
      return;
    }

    timer = setTimeout(handleTimeout, timeoutMs);
  });
}

function abortActivePreparation(sessionId: string, reason?: string) {
  const controller = preparationAbortBySession.get(sessionId);
  preparationAbortBySession.delete(sessionId);
  if (controller && !controller.signal.aborted) controller.abort(reason);
}

async function releaseActiveSource(sessionId: string): Promise<void> {
  const existingRelease = activeReleaseBySession.get(sessionId);
  if (existingRelease) {
    await existingRelease;
    return;
  }

  const source = activeSourceBySession.get(sessionId);
  activeSourceBySession.delete(sessionId);
  if (!source) return;

  const release = source
    .release()
    .catch(() => {
      console.warn("[PlaybackSession] Failed to release prepared source.");
    })
    .finally(() => {
      if (activeReleaseBySession.get(sessionId) === release) {
        activeReleaseBySession.delete(sessionId);
      }
    });
  activeReleaseBySession.set(sessionId, release);
  await release;
}

async function stopActiveSource(sessionId: string, reason?: string) {
  abortActivePreparation(sessionId, reason);
  await releaseActiveSource(sessionId);
}

async function releasePreparedSource(source: PreparedSource) {
  try {
    await source.release();
  } catch {
    console.warn("[PlaybackSession] Failed to release prepared source.");
  }
}

function isPreparationLifecycleCurrent(
  sessionId: string,
  candidateId: string,
  candidate: PlaybackPlanCandidate,
  attemptId: string,
  preparationController: AbortController,
  resolutionGeneration: number,
) {
  const currentSession = getSession(sessionId);
  const currentCandidate = usePlaybackSessionStore
    .getState()
    .getRuntimeCandidate(sessionId, candidateId);
  const currentAttempt = currentSession?.attempts.find(
    (item) => item.id === attemptId,
  );

  return (
    isSessionResolutionCurrent(sessionId, resolutionGeneration) &&
    preparationAbortBySession.get(sessionId) === preparationController &&
    !preparationController.signal.aborted &&
    !!currentSession &&
    !isTerminal(currentSession) &&
    currentSession.selectedCandidateId === candidateId &&
    currentCandidate === candidate &&
    currentAttempt?.candidateId === candidateId &&
    currentAttempt.status === "attempting"
  );
}

function clearSessionBreadcrumbState(sessionId: string) {
  excludedRecoverySources.delete(sessionId);
  audioPreferenceBySession.delete(sessionId);
  for (const key of lastGatewayBreadcrumbPhaseBySession.keys()) {
    if (key.startsWith(`${sessionId}:`)) {
      lastGatewayBreadcrumbPhaseBySession.delete(key);
    }
  }
}

function recordGatewayEvent(
  sessionId: string,
  candidateId: string,
  progress: GatewayJobProgress,
) {
  const session = getSession(sessionId);
  if (
    !session ||
    isTerminal(session) ||
    session.selectedCandidateId !== candidateId
  ) {
    return;
  }

  if (!progress.id) {
    if (progress.phase === "creating_gateway_job") {
      dispatchSessionStatus(sessionId, "creating_gateway_job");
    }
    return;
  }

  let current = getSession(sessionId);
  if (!current || isTerminal(current)) return;

  if (current.gatewayJobId !== progress.id) {
    usePlaybackSessionStore.getState().dispatchPlaybackEvent(sessionId, {
      type: "gateway_job_attached",
      gatewayJobId: progress.id,
      candidateId,
    });
    current = getSession(sessionId);
  }

  if (!progress.phase || !current || isTerminal(current)) return;

  const breadcrumbKey = `${sessionId}:${candidateId}:${progress.id}`;
  const lastPhase = lastGatewayBreadcrumbPhaseBySession.get(breadcrumbKey);
  if (lastPhase !== progress.phase) {
    lastGatewayBreadcrumbPhaseBySession.set(breadcrumbKey, progress.phase);
    addMobileBreadcrumb({
      category: "gateway",
      message: "gateway.job_phase_changed",
      data: {
        sessionId,
        candidateId,
        gatewayJobId: progress.id,
        phase: progress.phase,
        state: progress.state,
        peerCount: progress.peerCount,
        progress:
          typeof progress.progress === "number"
            ? Math.round(progress.progress * 100) / 100
            : undefined,
      },
    });
  }

  usePlaybackSessionStore
    .getState()
    .recordGatewayProgress(
      sessionId,
      progress.id,
      progress.phase as PlaybackGatewayPhase,
      progress.progress ?? undefined,
      progress.peerCount ?? undefined,
    );
}

function selectCandidate(
  sessionId: string,
  candidateId: string,
  reason?: string,
) {
  const session = getSession(sessionId);
  if (
    !session ||
    isTerminal(session) ||
    session.selectedCandidateId === candidateId
  ) {
    return;
  }

  if (session.selectedCandidateId) {
    usePlaybackSessionStore
      .getState()
      .recordFallback(
        sessionId,
        session.selectedCandidateId,
        candidateId,
        reason || "Trying another source automatically.",
      );
    addMobileBreadcrumb({
      category: "playback",
      message: "playback.fallback_triggered",
      level: "warning",
      data: {
        sessionId,
        fromCandidateId: session.selectedCandidateId,
        toCandidateId: candidateId,
        reason,
      },
    });
    return;
  }

  usePlaybackSessionStore.getState().dispatchPlaybackEvent(sessionId, {
    type: "candidate_selected",
    candidateId,
    reason,
  });
}

async function attemptCandidate(
  sessionId: string,
  candidateId: string,
  hasFallback: boolean,
  action: SessionResolutionAction,
  resolutionGeneration: number,
  durationHintSeconds?: number,
): Promise<PlaybackSessionInternalResolutionResult> {
  const store = usePlaybackSessionStore.getState();
  const session = getSession(sessionId);
  const candidate = store.getRuntimeCandidate(sessionId, candidateId);

  if (!isSessionResolutionCurrent(sessionId, resolutionGeneration)) {
    return cancelledResolution(sessionId, action);
  }

  if (!session || !candidate) {
    const error = createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      getActionMessage(action, {
        play: "Playback needs to be prepared again.",
        download: "Download needs to be prepared again.",
        cast: "Casting needs to be prepared again.",
      }),
      { retryable: true, shouldFallback: false },
    );
    failActiveSession(sessionId, error);
    return { ok: false, sessionId, error };
  }

  const attempt = store.startAttempt(sessionId, candidateId);
  const stream = getCandidateStream(sessionId, candidate);
  const unsupportedCodecReason = getUnsupportedWebCodecReason(stream);
  addMobileBreadcrumb({
    category: "playback",
    message: "playback.candidate_attempted",
    data: {
      sessionId,
      action,
      candidateId,
      attemptId: attempt.id,
      candidateRank: candidate.rank,
      candidateKind: candidate.kind,
      requiresBridge: candidate.requiresBridge,
      requiresRemux: candidate.requiresRemux,
      hasFallback,
    },
  });

  if (action === "download") {
    try {
      requireOfflineDownloadEligibility(stream);
    } catch (error) {
      const runtimeError = toSafeRuntimeError(error, candidate, hasFallback);
      store.dispatchPlaybackEvent(sessionId, {
        type: "attempt_failed",
        attemptId: attempt.id,
        candidateId,
        error: toPlaybackSessionError(runtimeError),
      });
      addMobileBreadcrumb({
        category: "playback",
        message: "playback.candidate_failed",
        level: "warning",
        data: {
          sessionId,
          action,
          candidateId,
          attemptId: attempt.id,
          code: runtimeError.code,
          shouldFallback: runtimeError.shouldFallback,
        },
      });
      return { ok: false, sessionId, error: runtimeError };
    }
  }

  if (action !== "cast" && unsupportedCodecReason) {
    const error = createPlaybackRuntimeError("UNSUPPORTED_CODEC", undefined, {
      retryable: false,
      shouldFallback: true,
      debugMessage: unsupportedCodecReason,
    });
    store.dispatchPlaybackEvent(sessionId, {
      type: "attempt_failed",
      attemptId: attempt.id,
      candidateId,
      error: toPlaybackSessionError(error),
    });
    addMobileBreadcrumb({
      category: "playback",
      message: "playback.candidate_failed",
      level: "warning",
      data: {
        sessionId,
        action,
        candidateId,
        attemptId: attempt.id,
        code: error.code,
        shouldFallback: error.shouldFallback,
      },
    });
    return { ok: false, sessionId, error };
  }

  // Primary viewing can consume a fragmented MP4 as the torrent arrives. Keep
  // the completed seekable MP4 path for download and cast, which need stable
  // byte ranges rather than the fastest possible first frame. Planner v3
  // already carries this decision in its exact delivery route, so only the
  // isolated v2 compatibility adapter still needs the legacy hint.
  const streamForResolution: Stream =
    !isRoutedCandidate(candidate) && action === "play" && stream.infoHash
      ? {
          ...stream,
          behaviorHints: {
            ...stream.behaviorHints,
            remuxStrategy: "progressive-fmp4",
          },
        }
      : stream;

  await stopActiveSource(sessionId, "Preparing the selected source.");
  const sessionAfterRelease = getSession(sessionId);
  if (
    !isSessionResolutionCurrent(sessionId, resolutionGeneration) ||
    !sessionAfterRelease ||
    isTerminal(sessionAfterRelease)
  ) {
    return {
      ok: false,
      sessionId,
      error: isSessionResolutionCurrent(sessionId, resolutionGeneration)
        ? sessionAfterRelease
          ? runtimeErrorFromSession(sessionAfterRelease)
          : createPlaybackRuntimeError("SOURCE_UNAVAILABLE")
        : cancelledResolution(sessionId, action).error,
    };
  }

  if (candidate.requiresBridge || candidate.kind === "torrent") {
    dispatchSessionStatus(sessionId, "checking_bridge");
  } else {
    dispatchSessionStatus(sessionId, "probing_playback_url");
  }

  const onGateway = (progress: GatewayJobProgress) =>
    recordGatewayEvent(sessionId, candidateId, progress);
  const preparationController = new AbortController();
  preparationAbortBySession.set(sessionId, preparationController);

  try {
    if (candidate.requiresBridge || candidate.kind === "torrent") {
      await ensureBridgeReadiness({ signal: preparationController.signal });
    }
    if (action === "play" && candidate.kind === "torrent") {
      const networkProbe = await ensureTorrentNetworkReadiness({
        signal: preparationController.signal,
      });
      if (networkProbe.torrentNetworkProbe.status === "blocked") {
        throw new TorrentNetworkBlockedError();
      }
    }
    const actionDeviceProfile =
      action === "cast" ? getDeviceProfile() : session.deviceProfile;
    const preflight = preflightStreamAction(action, stream, {
      deviceProfile: actionDeviceProfile,
      requiresRemux: candidate.requiresRemux,
    });
    recordPlaybackDebugEvent({
      category: "playback",
      message: "playback.action_preflight",
      data: {
        action,
        candidateKind: candidate.kind,
        ready: preflight.ready,
        reason: preflight.reason,
        requiresBridge: preflight.requiresBridge,
        retryable: preflight.retryable,
      },
    });
    requireActionPreflight(preflight);
    const currentSession = getSession(sessionId);
    if (
      !isSessionResolutionCurrent(sessionId, resolutionGeneration) ||
      !currentSession ||
      isTerminal(currentSession)
    ) {
      return {
        ok: false,
        sessionId,
        error: isSessionResolutionCurrent(sessionId, resolutionGeneration)
          ? currentSession
            ? runtimeErrorFromSession(currentSession)
            : createPlaybackRuntimeError("SOURCE_UNAVAILABLE")
          : cancelledResolution(sessionId, action).error,
      };
    }

    const timeoutMs = getCandidateTimeoutMs(currentSession, candidate);
    const sourcePreparer = buildRuntimeSourcePreparer(
      candidate,
      currentSession,
    );
    const preparationCandidate = candidateWithPreparationStream(
      candidate,
      streamForResolution,
    );
    if (action === "play" && !audioPreferenceBySession.has(sessionId)) {
      audioPreferenceBySession.set(
        sessionId,
        usePlayerStore.getState().preferredAudioLang,
      );
    }
    const audioLanguage =
      action === "play" ? audioPreferenceBySession.get(sessionId) : undefined;
    const preparation = isRoutedCandidate(preparationCandidate)
      ? sourcePreparer.prepare({
          action,
          audioLanguage,
          durationHintSeconds,
          attemptId: attempt.id,
          requestId: attempt.id,
          candidate: preparationCandidate,
          route: preparationCandidate.route,
          signal: preparationController.signal,
          onGatewayProgress: onGateway,
        })
      : sourcePreparer.prepare({
          action,
          audioLanguage,
          durationHintSeconds,
          attemptId: attempt.id,
          requestId: attempt.id,
          candidate: preparationCandidate,
          signal: preparationController.signal,
          onGatewayProgress: onGateway,
        });
    const preparedSource = await withTimeout(
      preparation,
      timeoutMs,
      getActionMessage(action, {
        play: "Playback source preparation timed out.",
        download: "Download source preparation timed out.",
        cast: "Cast source preparation timed out.",
      }),
      () => {
        if (
          preparationAbortBySession.get(sessionId) === preparationController
        ) {
          preparationController.abort("Source preparation timed out.");
        }
      },
      resolutionAbortBySession.get(sessionId)?.signal,
      (lateSource) => {
        void releasePreparedSource(lateSource);
      },
    );

    if (
      !isPreparationLifecycleCurrent(
        sessionId,
        candidateId,
        candidate,
        attempt.id,
        preparationController,
        resolutionGeneration,
      )
    ) {
      await releasePreparedSource(preparedSource);
      const supersededSession = getSession(sessionId);
      return {
        ok: false,
        sessionId,
        error: supersededSession
          ? runtimeErrorFromSession(supersededSession)
          : createPlaybackRuntimeError("SOURCE_UNAVAILABLE"),
      };
    }

    const expectedRoute = isRoutedCandidate(candidate)
      ? candidate.route
      : undefined;
    const routeMatchesAttempt =
      sameRoute(preparedSource.route, expectedRoute) ||
      (Boolean(preparedSource.bridgeJobId) &&
        isAllowedBridgeDeliveryUpgrade(preparedSource.route, expectedRoute));
    if (
      preparedSource.released ||
      preparedSource.attemptId !== attempt.id ||
      !routeMatchesAttempt
    ) {
      await releasePreparedSource(preparedSource);
      throw new SourcePreparationError(
        "INVALID_SOURCE",
        "The prepared source does not match the active playback attempt and route.",
        { retryable: false, shouldFallback: false },
      );
    }

    const latestSession = getSession(sessionId);
    if (!latestSession || isTerminal(latestSession)) {
      await releasePreparedSource(preparedSource);
      return {
        ok: false,
        sessionId,
        error: latestSession
          ? runtimeErrorFromSession(latestSession)
          : createPlaybackRuntimeError("SOURCE_UNAVAILABLE"),
      };
    }

    const { uri } = preparedSource;
    if (!uri || uri.length === 0) {
      await releasePreparedSource(preparedSource);
      if (candidate.requiresBridge || candidate.kind === "torrent") {
        requireActionPreflight(
          preflightStreamAction(action, stream, {
            deviceProfile: actionDeviceProfile,
            requiresRemux: candidate.requiresRemux,
          }),
        );
        if (streamEngineManager.bridgeStatus === "no-peers") {
          throw new Error("No peers found.");
        }
      }
      throw new Error("Source did not return a playback URL.");
    }

    activeSourceBySession.set(sessionId, preparedSource);
    if (action === "play") {
      const budget = playbackBudget(currentSession);
      budget.firstFrameDeadline = Math.min(
        budget.deadline,
        playbackNow() + PLAYBACK_FIRST_FRAME_MS,
      );
    }
    const resolvedStream = preparedSource.stream;
    const eligibility =
      action === "download"
        ? requireOfflineDownloadEligibility(resolvedStream)
        : undefined;

    store.dispatchPlaybackEvent(sessionId, {
      type: "attempt_ready",
      attemptId: attempt.id,
      candidateId,
    });
    addMobileBreadcrumb({
      category: "playback",
      message: "playback.candidate_ready",
      data: {
        sessionId,
        action,
        candidateId,
        attemptId: attempt.id,
        candidateKind: candidate.kind,
        requiresBridge: candidate.requiresBridge,
        requiresRemux: candidate.requiresRemux,
      },
    });

    return {
      ok: true,
      sessionId,
      candidateId,
      attemptId: attempt.id,
      stream: resolvedStream,
      uri,
      route: preparedSource.route,
      bridgeJobId: preparedSource.bridgeJobId,
      runtime: preparedSource.runtime,
      eligibility,
    };
  } catch (error) {
    if (
      isStreamEngineCancellationError(error) ||
      (isSourcePreparationError(error) && error.isCancellation)
    ) {
      invalidateSessionResolution(sessionId);
      let cancelledSession = getSession(sessionId);
      if (cancelledSession && !isTerminal(cancelledSession)) {
        store.cancelSession(
          sessionId,
          getActionMessage(action, {
            play: "Playback preparation was cancelled.",
            download: "Download preparation was cancelled.",
            cast: "Cast preparation was cancelled.",
          }),
        );
        cancelledSession = getSession(sessionId);
      }

      await stopActiveSource(sessionId, "Source preparation was cancelled.");
      clearSessionBreadcrumbState(sessionId);
      return {
        ok: false,
        sessionId,
        error: cancelledSession
          ? runtimeErrorFromSession(cancelledSession)
          : createPlaybackRuntimeError("SOURCE_UNAVAILABLE", undefined, {
              retryable: false,
              shouldFallback: false,
            }),
      };
    }

    const latestSession = getSession(sessionId);
    if (!latestSession || isTerminal(latestSession)) {
      await stopActiveSource(sessionId, "Playback session ended.");
      return {
        ok: false,
        sessionId,
        error: latestSession
          ? runtimeErrorFromSession(latestSession)
          : createPlaybackRuntimeError("SOURCE_UNAVAILABLE"),
      };
    }

    const runtimeError = toSafeRuntimeError(error, candidate, hasFallback);
    store.dispatchPlaybackEvent(sessionId, {
      type: "attempt_failed",
      attemptId: attempt.id,
      candidateId,
      error: toPlaybackSessionError(runtimeError),
    });
    addMobileBreadcrumb({
      category: "playback",
      message: "playback.candidate_failed",
      level: "warning",
      data: {
        sessionId,
        action,
        candidateId,
        attemptId: attempt.id,
        code: runtimeError.code,
        shouldFallback: runtimeError.shouldFallback,
      },
    });
    await stopActiveSource(sessionId, "Source preparation failed.");
    return { ok: false, sessionId, error: runtimeError };
  } finally {
    if (preparationAbortBySession.get(sessionId) === preparationController) {
      preparationAbortBySession.delete(sessionId);
    }
  }
}

async function resolveCandidateChain(
  sessionId: string,
  action: SessionResolutionAction,
  resolutionGeneration: number,
  startCandidateId?: string,
  initialFallbackReason?: string,
  durationHintSeconds?: number,
): Promise<PlaybackSessionInternalResolutionResult> {
  const store = usePlaybackSessionStore.getState();
  const session = getSession(sessionId);
  if (!session) {
    return {
      ok: false,
      sessionId,
      error: createPlaybackRuntimeError("SOURCE_UNAVAILABLE"),
    };
  }
  if (!isSessionResolutionCurrent(sessionId, resolutionGeneration)) {
    return cancelledResolution(sessionId, action);
  }
  if (session.action !== action) {
    const error = createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      `This session cannot be used for ${action}.`,
      { retryable: false, shouldFallback: false },
    );
    failActiveSession(sessionId, error);
    return { ok: false, sessionId, error };
  }
  if (isTerminal(session)) {
    return { ok: false, sessionId, error: runtimeErrorFromSession(session) };
  }

  const activeSourceResolution = getActiveSourceResolution(
    sessionId,
    action,
    startCandidateId,
  );
  if (activeSourceResolution) return activeSourceResolution;

  if (!store.hasRuntimeCandidates(sessionId)) {
    const error = createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      getActionMessage(action, {
        play: "Playback needs to be prepared again.",
        download: "Download needs to be prepared again.",
        cast: "Casting needs to be prepared again.",
      }),
      { retryable: true, shouldFallback: false },
    );
    failActiveSession(sessionId, error);
    return { ok: false, sessionId, error };
  }

  const candidates = [...session.candidates].sort((a, b) => a.rank - b.rank);
  const startIndex = startCandidateId
    ? candidates.findIndex((candidate) => candidate.id === startCandidateId)
    : Math.max(
        0,
        candidates.findIndex(
          (candidate) => candidate.id === session.selectedCandidateId,
        ),
      );
  const orderedCandidates = startIndex >= 0 ? candidates.slice(startIndex) : [];
  const attemptedCandidateIds = new Set(
    session.attempts
      .filter((attempt) => attempt.status !== "pending")
      .map((attempt) => attempt.candidateId),
  );
  const seenSources = new Set(excludedRecoverySources.get(sessionId));
  for (const id of attemptedCandidateIds) {
    const previous = store.getRuntimeCandidate(sessionId, id);
    const identity = previous && getStableCandidateSourceIdentity(previous);
    if (identity) seenSources.add(identity);
  }
  const unattemptedCandidates = orderedCandidates.filter((candidate) => {
    if (attemptedCandidateIds.has(candidate.id)) return false;
    const runtime = store.getRuntimeCandidate(sessionId, candidate.id);
    const identity = runtime && getStableCandidateSourceIdentity(runtime);
    if (identity && seenSources.has(identity)) return false;
    if (identity) seenSources.add(identity);
    return true;
  });
  const automaticAttemptsUsed =
    action === "play"
      ? (automaticPlayAttemptCountBySession.get(sessionId) ?? 0)
      : action === "download"
        ? session.attempts.filter((attempt) => attempt.status !== "pending")
            .length
        : 0;
  const automaticAttemptsRemaining = Math.max(
    0,
    MAX_AUTOMATIC_CANDIDATES - automaticAttemptsUsed,
  );
  const candidatesToAttempt =
    action === "play" || action === "download"
      ? unattemptedCandidates.slice(0, automaticAttemptsRemaining)
      : unattemptedCandidates;

  if (
    (action === "play" || action === "download") &&
    candidatesToAttempt.length === 0
  ) {
    const terminalError = createAllCandidatesFailedError(
      getSession(sessionId),
      action,
    );
    failActiveSession(sessionId, terminalError);
    automaticPlayAttemptCountBySession.delete(sessionId);
    return { ok: false, sessionId, error: terminalError };
  }
  let fallbackReason = initialFallbackReason;

  for (const [index, candidate] of candidatesToAttempt.entries()) {
    const currentSession = getSession(sessionId);
    if (
      !isSessionResolutionCurrent(sessionId, resolutionGeneration) ||
      !currentSession ||
      isTerminal(currentSession)
    ) {
      return {
        ok: false,
        sessionId,
        error: isSessionResolutionCurrent(sessionId, resolutionGeneration)
          ? currentSession
            ? runtimeErrorFromSession(currentSession)
            : createPlaybackRuntimeError("SOURCE_UNAVAILABLE")
          : cancelledResolution(sessionId, action).error,
      };
    }

    // Do not turn every remaining candidate into an immediate zero-ms failure
    // once the session-wide envelope has elapsed. The previous behaviour
    // resulted in a misleading "No playable source" terminal state despite
    // having discovered sources and possibly still receiving peers/remux data.
    if (getRemainingBudgetMs(currentSession) <= 0) {
      const error = createSessionBudgetExhaustedError(currentSession, action);
      failActiveSession(sessionId, error);
      return { ok: false, sessionId, error };
    }

    if (action === "play") {
      automaticPlayAttemptCountBySession.set(
        sessionId,
        (automaticPlayAttemptCountBySession.get(sessionId) ?? 0) + 1,
      );
    }
    selectCandidate(sessionId, candidate.id, fallbackReason);
    const hasFallback = index < candidatesToAttempt.length - 1;
    const result = await attemptCandidate(
      sessionId,
      candidate.id,
      hasFallback,
      action,
      resolutionGeneration,
      durationHintSeconds,
    );
    if (result.ok) {
      return {
        ...result,
        fallbackReason:
          candidate.id === session.selectedCandidateId
            ? undefined
            : fallbackReason,
      };
    }

    fallbackReason = result.error.message;
    if (!result.error.shouldFallback) {
      failActiveSession(sessionId, result.error);
      automaticPlayAttemptCountBySession.delete(sessionId);
      return result;
    }
    if (isTerminal(getSession(sessionId))) return result;
  }

  const terminalError = createAllCandidatesFailedError(
    getSession(sessionId),
    action,
  );
  failActiveSession(sessionId, terminalError);
  if (action === "play") automaticPlayAttemptCountBySession.delete(sessionId);
  return { ok: false, sessionId, error: terminalError };
}

function runSessionResolutionSingleFlight(
  sessionId: string,
  resolve: (
    resolutionGeneration: number,
  ) => Promise<PlaybackSessionInternalResolutionResult>,
) {
  const existing = resolutionBySession.get(sessionId);
  if (existing) return existing;

  const resolutionGeneration = beginSessionResolution(sessionId);
  const resolution = resolve(resolutionGeneration).finally(() => {
    if (resolutionBySession.get(sessionId) === resolution) {
      resolutionBySession.delete(sessionId);
      if (
        resolutionGenerationBySession.get(sessionId) === resolutionGeneration
      ) {
        resolutionGenerationBySession.delete(sessionId);
        resolutionAbortBySession.delete(sessionId);
      }
    }
  });
  resolutionBySession.set(sessionId, resolution);
  return resolution;
}

export function resolvePlaybackSession(
  sessionId: string,
  startCandidateId?: string,
  durationHintSeconds?: number,
): Promise<PlaybackSessionResolutionResult> {
  return runSessionResolutionSingleFlight(sessionId, (resolutionGeneration) =>
    resolveCandidateChain(
      sessionId,
      "play",
      resolutionGeneration,
      startCandidateId,
      undefined,
      durationHintSeconds,
    ),
  );
}

export async function resolveDownloadSession(
  sessionId: string,
  startCandidateId?: string,
): Promise<PlaybackSessionDownloadResolutionResult> {
  const resolution = runSessionResolutionSingleFlight(
    sessionId,
    async (resolutionGeneration) => {
      const result = await resolveCandidateChain(
        sessionId,
        "download",
        resolutionGeneration,
        startCandidateId,
      );
      if (!result.ok || result.eligibility) return result;

      const error = createPlaybackRuntimeError(
        "SOURCE_UNAVAILABLE",
        "Download eligibility could not be verified.",
        { retryable: true, shouldFallback: false },
      );
      if (!isSessionResolutionCurrent(sessionId, resolutionGeneration)) {
        return cancelledResolution(sessionId, "download");
      }
      failActiveSession(sessionId, error);
      return { ok: false, sessionId, error };
    },
  );

  const result = await resolution;
  if (!result.ok) return result;
  if (result.eligibility) {
    return { ...result, eligibility: result.eligibility };
  }

  return {
    ok: false,
    sessionId,
    error: createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      "Download eligibility could not be verified.",
      { retryable: true, shouldFallback: false },
    ),
  };
}

export function resolveCastSession(
  sessionId: string,
  startCandidateId?: string,
): Promise<PlaybackSessionResolutionResult> {
  return runSessionResolutionSingleFlight(sessionId, (resolutionGeneration) =>
    resolveCandidateChain(
      sessionId,
      "cast",
      resolutionGeneration,
      startCandidateId,
    ),
  );
}

async function advanceSessionAfterFailure(
  sessionId: string,
  candidateId: string,
  attemptId: string | null,
  error: PlaybackRuntimeError,
  action: "play" | "cast",
  resolutionGeneration: number,
): Promise<PlaybackSessionResolutionResult> {
  const store = usePlaybackSessionStore.getState();
  const session = getSession(sessionId);
  if (!session) return { ok: false, sessionId, error };
  if (!isSessionResolutionCurrent(sessionId, resolutionGeneration)) {
    return cancelledResolution(sessionId, action);
  }
  if (session.action !== action) {
    const actionError = createPlaybackRuntimeError(
      "SOURCE_UNAVAILABLE",
      `This session cannot be used for ${action}.`,
      { retryable: false, shouldFallback: false },
    );
    failActiveSession(sessionId, actionError);
    return { ok: false, sessionId, error: actionError };
  }
  if (isTerminal(session)) {
    return { ok: false, sessionId, error: runtimeErrorFromSession(session) };
  }

  if (
    action === "play" &&
    (session.selectedCandidateId !== candidateId ||
      (attemptId !== null &&
        activeSourceBySession.get(sessionId)?.attemptId !== attemptId))
  ) {
    return cancelledResolution(sessionId, action);
  }

  // A post-play failure starts one recovery window. Further failures and
  // partial discovery inherit it until real progress confirms the replacement.
  if (action === "play") {
    const budget = playbackBudget(session);
    if (
      !budget.recovery &&
      budget.playedAttemptId === attemptId &&
      error.shouldFallback
    ) {
      budget.deadline = playbackNow() + PLAYBACK_RECOVERY_BUDGET_MS;
      budget.recovery = true;
    }
  }

  const release = stopActiveSource(
    sessionId,
    "Switching to a fallback source.",
  );
  if (action === "play") {
    try {
      await withTimeout(
        release,
        getRemainingBudgetMs(session),
        "Playback recovery timed out.",
        undefined,
        resolutionAbortBySession.get(sessionId)?.signal,
      );
    } catch {
      if (!isSessionResolutionCurrent(sessionId, resolutionGeneration))
        return cancelledResolution(sessionId, action);
      const timeout = createSessionBudgetExhaustedError(session, action);
      if (isSessionResolutionCurrent(sessionId, resolutionGeneration))
        failActiveSession(sessionId, timeout);
      return { ok: false, sessionId, error: timeout };
    }
  } else {
    await release;
  }
  if (!isSessionResolutionCurrent(sessionId, resolutionGeneration)) {
    return cancelledResolution(sessionId, action);
  }
  const currentSession = getSession(sessionId);
  if (!currentSession) return cancelledResolution(sessionId, action);
  const attempt =
    currentSession.attempts.find((item) => item.id === attemptId) ||
    [...currentSession.attempts]
      .reverse()
      .find((item) => item.candidateId === candidateId);
  const candidates = [...currentSession.candidates].sort(
    (a, b) => a.rank - b.rank,
  );
  const candidateIndex = candidates.findIndex(
    (candidate) => candidate.id === candidateId,
  );
  const nextCandidate = candidates[candidateIndex + 1];
  const safeError = createPlaybackRuntimeError(error.code, undefined, {
    retryable: error.retryable,
    shouldFallback: error.shouldFallback && Boolean(nextCandidate),
    retryAfterMs: error.retryAfterMs,
    debugMessage: error.debugMessage || error.message,
  });

  if (attempt && attempt.status !== "failed") {
    store.dispatchPlaybackEvent(sessionId, {
      type: "attempt_failed",
      attemptId: attempt.id,
      candidateId,
      error: toPlaybackSessionError(safeError),
    });
  }

  if (!error.shouldFallback || !nextCandidate) {
    failActiveSession(sessionId, { ...safeError, shouldFallback: false });
    automaticPlayAttemptCountBySession.delete(sessionId);
    return {
      ok: false,
      sessionId,
      error: { ...safeError, shouldFallback: false },
    };
  }

  return resolveCandidateChain(
    sessionId,
    action,
    resolutionGeneration,
    nextCandidate.id,
    safeError.message,
  );
}

export function advancePlaybackSessionAfterFailure(
  sessionId: string,
  candidateId: string,
  attemptId: string | null,
  error: PlaybackRuntimeError,
): Promise<PlaybackSessionResolutionResult> {
  return runSessionResolutionSingleFlight(sessionId, (resolutionGeneration) =>
    advanceSessionAfterFailure(
      sessionId,
      candidateId,
      attemptId,
      error,
      "play",
      resolutionGeneration,
    ),
  );
}

export function advanceCastSessionAfterFailure(
  sessionId: string,
  candidateId: string,
  attemptId: string | null,
  error: PlaybackRuntimeError,
): Promise<PlaybackSessionResolutionResult> {
  return runSessionResolutionSingleFlight(sessionId, (resolutionGeneration) =>
    advanceSessionAfterFailure(
      sessionId,
      candidateId,
      attemptId,
      error,
      "cast",
      resolutionGeneration,
    ),
  );
}

export function markPlaybackSessionBuffering(sessionId: string) {
  dispatchSessionStatus(sessionId, "buffering");
}

export function markPlaybackSessionPlaying(sessionId: string) {
  dispatchSessionStatus(sessionId, "playing");
}

export function markPlaybackSessionCasting(sessionId: string) {
  dispatchSessionStatus(sessionId, "casting");
}

export function failPlaybackSession(
  sessionId: string,
  error: PlaybackRuntimeError,
) {
  playbackRecoveryBySession.delete(sessionId);
  invalidateSessionResolution(sessionId);
  void stopActiveSource(sessionId, "Playback session failed.");
  clearSessionBreadcrumbState(sessionId);
  failActiveSession(sessionId, error);
  automaticPlayAttemptCountBySession.delete(sessionId);
}

export function completePlaybackSession(sessionId: string) {
  playbackRecoveryBySession.delete(sessionId);
  invalidateSessionResolution(sessionId);
  void stopActiveSource(sessionId, "Playback session completed.");
  clearSessionBreadcrumbState(sessionId);
  const session = getSession(sessionId);
  if (session && !isTerminal(session)) {
    usePlaybackSessionStore.getState().completeSession(sessionId);
  }
  automaticPlayAttemptCountBySession.delete(sessionId);
}

export function cancelPlaybackSession(sessionId: string, reason?: string) {
  playbackRecoveryBySession.delete(sessionId);
  invalidateSessionResolution(sessionId);
  const session = getSession(sessionId);

  if (session && !isTerminal(session)) {
    usePlaybackSessionStore.getState().cancelSession(sessionId, reason);
  }

  void stopActiveSource(sessionId, reason || "Playback session cancelled.");
  clearSessionBreadcrumbState(sessionId);
  automaticPlayAttemptCountBySession.delete(sessionId);
}
