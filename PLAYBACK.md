# Playback Control Plane

## Goal

Streamer should behave like a mainstream streaming app: the user chooses a
title, presses Play, and the app handles source selection, bridge preparation,
fallback, download preparation, and cast preparation without exposing source
complexity by default.

The playback control plane is now session-first for the primary Play, Download,
and Cast flows. The shared contract is `PlaybackSession` in `@streamer/shared`.
Current work should keep hardening reliability and UX copy around this model
instead of replacing it.

The player/runtime boundaries, exact Play-to-first-frame sequence, track
catalog, subtitle fetch paths and lifecycle cleanup are documented in
[docs/PLAYER_ARCHITECTURE.md](./docs/PLAYER_ARCHITECTURE.md).

## Deferred Quality Preference Semantics

Player Settings edits the existing persisted exact quality allowlist. `Auto`
selects every supported value; 4K/1080p/720p/480p toggle those same values and
at least one must remain selected. A preference change is an input to the next
planner request or playback launch only. It must never replace, restart, or
re-resolve the currently active stream. The active `PlaybackSession`, prepared
source lease, fallback list, and media URL remain unchanged until a new normal
planning action begins.

## Runtime Plans Versus Persisted Sessions

`PlaybackPlan` and `MediaCandidate` are runtime planning contracts. A
`MediaCandidate` contains a full `Stream`, which may include short-lived or
sensitive fields such as URLs, magnet-derived identifiers, or external URLs.

Planner v3 returns:

- opaque UUID candidate IDs
- a deterministic `orderedCandidates` list
- top-level `selectedCandidate` and `fallbackCandidates`
- typed `rejectedCandidates` and decision reasons
- requested-action eligibility
- an explicit execution target, delivery and capability set for every accepted
  route
- selected-path bridge, remux, and device compatibility details
- action-specific timeout budgets
- `sourceDiscovery` with only `partial`/`complete` status and a usable-candidate
  count

Candidate ordering is deterministic for the same normalized source set and
device/action input. Candidate IDs are opaque and plan-local; callers must not
expect the same UUID across separate plan requests.

Planner v3 fields are canonical for new code. Planner v2 and its nested `plan`
object remain an isolated compatibility input during migration. Server and
client validate the versioned response with the shared Zod schemas. A v3 route
never silently downgrades to URL inference when its execution target or
delivery cannot be prepared.

The legacy `/api/playback/plan` response is explicitly marked deprecated and
points consumers to the v3 route through response metadata. The mobile client
keeps the v2 request in one compatibility adapter only: it uses the v3 route
first and sends a bounded compatibility signal when an older server requires a
fallback. Server-side planner evidence exposes only process-level counters for
v3 success, v3 no-route outcomes, unsupported compatibility fallback, and v2
legacy selection. It never includes account ids, request ids, titles,
candidate ids, source data, URLs, or error text.

`PlaybackSession` is the persistence-safe source of truth for one play,
download, or cast workflow. It stores:

- content and action
- ordered candidate snapshots
- attempt history
- gateway job identity
- device, bridge, and cast capability snapshots
- timeout budget
- typed terminal error
- typed event log

It deliberately does not store:

- `Stream`
- resolved media URLs
- manifest URLs
- magnet links
- info hashes
- external URLs
- bridge URLs

Resolved media URLs remain transient runtime data. They may expire, contain
credentials, or be unusable after an app restart.

The mobile client now has:

- `services/playback/PlaybackSessionReducer.ts` for pure session creation,
  typed event reduction, lifecycle validation, and runtime-error sanitization
- `stores/playbackSessionStore.ts` for persisted sessions and active-session
  selection, typed event dispatch, attempt creation, gateway progress,
  fallback, failure, and cancellation helpers
- `services/playback/PlaybackSessionPlaybackService.ts` for Play Best and
  Download candidate preparation, planner timeout budgets, gateway progress,
  single-flight fallback, attempt-bound prepared-source lease ownership,
  action-aware offline eligibility, and persistence-safe runtime error handling
- `hooks/usePlaybackSessionBinding.ts` for player-route planning ownership,
  partial-discovery replan single-flight, and provisional-session route-exit
  cleanup; it delegates all durable session transitions to the existing store
  and playback service
