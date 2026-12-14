---
name: streamer-dependency-change
description: Use when adding, removing, upgrading, pinning, overriding, or patching an npm dependency, or changing manifests, lockfiles, install-script approval, native packages, or audit exceptions. Do not use for import-only edits.
---

# Streamer Dependency Change

Read the [portable core](../../skill-library/dependency-change/SKILL.md) and apply this overlay with it as one workflow. Existing task authorization carries through both.

## Project Constraints

- Before changing dependencies for a security batch, inventory the currently open alerts against the default-branch manifest and lockfile: affected package entries and paths, proposed fixed versions, parent package ranges, and overlapping dependency trees. Group alerts that share a lockfile and compatible validation boundary into one remediation branch/PR so each merge does not force the maintainer to refresh the remaining lockfile PRs.
- Before adding or refreshing a local dependency patch/override for a security or compatibility finding, compare it with an upstream package, parent-library, or coordinated framework/SDK upgrade that removes the need. Verify the official compatibility matrix, release channel (stable versus prerelease), migration notes, engines, peer ranges, native requirements, and supported platforms. Prefer the upstream route when it is supported and compatible; retain a patch when no suitable upstream release exists, and record its owner and removal condition. Do not move a parent across a major/API range as a lockfile-only fix.
- Treat an override that crosses a parent's declared range or major API as a compatibility migration, not a lockfile-only fix. Inspect every affected parent's engine/range and call site, then test the target API through its full lifecycle, including stream completion, checksum failure, cancellation/error handling, and cleanup where applicable. If parent adapters or patches are required, keep them with the override and regression tests in the same PR; split only for a real ownership boundary or unresolved compatibility, and state any merge dependency.
- Use Context Hub first for curated API references; otherwise use Context7 with the exact library version. Read release notes and migrations before choosing the target.
- Preserve the repository's Node/npm requirements, Expo/React Native, Electron, native architecture, peer dependencies, and supported platforms. Read [dependency security policy](../../../docs/DEPENDENCY_SECURITY.md).
- For an exact manifest pin, verify the lockfile workspace specifier matches the manifest string exactly and the resolved lock entry has that version; a resolved-version-only check misses range drift.
- Before opening or refreshing the PR, search for assumptions about each changed package and old version across manifests, lockfiles, tests, fixtures, CI/process configuration, and documentation. Update only expectations made obsolete by the selected version, then run `npm run process:check` and `npm run process:check:test` when those process assets or version assertions are affected. This catches stale checks such as a CI install test still requiring the previous pinned version before they consume a full remote CI run.
- Use repository installation/runtime scripts; never bypass `scripts/dev-runtime.cjs` for native bridge work. Preserve Electron ownership of its bridge sidecar and opt-in API supervision.
- Run `npm run security:install-scripts`, `npm run dependency:compatibility:test`, `npm run security:audit`, affected workspace tests/typechecks, and applicable native/Electron smoke checks. Use `streamer-verification` for mapped evidence; do not claim unrun device validation.
- Keep install approvals version-pinned. Security exceptions require exact scope, owner, mitigation, review deadline, and removal condition. Keep production and development findings distinct.
- Never persist or log resolved media URLs, magnets, info hashes, raw `Stream` objects, or bridge URLs.

## Project Routing

Use `streamer-security-boundaries` for new permissions, executable/install behavior, untrusted network reach, or material trust changes; `streamer-contract-change` for released APIs or serialized shapes. Avoid unrelated lockfile churn. Report the core's completion evidence with project command results and skipped device evidence.
