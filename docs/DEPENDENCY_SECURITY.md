# Dependency Security Baseline

Streamer pins its development toolchain to **Node.js 26.7.0** and
**npm 12.0.2**. Use the repository `.nvmrc` before installing dependencies:

```bash
nvm install
nvm use
npm install --global npm@12.0.2
npm run ci:install
```

The root `dev:stream-server` launcher also checks CPU architecture before
starting the P2P daemon. This matters on Apple Silicon when `/usr/local/bin/node`
runs under Rosetta while native dependencies were installed as arm64. Use
`npm run dev:repair-native` to rebuild `esbuild` and `node-datachannel` with the
host's supported Node 26 runtime; do not copy `node_modules` between CPU
architectures.

Server development, typecheck, build, and test commands generate Prisma Client
before execution. This keeps a clean checkout reproducible without relying on a
previous `node_modules/.prisma` directory.

Node 26 is deliberately pinned for this upgrade. Installing native
dependencies with a different Node/Electron architecture can leave the desktop
bridge unable to load `node-datachannel`.

## CI Policy

Pull requests block on:

```bash
npm run ci:install
npm run security:install-scripts
npm run security:audit
```

CI also:

- installs with lifecycle scripts disabled, then runs only the version-pinned
  `patch-package` postinstall step and the explicitly approved
  `node-datachannel` native rebuild after the install-script policy passes;
- validates every GitHub Actions workflow with `actionlint@v1.7.12`;
- requires external GitHub Actions to use reviewed full commit SHAs;
- reviews the dependency delta on pull requests and blocks newly introduced
  high or critical advisories;
- runs dependency compatibility contract tests alongside the production audit;
- checks npm and GitHub Actions dependency drift through grouped weekly
  Dependabot updates;
- queues only safe Dependabot patch/minor PRs for protected auto-merge. Expo,
  React Native, Electron, Prisma, TypeScript, Sentry, Hono, NativeWind,
  Tailwind, Jest/Vitest, native, and major updates stay manual and require
  review by their code owner;
- applies Prisma migrations in CI instead of mutating the schema with
  `db push`;
- enforces finite timeouts on every CI and release job;
- runs GitHub CodeQL default setup for Actions and JavaScript/TypeScript.

The weekly Maintenance Radar runs the read-only collector and stores a bounded
Markdown/JSON report as a workflow artifact. It does not open issues, change
repository settings, or approve dependency updates. Use the report to create a
focused maintenance task with an owner and removal condition.

Dependabot security updates are grouped only for compatible patch/minor paths.
Framework, native, and major upgrades remain separately reviewable so a
security PR cannot silently become an Electron, Expo, React Native, Prisma, or
Vite migration.

Repository secret scanning and push protection must remain enabled in GitHub.
Push protection is the preventive secret gate; do not replace it with an ad hoc
regular-expression scan. If these server-side controls are unavailable or
disabled, restore an equivalent reviewed scanner before removing this policy.

`CODEOWNERS` assigns the dependency manifests, release workflows, migration
directory, and security tooling to the repository owner. That assignment does
not itself enforce an approving review. Approval counts and code-owner review
requirements are controlled by the active GitHub master ruleset; check those
settings before claiming that a review is enforced. Automatic Dependabot
merges still wait for the required Release Gate, Review Dependency Changes,
and CodeQL checks. The workflow does not bypass the ruleset.

Dependabot ignore ranges must leave the validated toolchain's patch releases
available for review. SDK58 uses React Native/tooling 0.88.x, Worklets 0.13.x,
Reanimated 4.7.x and Jest 30.x. Review these boundaries alongside the dependency
compatibility contracts after a coordinated migration. Manual version-update
groups also include the related Jest/Expo presets, scoped React packages,
Electron tooling and Hono adapters so those packages cannot make an ordinary
maintenance group ineligible for auto-merge. Workflow tests exercise the real
auto-merge policy, including missing metadata and mixed protected updates.

`security:audit` rejects **high and critical production dependency findings**.
It runs npm's production audit and permits only exact, unexpired advisory
exceptions recorded in `scripts/security-audit.mjs` and the table below.
Development-only findings are reviewed separately because an automatic major
upgrade can be more dangerous than the finding it attempts to remove. Do not
describe the full dependency tree as vulnerability-free while reviewed
exceptions remain.

## Vite and semver security updates