- `hooks/usePlaybackUriBinding.ts` for the transient session/legacy source URI
  boundary, codec policy, and fallback handoff; it never persists a resolved
  media URL
- `services/sourcePreparation/` for exact route binding and direct, HLS,
  bridge-v1 and bounded legacy preparation adapters
- `services/bridge/BridgeV1PlaybackRuntime.ts` for the already-prepared opaque
  bridge job's runtime-only metrics, track, subtitle, thumbnail and seekable
  handoff capabilities
- an in-memory runtime mapping from session-local candidate IDs to planner
  candidates

Only `PlaybackSession` records are persisted. Planner candidates and their raw
`Stream` values are kept in memory and are deliberately lost on restart. A
rehydrated session with candidates but without runtime mappings reports
`requiresReplan`; callers must request a new plan instead of trying to reuse
stale media data.

Do not confuse the shared playback control-plane `PlaybackSession` with the
legacy device-presence records named `PlaybackSession` in
`apps/mobile/hooks/useRemoteControl.ts` and
`server/src/modules/sessions/session.service.ts`. Those Redis-backed records
only describe remote-control presence and current position.

## Identifier Rules

Session, candidate, attempt, event, and gateway job identifiers in persisted
sessions are opaque UUIDs.

Do not derive persisted candidate IDs from a URL, magnet, info hash, add-on
response, planner candidate ID, or another raw source identifier. Runtime code
may keep a temporary mapping from an opaque session candidate ID to a
`MediaCandidate`, but that mapping is not part of persisted session state.

## Schema Versioning

`PlaybackSession` starts at `schemaVersion: 1`.

Any future persisted shape change must either:

1. remain backwards compatible, or
2. add an explicit migration before increasing the schema version.

## Event Model

The event log is append-only and explains how a session reached its current
state. Events cover:

- session creation and status transitions
- candidate selection
- attempt start, ready, failure, and skip
- gateway job attachment and progress
- fallback transitions
- terminal failure, cancellation, and completion

Events must remain persistence-safe. Do not add raw source or media URLs to an
event payload or error message.

## Current And Future Ownership

Play Best now creates a `PlaybackSession` in `PlaybackOrchestrator`, then the
player resolves candidates through `PlaybackSessionPlaybackService`.
`playerStore` keeps only transient session/candidate/attempt context and does
not use its legacy raw fallback queue for session-driven playback. Manual
advanced source playback remains supported separately.

Primary Download now creates and resolves a `PlaybackSession` through
`PlaybackOrchestrator` and records URL-free download progress, local-file
verification, completion, failure, and cancellation events. Manual advanced
source downloads remain separate.

`DownloadService` owns queue reconciliation and the verified-offline invariant:
a task is offline-playable only after its local URI exists and has been
verified. The persisted mobile queue stores task state for UI recovery, while
Electron persists managed download-job metadata and restores interrupted jobs
as paused. Recovery metadata is versioned and URL-free: it carries only opaque
task/file identities, the download action, coarse byte counts, status, failure
reason, and timestamps. Hydrated interrupted tasks always replan through the
playback session before they can resume. Electron partial files are appended
only when their recorded size, expected size, and persisted ETag or
Last-Modified validator agree; a mismatch discards the partial and restarts
from byte zero. Electron starts at most two download requests at once and
keeps additional jobs queued as `Pending`. Before a queued job starts, the
desktop shell reserves the known remaining bytes plus a 64 MiB safety margin
(or the margin alone when the response size is not known yet), accounting for
reservations held by active jobs. If reliable `statfs` data is unavailable the
preflight fails open and the write path remains the final ENOSPC/EACCES guard.
Electron `streamer://` playback, file verification, and deletion are limited
to its app-managed offline-media directory.

Primary Cast now creates and resolves a `PlaybackSession` through
`PlaybackOrchestrator`. The cast dialog prepares a cast-ready source before
device selection when possible, records readiness and fallback through
`PlaybackSessionPlaybackService`, and keeps bridge-backed sessions active while
the remote display is playing. Manual advanced-source casts remain separate,
but the client still preflights cast URLs and rejects localhost-only playback
URLs before sending the bridge request because remote displays cannot reach the
app device loopback interface.

Before Play, Download, or Cast performs those effects, readiness is evaluated
through the shared `evaluateActionPreflight` contract. The contract consumes a
snapshot of platform, source kind, bridge URL scope, reachability, auth, and
gateway/torrent/remux/cast capabilities and returns a typed reason plus safe
user copy. It does not detect or start the bridge, resolve a source, or create a
gateway job. Direct and HLS playback intentionally remain available when only
the torrent runtime is broken.

Bridge-dependent actions first join `bridgeReadinessRuntime.ensureBridgeReadiness`.
The shared owner waits for hydrated authenticated state and, on Electron, the
effective short-lived renderer credential as well as real bridge health. IPC
metadata does not override an unhealthy runtime. Concurrent checks share work;
periodic refresh retains the last confirmed health and exposes `refreshing`
separately. Background polling pauses when the app is inactive. Auth, endpoint,
or credential changes invalidate the snapshot and abort obsolete probes. Cancelling
one action only detaches its readiness waiter, not other consumers' shared work.

Torrent transport readiness is a separate, runtime-only diagnostic owned by
`bridgeReadinessRuntime`. When the bridge advertises the optional
`diagnostics.torrentNetworkProbe` capability, the owner can call the
authenticated `POST /api/bridge/v1/network-probe` endpoint for the selected
execution target. The probe uses server-owned synthetic torrent configuration
and checks discovery, peer/wire traffic, metadata, and a bounded first-byte
read. It never sends a magnet, hash, tracker URL, peer address, or media URL to
the renderer. Concurrent checks share one in-flight probe and short-lived
results are scoped to that bridge runtime.

The probe status is `unknown`, `checking`, `passed`, `degraded`, or `blocked`.
Missing capability or missing server probe configuration is `unknown` and does
not block playback. One failed probe is `degraded`; two matching failures in
the same bridge runtime may become `blocked`. A blocked torrent route is a
scoped playback hint: direct, HLS, debrid, and other eligible routes remain
available, while a torrent-only flow shows an explicit recovery action. Network
type and browser online state are display-only hints, never proof of torrent
reachability. No firewall, NAT, VPN, or private-network workaround is inferred
or added by this diagnostic.

`apps/mobile/services/actionRecovery.ts` maps those typed preflight/runtime
failures into one user-facing next action. Download tasks persist only a small
failure reason and can offer resume, fresh replan, file verification, storage
management, bridge repair, or removal. Offline readiness still requires a
verified managed local file.

Cast transport errors are similarly typed as discovery, device, source, or
bridge failures. Only unauthenticated legacy device and capability snapshots
are runtime-only and cached for a short bounded interval; authenticated Bridge
v1 discovery always crosses the authorization boundary. An explicit recovery
action invalidates the snapshot and force-refreshes negotiation/discovery so a
restarted bridge can issue fresh opaque device identities. If an opaque id
rotates and a name/type match is missing or ambiguous, the dialog requires an
explicit device selection rather than silently choosing a display. The cast
dialog exposes refresh, session-driven source fallback, or bridge repair and
shows when another planned candidate is being attempted. It never retries a
loopback-only source for a remote display, and cast controls remain explicit
user actions rather than automatic retries.
These states are deterministic UX behavior, not evidence of native/background
cast support on untested devices.

## Fast Source Discovery And Immediate Launch

The server owns a memory-only, 30-second stream-discovery cache scoped to the
user, content type, and content ID. `/api/stream` and `/api/playback/plan`
share its in-flight provider fan-out, so a stream-card lookup, Detail prefetch,
and Play do not each ask every add-on again. Add-on installation, removal, and
manifest revalidation invalidate the relevant user scope. A client-side plan
memo is also runtime-only and is cleared when the account, bridge setup, or
add-on set changes.