The Vite override requires 7.3.8 or newer in the 7.x line to address
GHSA-p4f5-76q4-ffq7. GHSA-rfgr-cjwv-66j6 is addressed with semver
5.7.3, 6.3.2, and 7.8.6 in the existing major lines. The Electron
build tools declare a narrower 7.7.x range, so their overrides select
7.8.6 explicitly. The nested Electron downloader retains semver 6.

The dependency compatibility tests check resolved versions and the range APIs
used by these consumers. Remove the scoped overrides when the upstream
consumers declare patched compatible ranges and the tests pass without them.

## Install Scripts

Dependency lifecycle scripts are an explicit trust boundary. The root
`allowScripts` map records every package in `package-lock.json` that has an
install script:

- approved entries are pinned as `package@exact-version: true`;
- denied optional scripts use `package: false`;
- an unreviewed script or an unpinned approval fails CI.

When a dependency version changes, review what its install script executes,
update the policy intentionally, and rerun the install-script check. Never add
a broad name-only approval to make CI pass.

The script-disabled install intentionally leaves native artifacts absent until
the final targeted rebuild. This keeps arbitrary dependency lifecycle code out
of CI while still producing the checked-in desktop bridge binary. If the
`node-datachannel` version changes, update the exact allow-list entry and the
rebuild contract in the same reviewed dependency change.

The published `node-datachannel` package keeps `cmake-js` in its development
dependencies, although its rebuild fallback invokes that executable when no
prebuilt binary is available. The root development manifest pins `cmake-js`
9.0.0 so the existing targeted rebuild can resolve the fallback on every CI
platform. This uses only the `cmake-js rebuild` CLI from the native dependency;
the repository's pinned Node 26 runtime satisfies the tool's engine range.
`cmake-js` has no install lifecycle script in the pinned release and does not
need a new `allowScripts` approval. Remove the direct pin if `node-datachannel`
ships the required build tool or no longer needs the CMake fallback for
supported CI targets.

Vitest and `@vitest/*` version updates are grouped, including majors, because
coverage providers require the exact Vitest peer version. These updates remain
manual. The root Compose manifest uses the `docker-compose` updater; the server
Dockerfile keeps the `docker` updater.

The obsolete `GHSA-MH99-V99M-4GVG` brace-expansion exception was removed on
2026-09-07 after `test-exclude` resolved the compatible 1.1.18 release. The
October 2026 lockfile remediation below advances all compatible brace-expansion
lines beyond their current patched versions.

The root override keeps `js-yaml@4.3.2` for Hono consumers. Nodemailer is
pinned to `10.3.1` in the root workspace and root override, while the server
workspace declares `^10.0.10`. Nodemailer 10 requires Node.js 20 or newer and
ships its own TypeScript declarations; the server imports its named
`Transporter` type from that package, so `@types/nodemailer` is removed. The
repository runtime is Node.js 26.7.0. Revisit the override when every consumer
declares a compatible range and keep the production audit as the gate.

## September 2026 Maintenance Remediation