All compatible providers start in parallel. The first usable response starts a
250 ms batch window; 1.75 seconds is the fast boundary for returning a usable
partial result. The remaining providers continue only long enough to fill the
same short-lived server cache. A late usable result is released immediately
once it arrives, rather than being held until every provider has settled.
`sourceDiscovery.status` tells the client whether the plan is partial or
complete, and `usableCandidateCount` tells it how many planner-eligible
candidates are presently available. The status fields carry no raw source,
provider, manifest, URL, magnet, or hash data.

Detail begins a non-blocking plan prefetch after 600 ms of idle time and on
desktop Play hover/focus. Bridge detection starts once in parallel with that
plan and is shared by concurrent callers. When Play is pressed, Detail creates
a runtime-only, abortable launch intent and immediately opens the player. The
player displays a planning state, takes ownership of the normal session
resolver as soon as a plan arrives, and must not show synthetic loading
percentages.

Escape, Close, and Cancel abort the foreground plan or partial-plan recovery,
clean up a provisional session/engine, and ignore late results. If all
candidates from a partial plan fail, the player makes one bounded automatic
replan while late providers can finish. It changes sessions only if that work
produces a new candidate; it does not restart an identical partial plan in a
loop. Torrent attempts remain serial — the singleton torrent engine must not
be used to race multiple torrent preparations.

Ranking is intentionally start-first. The planner rejects qualities outside the
user's explicit allowlist before it ranks candidates. For the remaining
compatible candidates it favours direct/HLS transport, compatible codecs and
containers, and realistic torrent seeder health before resolution. A healthy
1080p source can therefore outrank a weak 2160p torrent. Exact ranking reasons
remain an advanced diagnostic concern, not primary playback copy.

The intended migration sequence is:

1. Add the shared `PlaybackSession` contract.
2. Extend the planner with ordered, opaque candidates and decision rationale.
3. Add a client session store and typed event reducer.
4. Route Play Best through session-driven fallback and timeout behavior.
   **Complete.**
5. Route primary downloads through the same session model. **Complete.**
6. Add verified download queue state and Electron restart recovery.
   **Complete.**
7. Route cast through the same session model. **Complete.**

Current status: steps 1 through 7 are complete. Gateway readiness has explicit
`no_peers` and `stalled` states, and the torrent engine treats those as terminal
for the current candidate so Play Best can fall back instead of polling forever.
Peer discovery has a 12-second limit for an otherwise unconnected source. Once
the first peer connects, it gets up to 20 seconds to provide metadata, with a
32-second hard cap for the full discovery-and-metadata phase. The selected
torrent file—not an add-on label—then decides whether the gateway can bridge it
directly or needs an MP4 remux.

The local torrent owner retains the object returned by `WebTorrent.createServer()`;
it never assumes that WebTorrent populates `client.server`. Initialization and
destruction are single-flight, and runtime readiness includes an actually listening
media server. Probes and remuxing obtain their process-local source from that owned
server. A ready job reuses its selected torrent without another metadata lifecycle.
Add/remove operations for the same torrent are serialized, and consumer leases
prevent one job's cancellation from destroying another job's torrent. Cancellation
closes active responses and pipelines before releasing the job's lease; only the
last consumer may remove the matching torrent instance.

Source failures are typed at the torrent boundary: no peers is `NO_PEERS`, peers
without metadata is `SOURCE_STALLED`, selection/remux failures are `INTERNAL`,
and only an unavailable engine is `RUNTIME_UNAVAILABLE`. Raw exceptions are not
used as user copy or diagnostic payloads. Peer samples are emitted once per active
torrent, at most every five seconds and only on change, including decreases. An
opaque process-local `runtimeId` correlates these samples with gateway job and
attempt events without revealing the torrent identity.

If a legacy or generic `range-http` request discovers at runtime that its
selected file requires remuxing, the gateway promotes that same job to
`progressive-fmp4` before reporting it ready. The metadata event is sufficient
for file selection; the first-byte probe, not the later WebTorrent `ready`
event, is the playback readiness gate. Explicit seekable-cache jobs remain
seekable-cache jobs for downloads, cast, and later seek handoff.

For the primary Play action, the playback control plane passes a runtime-only
`progressive-fmp4` delivery choice for a remuxed torrent. Gateway readiness then
only requires a verified first torrent byte (up to 20 seconds); when the player
opens the signed URL, FFmpeg emits a chunked fragmented MP4 with an empty movie
header and subsequent media fragments. That live response intentionally has no
arbitrary byte-range or seek support. Its initial `media` metadata reports
`seekable: false`, `cacheStatus: "streaming"`, and
`seekableCache.status: "not_started"`.

Torrent runtime preparation preserves validated tracker hints from the source
magnet while discarding provider display metadata. The stream-server appends
its own safe public tracker set and rejects tracker URLs that target private,
loopback, link-local, or metadata-service addresses. Node-side WebTorrent uses
UTP by default for peer reachability; set `STREAMER_WEBTORRENT_UTP=false` only
as a scoped rollback when a target runtime cannot initialize UTP. A failed UTP
initialization falls back to TCP-only for that process and remains visible as a
safe runtime diagnostic.

Only after the first real signed `GET` consumer has attached does the gateway
start one process-local background `+faststart` cache materialization for that
same selected torrent file. It joins the existing remux-cache single-flight;
it does not start another gateway job, torrent discovery, session, or planner
attempt. The gateway first reports `evaluating` while it checks source size,
free temporary storage, and whether torrent bytes are still arriving. An
eligible job then reports `preparing`. Its no-progress timeout resets whenever
source bytes arrive, while a hard total timeout and the gateway/cache TTL keep
the work bounded. Only one cache job may own a torrent file. Readiness
copy must honestly say that seek controls are being prepared rather than show a
percentage or imply that the live response is already seekable.

When that cache reaches `ready`, the gateway advertises `seekable: true` on a
fresh status response. The player can then open the same signed `/stream` route
again, now backed by the completed cache and its normal range semantics, and
restore the current position and prior play/pause choice after the replacement
source is actually ready. This is a runtime-only handoff for the current
session/candidate/attempt; it never persists a media URL or creates a second
source attempt. If cache preparation becomes `unavailable` or fails, the
already-working live fMP4 response remains valid, playback continues, and seek
controls remain unavailable. Closing or cancelling the gateway job stops both
the live pipeline and any still-running background preparation.

Compatible MP4/WebM torrent files do not need this handoff. Their signed stream
route exposes the authoritative length immediately and supports `HEAD`,
`Accept-Ranges`, and correct `206`/`Content-Range` responses. A player closing
either a full or ranged direct response is normal cancellation: the bridge
stops that response's source stream without failing the candidate or exiting
the stream-server process. Genuine source errors still terminate the response
and are logged only after sensitive source data is redacted.

The timeline may lazily request a preview from
`GET /api/gateway/jobs/:id/thumbnails/:bucket`, where one bucket represents ten
seconds. This protected route works only while that exact active gateway job
owns a retained seekable remux cache. It never accepts a source path or URL from
the client and never serializes its process-local cache identity. Generation is
single-flight per bucket and bounded by FFmpeg timeout, output bytes,
concurrency, LRU entries, total memory and TTL. The response is `no-store`; the
client keeps only a small runtime preview cache, aborts obsolete requests and
falls back to the timestamp when a preview is unavailable. Thumbnail work
never starts playback preparation and cannot turn a healthy stream into a
candidate failure.

If the optional client-side source replacement times out or rejects before the
video player reports an error, the player keeps the existing candidate and
marks seeking unavailable. If the video player itself reports a real source
error during replacement, it uses the normal serial fallback: at that point a
platform player may already have released the old live renderer. A paused
viewer remains paused across a successful handoff.

Downloads, Cast, and the compatibility/manual seekable route retain
`seekable-cache`: FFmpeg materializes a `+faststart` MP4 before it is declared
ready, with a bounded 60-second remux window and normal `HEAD`/byte-range
semantics. This costs more startup time but is required for stable seeking and
consumers that need a complete file. Fragmented MP4 is a container transmux, not
a video transcode: an unsupported copied codec such as HEVC or AV1 still relies
on the existing candidate fallback rather than being made playable by remuxing.