Nodemailer 10 changes are recorded in the [official changelog](https://github.com/nodemailer/nodemailer/blob/master/CHANGELOG.md) and [README](https://github.com/nodemailer/nodemailer).

The 2026-09-08 full and production dependency audits reported no advisories at
that time. Current production findings and any temporary exceptions are tracked
below.

Vitest and its V8 coverage provider now use the same exact 5.0.5 version in
all three test workspaces. Vite stays on the supported 7.x override and Node
stays on 26.7.0. The dependency compatibility test rejects divergent workspace
or coverage peer versions. Review future upgrades as one toolchain change.

The framework update keeps Expo SDK 57 and React Native 0.86.3, updates
Electron to 44.4.2 and Sentry React Native to 8.27.0, and refreshes compatible
Expo, Hono, Sentry and TypeScript ESLint patches. Sentry CLI advances from
3.7.0 to 3.8.0, and the exact install-script approval follows that version.
Its `postinstall` command and installer file are unchanged; platform payloads
remain integrity-pinned in the lockfile. The separate 2.58.6 approval remains
for Sentry's bundler plugins. Sentry Electron 7.19.0's integration logging
defaults are kept; this app did not enable those logs. Review this exact
approval at the next Sentry CLI upgrade.

Two parser updates require temporary consumer patches rather than a blind
major override:

- The previous `query-string` compatibility patch and nested override were
  removed during the SDK58 upgrade because the resolved Expo Router dependency
  graph no longer installs that package. If a future SDK reintroduces it, add a
  consumer-level parsing regression before restoring a patch or override.
- `stream-json@3.7.0` replaces the vulnerable 1.x dependency used only by
  Detox and Bunyamin. Their pinned patches select the new JSONL/array entry
  points and explicit Node stream adapters. Bunyamin's CommonJS, ESM and
  TypeScript entry points stay aligned. Node 26 supports the synchronous ESM
  import used by Detox. Owner: test infrastructure maintainers. Remove these
  parser patches and the override when Detox/Bunyamin adopt stream-json 3.7+
  upstream. The compatibility tests cover chunked records, malformed JSONL,
  stream completion and trace merging in both module formats.

The Expo Updates Android dev-client patch was first applied to `58.0.22`; the
December 2026 SDK 58 refresh retargets it to `58.0.23` after checking the
published package source. The Expo Video Android/iOS patch is retargeted to
`58.0.14` after applying it against the SDK58 package source. Remove either
patch once an upstream update preserves the tested startup and playback
behavior without it. Owner: mobile platform maintainers. Review these patches
before the next release candidate.

The React Native Google Cast config plugin defaults to the floating Gradle
version `+`. The Android Cast SDK is pinned to `22.3.1`, the latest published
release with this dependency update, so Gradle does not select the newer
`23.0.0` artifact whose Kotlin metadata exceeds the React Native toolchain
compiler. Owner: mobile platform maintainers. Remove the pin when a newer Cast
release builds with the repository's pinned Android/Kotlin toolchain. The
compatibility test renders both Android Gradle mods in memory and checks the
resolved version.

## October 2026 CI Remediation

The lockfile resolves `brace-expansion` to 1.1.21, 2.1.7, and 5.0.12, which
include the published fixes for [GHSA-6J4F-FJ2G-MC7P](https://github.com/advisories/GHSA-6J4F-FJ2G-MC7P)
and [GHSA-QHR7-859C-M2P7](https://github.com/advisories/GHSA-QHR7-859C-M2P7).
The former scoped `brace-expansion` override was removed when the vulnerable
Minimatch 9 and 10 consumers moved to `minimatch@11.0.9`, whose own dependency
range requires the patched 5.x line. Older Minimatch 3.x and 5.x copies stay on
their compatible patched brace-expansion lines. The dependency compatibility
test checks that no locked Minimatch version remains in the affected range.

The remaining local production remediation is `braces@3.0.3` at
`node_modules/braces`. The audit verifies the version-bound patch and its
applied source before accepting the exact reviewed advisory, with review due
2026-11-19. Owner: mobile platform maintainers. Re-check upstream status by
that date, upgrade to a compatible fixed release when available, and remove
the patch registration. After the review deadline the production audit blocks
until the remediation receives a fresh review. The former node-forge patch
was removed in the November follow-up below after a compatible upstream
release became available.

Sources: [Vitest 5 migration](https://vitest.dev/guide/migration),
[Sentry CLI 3.8 update](https://github.com/getsentry/sentry-cli/compare/3.7.0...3.8.0),
[URI decoder release](https://github.com/SamVerschueren/decode-uri-component/releases/tag/v0.5.0),
[stream-json source](https://github.com/uhop/stream-json).

## Compatibility Overrides

All consumers resolve the maintained `glob@14.0.8` release. `@electron/asar`,
`test-exclude@6`, and Detox previously used callback-era glob 7/8 APIs, so
version-pinned patches adapt those call sites to glob 14's promise and sync
exports. The Detox patch also adapts its JSONL parser for the maintained
`stream-json` API. Compatibility coverage exercises Detox artifact lookup,
`test-exclude` sync/async matching, and archive creation through
`@electron/asar`; a regression test checks absolute ignore patterns with a
brace-containing root.

`castv2-client@1.2.0` is the current published release but depends on the old
`castv2` package, which declares `protobufjs@^6.8.8`. The repository forces
`protobufjs@7.6.6` to address the current parser advisories. A stream-server
smoke test verifies that the cast client still imports and constructs under
this override, and `patch-package` records the tested Protobuf 7 compatibility
range so the installed dependency tree remains valid. Replace the legacy cast
dependency when a maintained compatible client is selected; do not downgrade
`protobufjs` to satisfy the stale range.

Owner: repository dependency maintainers. Remove each glob adapter and scoped
override when its consumer declares compatible glob 14 promise/sync APIs and
the compatibility tests pass without the patch. Remove the `castv2`
Protobuf-range patch when the legacy cast dependency is replaced or declares
Protobuf 7 compatibility upstream.

The scoped `ws` overrides preserve the major line expected by each consumer
while raising the 7.x consumers to patched `7.5.14` and the Expo/React Native
tooling to patched 8.x releases. Avoid a global `ws` major override, which
would make Expo/React Native tooling invalid. Owner: repository dependency
maintainers. Remove the 7.x overrides when each consumer's own range resolves
to a patched release and the lockfile no longer needs the pins.

The mobile color extraction package follows `node-vibrant`'s browser entry in
the supported web path, so the unused Node/Jimp adapter is replaced with the
equivalent `@vibrant/image-browser@4.0.4` package through the scoped
`node-vibrant` override. This removes the legacy `file-type` parser branch from
the lockfile while preserving the browser API. Remove the override when
`react-native-image-colors` or `node-vibrant` no longer installs the unused
Node adapter; the dependency compatibility test must continue to prove that
no `file-type` node is present. Owner: mobile/platform maintainers.

`node-vibrant@4.0.4` also ships a nested `browser/package.json` with export
targets that escape that package root, which Metro rejects.
`patches/node-vibrant+4.0.4.patch` removes only the nested export map and
preserves the root `./browser` export. Owner: mobile/platform maintainers.
Remove the patch when an upstream release removes the stale nested manifest or
gives it package-local export targets.

`bittorrent-tracker@11.2.3` keeps its local UDP parser patch, while its `ip`
edge is resolved to `ip-address@10.7.3` through a scoped npm override. The
tracker tests cover IPv4 conversion and fallback behavior, and the lockfile
must not contain the vulnerable `ip` package. Remove both controls when a
maintained tracker release removes the legacy edge and retains the tested
parser behavior. Owner: stream-server/platform maintainers.

Electron's download tooling resolves `http-cache-semantics@4.3.0` through a
root override while its consumers still allow the older 4.x range. Owner:
desktop platform maintainers. Remove the override when every download-tooling
consumer requires 4.3.0 or newer; review at the next dependency upgrade. The
tracker alias and ordinary ip-address paths use the same patched 10.7.3 line.

The root Hono override is constrained to the tested `4.13.x` line, and the
server/mobile direct dependencies resolve one compatible version. Keep the
override and direct specifications aligned when upgrading Hono so the Hono
adapters and shared client code are verified against one runtime contract.

`@prisma/config@7.10.1` pins `effect@3.20.0`, which the production audit
reports for GHSA-7589-6FVF-X4PW. The exact root override selects the upstream
fixed `effect@3.22.1` without changing the coordinated Prisma version. Owner:
repository dependency maintainers. Remove the override when the Prisma tooling
dependency no longer pins the affected version and a clean lockfile resolves a
patched `effect` release without the override.

The server uses `@hono/node-server@2.1.11` with `@hono/node-ws@1.3.2`, whose
peer range accepts the 2.x adapter. This removes the old root
`@hono/node-server@1.19.17` compatibility peer. The dependency compatibility
test verifies that the selected adapter satisfies both the server workspace
range and the WebSocket package's peer range. Preserve this alignment when
updating either package.

NativeWind `4.2.x` currently brings `react-native-css-interop@0.2.6`, whose
Tailwind peer contract is the Tailwind 3 line. The mobile workspace therefore
pins `tailwindcss@3.4.19`; keep the compatibility test in place and review the
NativeWind migration before accepting a Tailwind 4 major bump.

The mobile app now follows Expo SDK58's React `19.3.0`, React Native
`0.88.1`, Reanimated `4.7.1`, Worklets `0.13.0`, safe-area-context
`5.11.1`, and react-native-screens `4.30.1` compatibility versions. Sentry
React Native `8.36.0`, AsyncStorage `3.1.1`, and Flash List `2.3.3` remain
intentional `expo.install.exclude` exceptions because the workspace tracks
them above the SDK's bundled recommendations. These exclusions are not
permission to skip native validation. AsyncStorage 3 keeps its
`@react-native-async-storage/async-storage/jest` entrypoint; native-device
validation remains deferred.

The current native/tooling migration keeps the Expo SDK58 contract on React
`19.3.0` and React Native `0.88.1`. Root and mobile workspaces pin React
Native and `@react-native/jest-preset` to `0.88.1` so npm's hoisted Expo peer
dependencies cannot resolve an older RN line. React Native Testing Library
`14.0.1` uses `test-renderer@1.3.1`, and `jest-expo@58.0.15` aligns with the
SDK preset and Jest `30.5.2` with `@types/jest@30.0.0`. Expo Modules Core 58
accepts Worklets `>=0.13.0`, matching Reanimated `4.7.1`. These modules use
the New Architecture and require a fresh native rebuild; prebuild and simulator
evidence are part of this migration's merge gate.

Android instrumentation builds also load the Expo aggregate `:expo` library.
Expo SDK 58 can contribute the same native runtime libraries from
`expo-updates` and React Native, so
`apps/mobile/plugins/withAndroidLibraryNativePackaging.js` adds Gradle
`pickFirsts` to every Android library module during Expo prebuild. This keeps
`assembleAndroidTest` deterministic without excluding the native runtime;
remove the plugin after an Expo upgrade confirms that the duplicate library
inputs no longer occur.

React Native Gesture Handler follows the same native-module boundary. The
mobile app and root override must stay on the same exact major/minor line; a
Dependabot bump is incomplete until `package.json`, the root override, and
`package-lock.json` agree. The current app request and root override resolve
to `3.3.0`. The RNGH 3 migration uses the hooks API
(`usePanGesture`/`GestureDetector`) and keeps the player timeline's keyboard,
accessibility, and web pointer contracts intact. Keep
`GestureHandlerRootView` around gesture consumers in native and Jest renders,
enable the RNGH Jest setup, and run the mobile suite plus iOS/Android smoke
builds before merging a future RNGH, React Native, or Expo major upgrade.

The server direct Hono Node adapter follows the 2.x line (currently `2.1.11`);
`@hono/node-ws@1.3.2` resolves its `^2.1.6` peer to that adapter. The desktop
app uses Electron `45.4.1` and
direct `@electron/notarize` `3.1.2`; electron-builder may retain its own nested
notarize 2.x contract. Keep these package paths as explicit compatibility
boundaries rather than forcing global overrides.

## PR-readiness security follow-up — 2026-10-25

The root Zod override now requires `^4.6.7`, matching the shared and server
consumer floor instead of allowing the lockfile to retain vulnerable 4.6.5.
The focused remediation suite verifies that oversized arrays, sets and maps
are rejected before their element validators run, while bounded inputs still
parse normally. The compatible body-parser resolution advances from 2.3.0
to 2.4.0. Its Node 18 minimum remains below the repository runtime; no framework,
native package, install-script permission or audit exception changes here.

This October follow-up resolved follow-redirects 1.16.1 and the Sentry CLI's
undici 6.29.1. The node-forge patch retained in this October follow-up is
superseded by the upstream release recorded in the November follow-up below.
A passing policy audit does not imply that the whole dependency tree is free
of findings. Owner: platform maintainers. Revisit the Zod
override when all consuming ranges enforce the fixed floor; keep production
audit, shared schema tests and dependency compatibility checks as the gates.

Sources: [body-parser advisory](https://github.com/advisories/GHSA-27r3-jxmh-p828),
[Zod advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5),
[Zod 4.6.7 release](https://github.com/colinhacks/zod/releases/tag/v4.6.7),
[undici 6.29.1 release](https://github.com/nodejs/undici/releases/tag/v6.29.1).

## Framework maintenance follow-up — 2026-10-27

The framework batch defers Expo SDK package updates that would also move the
config-plugin chain to Xcode 4. React and React DOM remain on 19.3.0,
gesture-handler remains on 3.3.0, and Expo Video stays on 58.0.11 with its
existing native patch until a separate compatible migration and native
validation are available.

The Sentry CLI install-script approval advances from 3.8.0 to exactly 3.8.1;
the separate 2.58.6 approval remains. The published installer script is byte
identical to 3.8.0 and uses the version-pinned platform package when present,
otherwise it can download a binary from the configured CDN. The published
package includes checksums, but its fallback can skip checksum validation when
an entry is absent or when explicitly configured to do so. CI disables lifecycle
scripts during installation and executes only its explicitly reviewed steps.
The updated platform binaries are integrity-pinned in the lockfile, but were
not independently audited here. Owner: mobile platform maintainers. Review the
exact installer and binary provenance again at the next Sentry CLI upgrade.
Source: [Sentry CLI 3.8.0 to 3.8.1 comparison](https://github.com/getsentry/sentry-cli/compare/3.8.0...3.8.1).

## November 2026 Maintenance Follow-up

The lockfile resolves `node-forge@1.4.2`, which fits the existing Expo consumers'
`^1.4.0` ranges. Its upstream behavior retains the existing regression contract,
so `patches/node-forge+1.4.0.patch` and the corresponding audit-policy
registration are removed. The regression test remains. No replacement audit
exception or version override is introduced. Source:
[node-forge 1.4.2 release](https://github.com/digitalbazaar/forge/releases/tag/v1.4.2).

The current compatible Axios dependency also resolves `follow-redirects@1.16.2`
within its existing `^1.16.0` range. This upstream patch needs no additional
override, install-script permission or audit exception. Source:
[follow-redirects 1.16.2 release](https://github.com/follow-redirects/follow-redirects/releases/tag/v1.16.2).

The compatible dependency batch advances Nodemailer to 10.3.1, Axios to 1.21.0,
TanStack Query to 5.105.0, HLS.js to 1.7.4, i18next to 26.5.11, the Hono API
reference to 0.12.17, express-rate-limit to 8.7.2, Sentry Node to 11.10.0,
Sentry React Native to 8.33.0, and Electron to 45.1.0. Nodemailer's root
declaration and override stay aligned. Expo Blur, Localization, Network and
Web Browser take compatible SDK58 patches while keeping the existing tilde
ranges. These dependency updates do not establish physical-device or packaged
release validation.

The Sentry CLI approval advances from exactly 3.8.1 to exactly 3.8.2; the
separate 2.58.6 approval remains. The published tarballs' integrity and every
JavaScript file were compared: the installer and all other JavaScript files
are byte-identical. Only package metadata, checksums, and a non-lifecycle
post-release script differ. The existing fallback behavior remains as
described above; platform binaries have not been independently audited.
Owner: mobile platform maintainers. Review the exact installer and binary
provenance again at the next CLI update. Source:
[Sentry CLI 3.8.2 release](https://github.com/getsentry/sentry-cli/releases/tag/3.8.2).

The maintenance batch retains the tested React 19.3.0, React Native 0.88.0,
Gesture Handler 3.3.0, safe-area-context 5.10.1, screens 4.30.0 and Jest Expo
58.0.11 contracts. Expo Video stays at patched 58.0.11; Expo Image stays at
58.0.15 because 58.0.18 rebuilds iOS binaries against React Native 0.88.1.
Expo Dev Client, Sharing and Splash Screen retain their tested versions and
the current config-plugin/Xcode 3 tooling. Owner: mobile platform maintainers.
Revisit these deferred updates as a coordinated native/tooling migration with
fresh native build and runtime evidence; do not weaken compatibility tests to
accept the versions proposed by the automated batch.

The server container advances within Node 26 to the digest-pinned 26.13.0
Alpine image, and Compose keeps PostgreSQL 18 with an updated immutable image
digest. The development toolchain remains Node 26.7.0 / npm 12.0.2. Container
verification uses disposable test resources and does not upgrade an existing
development or production database.

The subsequent compatible framework maintenance advances Electron from 45.1.0
to 45.2.0 and the server's separate optional Linux/x64/glibc Rollup helper from
4.66.0 to 4.67.2. Electron retains the same embedded runtime versions, native
ABI, dependencies and installer JavaScript; no install-script approval changes
are required. The Rollup helper has no dependencies or lifecycle scripts, and
its registry integrity was checked. Root Rollup and its matching native helper
remain on 4.62.4. These checks do not independently audit the shipped binaries.
Sources: [Electron 45.2.0 release](https://releases.electronjs.org/release/v45.2.0),
[Rollup 4.67.2 release](https://github.com/rollup/rollup/releases/tag/v4.67.2).

The coordinated Expo/RN/Xcode updates described above remain deferred. Keep
mobile manifest declarations aligned with the validated lockfile and root
overrides; a successful install or browser test alone does not establish a
supported native migration. Owner: mobile platform maintainers. Removal
condition: compatible dependency contracts and fresh native build/runtime
evidence for that migration.

## PR 373 compatibility update — 2026-11-11

The mobile manifest now uses the package ranges bundled with Expo SDK 58.0.24. The intentional `expo.install.exclude` entries are AsyncStorage, Sentry React Native, and FlashList. React and React DOM remain on 19.3.0; Gesture Handler remains on 3.3.0 and Worklets on 0.13.0. Safe-area and Screens overrides align to 5.11.1 and 4.30.1. Expo Updates follows the SDK’s `~58.0.22` range, and Expo Video uses `~58.0.14`.

Expo Video 58.0.14 does not expose the native seekable and buffered range properties used by the player adapter, so `patches/expo-video+58.0.14.patch` preserves them on iOS and Android. Owner: mobile platform maintainers. Removal condition: an upstream version exposes equivalent native range properties and the player-seeking simulator test passes on that version. The compatibility test checks the bundled SDK matrix, current peer contracts, and both native range surfaces. The obsolete Xcode 3 override is removed; the compatibility test retains a project UUID generation smoke check.

Install and compatibility checks do not establish native-device playback. Record simulator and physical-device results separately, and keep physical-device playback evidence as a distinct release requirement.

## i18next v27 mobile baseline — 2026-11-16

The mobile app pins `i18next@27.1.1` and retains `react-i18next` on the 17.1.x
line. The published `react-i18next@17.1.13` peer range accepts i18next
`>=26.2.0`, so this combination resolves to one deduped i18next version without
upgrading the React binding. i18next 27 requires Node.js 22 or newer, within
the repository's Node.js 26 runtime.

i18next 27 changes `returnEmptyString`'s default from `true` to `false`. The
mobile app preserves its existing behavior by setting `returnEmptyString: true`
both in runtime initialization and `CustomTypeOptions`. Its explicit
`fallbackLng: "en"` remains in place as v27 also changes the fallback-language
default. A focused regression test covers the empty-translation behavior.

The v27.1.1 release contains a translation-performance improvement with no
output change; the default changes and migration guidance are documented in
the v27.0.0 release. Sources: [i18next v27.0.0 migration notes](https://github.com/i18next/i18next/releases/tag/v27.0.0),
[i18next v27.1.1 release](https://github.com/i18next/i18next/releases/tag/v27.1.1),
[i18next configuration options](https://www.i18next.com/overview/configuration-options#returnemptystring),
[i18next@27.1.1 package metadata](https://registry.npmjs.org/i18next/27.1.1),
and [react-i18next@17.1.13 package metadata](https://registry.npmjs.org/react-i18next/17.1.13).

## November 2026 Dependabot Remediation

The lockfile resolved vulnerable glob consumers to `glob@14.0.6` and also
resolved `minimatch@11.0.9`, `fast-uri@3.1.9` and
`stream-json@3.7.0`. The scoped Minimatch overrides move
consumers that still request 9.x or 10.x onto 11.0.9; the older 3.x and 5.x
copies remain on their compatible release lines. Compatibility coverage checks
the lockfile ranges and the named APIs used by Expo and Electron tooling. The
`@electron/universal` override matches only its `minimatch@^9.0.0` edge; a
broader override would also reach `@electron/asar` and `dir-compare`, which
still require Minimatch 3.x. The compatibility test checks that override scope
and keeps those descendants within their declared ranges.
Sources: [glob advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4),
[Minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249),
[fast-uri advisory](https://github.com/advisories/GHSA-w74x-v6f9-j3xg),
[stream-json advisory](https://github.com/advisories/GHSA-jj87-hc4r-jwfw).

Owner: repository dependency maintainers. Remove the scoped Minimatch
overrides after each affected parent declares a compatible 11.x range and the
lockfile keeps every copy outside the affected ranges without those overrides.
Recheck consumer compatibility tests at that point. The Detox and Bunyamin
parser patches remain until both upstream dependencies support stream-json 3.7+
without their local API adapters.

## December 2026 Dependabot Remediation

The mobile app uses `expo@58.1.3` within Expo SDK 58 and aligns its packages to
that SDK matrix. React and React DOM remain at 19.3.0, React Native moves to
0.88.2, Gesture Handler stays at 3.3.0, Reanimated at 4.7.1, Worklets at
0.13.0, and Screens moves to 4.31.0. Expo Crypto, Dev Client, File System,
Image, Network, Router, Sharing, and Splash Screen use the ranges bundled with
this Expo release. SecureStore and StatusBar use `~58.0.4` and `~58.0.6`,
WebBrowser uses `~58.1.0`, and Updates uses `~58.0.23`. The published Updates
58.0.23 Android source still needs the local development-client test guard, so
the patch remains version-pinned. Revisit it when an upstream SDK58 release
contains the same behavior.

Expo SDK 59 package-only updates stay deferred until Expo publishes SDK 59 as
a stable SDK and the app can follow the coordinated SDK upgrade steps,
including dependency alignment and native-project validation. Expo's release
overview and upgrade guide document the current release and the incremental
upgrade process. The Playwright 1.66.0 update is also deferred: its grouped PR
failed ten visual baseline checks, so retain the current lockfile version until
the screenshot differences receive a visual review.

Sources: [Expo SDK releases](https://expo.dev/sdk) and
[Expo SDK upgrade guide](https://docs.expo.dev/workflow/upgrading-expo-sdk-walkthrough/).

The root lockfile resolves `glob@14.0.8`, `minimatch@11.0.10`,
`tar@8.1.3`, and `terser@5.51.4`. The former glob 7/8 consumers now use
version-pinned API adapters. Older Minimatch 3/5 copies remain scoped to
consumers that require those APIs. The Node 26 toolchain
satisfies tar 8's Node 22 minimum.

`app-builder-lib` already uses tar's promise-based file extraction.
`cmake-js@9.0.0` now uses tar 8's promise-based extractor and verifies the
archive checksum before extraction. It writes through an exclusive temporary
file and removes that file after success, checksum failure, or interrupted
downloads, so the local cmake-js patch is no longer needed. `node-gyp@12.4.0`
still needs its local patch to pass checksum validation through tar 8's `input`
stream option and await extraction. The compatibility tests exercise both
consumers with local archives, verify checksum failures do not install
extracted files, simulate interrupted downloads, and assert temporary files
are cleaned up.

Sources: [cmake-js 9.0.0 changelog](https://github.com/cmake-js/cmake-js/blob/v9.0.0/changelog.md),
[tar 8 migration notes](https://github.com/isaacs/node-tar/blob/main/README.md),
and [tar changelog](https://github.com/isaacs/node-tar/blob/main/CHANGELOG.md).

Owner: repository dependency maintainers. Remove the tar override and the
remaining node-gyp patch when every consumer uses tar 8's promise/input APIs
without local adapters. Recheck every consumer through
`dependency:compatibility:test` and rerun the install-script policy and audit
before removing the local paths.

## December 2026 Dependabot Security Remediation

The December 14 review found three open Dependabot alerts. The lockfile now
resolves every `glob` copy to `14.0.8`, which fixes
[GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g),
including the brace-containing root/cwd absolute-ignore case. It also includes
the follow-up fix for
[GHSA-hp5p-9wvv-f553](https://github.com/isaacs/node-glob/security/advisories/GHSA-hp5p-9wvv-f553),
which affects 14.0.6 and 14.0.7 when `windowsPathsNoEscape` is enabled. The
affected `@electron/asar`, `test-exclude@6`, and Detox consumers use scoped
overrides and version-pinned API adapters; their filesystem, sync, and async behavior is
covered by `dependency:compatibility:test`.

The lockfile also resolves `protobufjs@7.6.6`, fixing
[GHSA-85hq-9rm8-3w8q](https://github.com/advisories/GHSA-85hq-9rm8-3w8q) and
[GHSA-vr58-973w-rrxh](https://github.com/advisories/GHSA-vr58-973w-rrxh). The
scoped Protobuf overrides remain limited to `castv2`, `@grpc/proto-loader`, and
`dockerode`; the cast compatibility patch and stream-server smoke test check
the legacy `castv2-client` consumer.
The exact `allowScripts` approval advances to 7.6.6 after confirming the
version-checking postinstall script is unchanged from 7.6.5.

Owner: repository dependency maintainers. Remove the glob adapters and scoped
overrides when each consumer supports the patched API upstream. Remove the
Protobuf range patch when the legacy cast dependency is replaced or declares
Protobuf 7 support. Keep the compatibility test and production audit as gates.

## Upgrade Routine

1. Switch to the pinned Node/npm versions.
2. Review `npm outdated --workspaces --include-workspace-root`.
3. Update direct dependencies in small, purpose-specific PRs.
4. Run the install-script policy, production audit, typechecks, tests, and
   release gate.
5. Review the full `npm audit` output and update the exception table when its
   contents change.

After any approved dependency or compatibility update, review this baseline
before the next release candidate.

Latest does not mean automatically accepting every major release. Framework
majors such as Expo, Electron, Prisma, or Vite require their own migration and
runtime QA rather than being folded into a security patch.

Prettier is pinned exactly to 3.9.6. Its formatter changes are intentionally
included in the dedicated dependency upgrade; future Prettier upgrades should
remain exact-version changes with repository-wide formatting and review of the
resulting churn.