The bridge may discover during file selection that a route planned as
`range-http` needs either `progressive-fmp4` for primary Play or the already-
supported `seekable-cache` delivery for a complete handoff. The source adapter
accepts only these exact forward transitions, keeps the job and attempt binding
checks intact, and returns an effective route whose seek capability matches the
ready job. Any other delivery change remains a bridge contract error.

A `no_peers` result belongs to that candidate rather than the bridge as a whole,
so the next eligible torrent source is still attempted. Gateway preparation
does not report an elapsed-time percentage; the player presents phase and peer
state until actual media metrics are available. The legacy `/stream` compatibility
endpoint follows the same peer/metadata limits, keeps its seekable-cache default,
and aborts its readiness wait when the caller disconnects. If the session-wide
envelope expires, the terminal result is a retryable timeout rather than a
misleading `NO_PLAYABLE_SOURCE` for candidates it never had time to try. The
client uses the gateway's relative elapsed duration when it adopts an upgraded
readiness budget, so a desktop bridge and a mobile/web renderer do not need
synchronized wall clocks. Unknown-container torrent labels reserve the bounded
remux allowance until metadata makes the container decision authoritative.
When that inspection proves a requested `range-http` file requires an MKV
remux, primary Play uses negotiated `hls` when the target advertises
`hls-segments`; otherwise it uses `progressive-fmp4`. Downloads, cast, and
explicit seekable handoffs continue to use `seekable-cache`. The original HLS
mode publishes an event playlist as fragments arrive and supports seeking
within its rolling published window.

Random HLS seeking is a separate opt-in capability (`hls-random-seek`) and an
explicit `seekMode: "random"` on job creation. A provider's runtime is sent as
`expectedDurationSeconds` only as a provisional UI hint. The bridge probes the
selected file's duration and verifies a far seek before it marks that job's
random seek mode ready. Capability negotiation means the bridge can attempt
random seeking; the job's status means that this particular source passed its
probe. A failed probe keeps the existing windowed HLS path available.

The process-wide FFprobe pool runs at most two probes at once and keeps at most
16 requests waiting. Duration, random-seek, and track-probe deadlines start when
the request enters this pool, so time spent waiting uses the same budget as
FFprobe execution. Cancelling a queued probe removes it immediately. An active
cancel or timeout rejects the request immediately and sends SIGTERM to its
FFprobe child; if the process has not exited after 500 ms, the bridge escalates
to SIGKILL. The process slot remains occupied until the child's `close` event,
so a signalled but still-live FFprobe cannot make the pool exceed its process
limit. A full queue rejects new probe work instead of retaining unbounded
gateway-job requests. If random HLS preparation cannot obtain a probe slot, the
gateway keeps its existing windowed HLS fallback available.

After the selected-file duration is known, the bridge publishes one full-title
static VOD playlist. That playlist and its segment identities do not change
for the life of the job. It uses a two-second logical segment grid; each
eight-second chunk is generated only when requested. FFmpeg seeks the
range-readable input to the chunk, then encodes aligned video keyframes and AAC
audio into fMP4. This lets distant chunks be generated without downloading or
remuxing every earlier minute. The provider hint never sets duration, segment
count, segment boundaries, or resume limits. A hint that differs from the
selected file therefore cannot shift already-published segment identities.

Player time and seekable/buffered ranges use seconds from the title start.
Player adapters convert to/from any media timestamp origin. Seekable ranges may
include time whose segments have not been generated yet; buffered ranges report
only ranges the active player has actually buffered and can contain gaps. A
single buffered-edge value must not be treated as proof that all earlier time
is buffered. Dragging changes only the preview. Releasing, resuming, seeking by
ten seconds, percentage seeks, remote-control seeks, and source/audio changes
all use the same confirmed-seek operation. The operation waits for the active
player to reach and buffer the requested time, and only its actual reached
position is accepted as watch progress. A native seek-discontinuity event on
its own is not confirmation that playback is available at that position.

Shared chunk renders are single-flight. Cancelling one HTTP request releases
only that request's interest; the render stops when no request still needs it,
or when the gateway job is cancelled. Render concurrency, queued requests,
temporary chunk output, cached output, and render time are bounded across jobs.
The negotiated capability and job status fields are returned only to clients
that request `hls-random-seek`, so older strict-schema clients keep the existing
bridge response shape.

Automatic Play is limited to five unique source attempts across initial resolution,
post-ready fallback, and the one partial-discovery replan. That replan inherits the
consumed budget and excludes previously discovered source identities even when a
provider assigns a new candidate id. These identities remain process-local. More
Sources remains an explicit advanced action; provider HTTP 403 errors are not
immediately retried and do not discard another provider's successful results.

For bridge playback, the gateway inspects embedded audio tracks after selecting
the actual media file. An explicitly selected track wins; otherwise an English
main track wins when English is preferred. Language metadata is authoritative,
with only an unambiguous English track title as a safe fallback; `unknown` is
not English. If English is required but unavailable, that candidate fails with
a fallbackable track error instead of silently starting Spanish. The runtime
track catalog exposes the same effective selection. On platforms where the
media adapter cannot switch tracks in place, selecting another catalog entry
opens a new signed variant for the same candidate; the original
playback-session identity remains unchanged. A live non-default audio variant
is not silently replaced by the default-audio seekable cache during the later
handoff.

New playback sessions snapshot the user's audio language at runtime: an absent
preference defaults to `en`, while explicit `null` means **No preference**, not
audio off. With no preference, an eligible main/default track may be selected.
The bridge feature header negotiates `audio-preferences`; supporting bridges
advertise `jobs.audioPreferences: true` and accept optional
`selection.audioLanguage`. Old clients omit the field and retain legacy English
selection. A new client can still use an old bridge for English, but must request
a bridge update for another language or explicit no-preference: silently reverting
either to English would violate the preference. No persisted session field is added.

Series episode context accepts season zero as **Specials**, with episode numbers
starting at one. Without an explicit selection the first regular season wins;
Specials is the default only when no regular season exists. Explicit episode
context survives prefetch, preparation, playback, and More Sources recovery.

The opt-in `real-playback-runtime.test.ts` fixture exercises the installed native
WebTorrent media server, FFprobe, FFmpeg, signed HLS, Chromium first-frame/seek,
audio selection, direct MP4 ranges, and cleanup using only synthetic media.
Run it through the runtime guard with `STREAMER_TEST_REAL_TORRENT=1`; see
`docs/qa-runs/2026-09-11/runtime-fixture.md` for reproduction and evidence limits.
Remaining work is reliability and productization: real-device
download/cast/gateway tests, release evidence, and a more polished player
readiness UI.

After video has genuinely started, the player also guards against a silent
post-start stall. If neither the playhead nor the buffered edge advances for 15
seconds, it reports the stall to the session. The session verifies that the
current prepared lease actually played and owns the next serial candidate.
Recovery has one monotonic 120-second deadline from the first accepted signal,
including preparation, first frame and any partial-discovery replan. Each
first-frame wait is capped at 60 seconds within the shared deadline. The initial
startup also has a 120-second budget including preparation. At most five unique
automatic candidates are attempted, with one advance in flight. A recovery
round ends only on confirmed forward playback or a terminal outcome. Stale
leases and late preparation results cannot replace the current source. That watchdog is
disabled while playback is paused, hidden, intentionally seeking, previewing
controls, casting, or already changing source, so it does not convert an
intentional user action into a source failure. It is not a replacement for the
gateway's peer/metadata limits: it protects the separate case where a source
started but then stops advancing.

Web HLS uses the same lease-bound stall and recovery timers as Expo playback.
The HLS adapter reports the first playing frame, title-relative position and
buffered edge from the video element, including live playlists with unknown
duration. Browser buffering can pause the element while play intent remains
active. An explicit pause clears that intent. Source changes, cancellation and
unmount remove the player subscriptions and timers.

Current terminal playback errors include specific source causes such as
`NO_PEERS`, `BRIDGE_UNAVAILABLE`, `BRIDGE_UNSUPPORTED`, `UNSUPPORTED_CODEC`,
`PLAYBACK_TIMEOUT`, and a chain-level `NO_PLAYABLE_SOURCE` when multiple
planned candidates were attempted and none worked. Single-candidate failures
should preserve the specific cause; mixed multi-candidate failures should end
with `NO_PLAYABLE_SOURCE` so the player can stop buffering and show a clear
"no source worked" state.

XState is optional. Introduce it only if a typed reducer/service cannot keep
the shared lifecycle understandable and testable.

## Track And Subtitle Runtime Contracts

Gateway track discovery is bound to the exact selected file of an active
gateway job. The protected `GET /api/gateway/jobs/:id/tracks` response contains
normalized, URL-free audio and subtitle descriptors. Concurrent probes are
coalesced behind the process-wide two-active/16-waiting FFprobe pool and bounded
output, request-inclusive timeout and cache limits.

The gateway exposes catalog-approved subtitle documents through
`GET /api/gateway/jobs/:id/subtitles/:identity`. The identity is meaningful
only inside the active job. External SRT/VTT and common encodings are normalized
to UTF-8 WebVTT; embedded text and ASS/SSA extraction uses a bounded FFmpeg
path. Bitmap subtitles are reported unsupported. The legacy raw subtitle route
is an authenticated `410` tombstone and must not regain magnet or file query
parameters.

Installed Stremio add-ons that declare a compatible `subtitles` resource are
queried through the existing add-on trust model. The server fans out with
bounded provider/result/time limits and returns normalized candidates with
opaque document identities. It keeps provider URLs only in a user-scoped,
bounded runtime cache and repeats SSRF, redirect, byte and timeout checks when
the document is fetched.

The client merges native, torrent and add-on descriptors into one catalog.
Native embedded subtitles remain player-owned. External documents are parsed
into bounded sanitized cues and rendered from the accepted playback clock
without replacing video. Durable preferences contain language, auto/always/off,
accessibility, style and sync offset—not a provider document identity or URL.

See [docs/PLAYER_ARCHITECTURE.md](./docs/PLAYER_ARCHITECTURE.md) for the complete
audio/subtitle data flows and current evidence limits.

## Agent Guardrails

- Do not persist raw `Stream` objects, media URLs, magnets, info hashes,
  external URLs, bridge URLs, or subtitle URLs inside `PlaybackSession` events
  or snapshots.
- Do not persist discovery or planner caches, or add raw source fields to their
  timing logs. Only the aggregate safe `sourceDiscovery` status/count may cross
  the runtime-plan boundary.
- Do not bypass `PlaybackOrchestrator` and
  `PlaybackSessionPlaybackService` for primary Play, Download, or Cast flows.
- Do not make manual source picking the default UX again. `More Sources` is an
  advanced fallback.
- Do not mark downloads offline-playable unless a local file URI exists and has
  been verified.
- Do not add XState just because the workflow is stateful. Add it only when the
  reducer/service model has become harder to reason about than a formal state
  machine.
- Rehydrated sessions without runtime candidate mappings must re-plan; they
  must not attempt to reconstruct source data from persisted state.
- Do not parallelize torrent warm-up without a separate coordinator with clear
  job ownership and cancellation semantics.
- Treat the progressive-to-seekable transition as an enhancement to an active
  live source. A failed optional cache must not fail that source, create another
  attempt, or expose a raw runtime URL in a session, event, store, or log.
- Fast first-frame playback and random seek are separate readiness moments for
  MKV/HEVC remuxes. On-demand fMP4/HLS segment generation with torrent-piece
  prioritization is the follow-up required for seeking into data that has not
  yet been materialized; it is not emulated by the full-file cache.

## Watch progress trust model

Watch position is accepted only from real player `timeUpdate` events or an
explicit resume/seek intent. Temporary resets and jumps during source
replacement are ignored. The last accepted position is flushed on pause,
backgrounding, close/unmount, plus every 15 seconds for crash recovery.

Every progress record carries `durationSource`: `metadata`, `media`, `unknown`,
or migrated `legacy`. A progressive fMP4 player's temporary, growing duration
is never stored as a title duration. Catalog runtime is used as `metadata`
where available; otherwise the position is stored with `duration: 0` and
`unknown`. For random HLS, the selected file's probed duration is `media` and
replaces the provider hint for the active title timeline. Server precedence
prevents lower-trust updates from replacing a known duration and clamps
positions only when a trusted duration exists.
