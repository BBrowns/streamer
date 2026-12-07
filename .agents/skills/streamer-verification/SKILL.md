---
name: streamer-verification
description: Use when the user explicitly asks to verify or test a change, or before completing material, risky, multi-file, cross-workspace, contract, dependency, security, native, release, or process work. Do not activate for read-only analysis, a trivial documentation correction, or an isolated local rename; those may use the verification map directly.
---

# Streamer Verification

Bind completion evidence to the exact task-owned files and run the smallest repository-valid checks.

## Workflow

1. Separate task files from pre-existing work. Never validate or stage unrelated user changes as though they belong to the task.
2. Preview the deterministic plan:

   ```bash
   npm run verify:change -- --plan --files path/one,path/two
   ```

3. Run new or changed behavior red-green at the nearest stable boundary. Read [references/testing.md](references/testing.md) when choosing or repairing non-trivial tests.
4. Before launching the focused or final bundle, inspect the planned commands for generated files and local services they require.

   - Check generated prerequisites across workspace boundaries, not only in the workspace named by a command. Mobile typecheck consumes the server's generated Prisma types, so run `npm run db:generate --workspace=server` before the bundle after a clean install. Direct server typecheck needs the same generation; server tests already generate it through npm's `pretest` lifecycle.
   - Before server tests that use Testcontainers, run `docker info` with the active Docker context or `DOCKER_HOST` configured for the project. This only checks daemon reachability; it does not establish that Testcontainers can pull images or start the suite. A passing server test run is still required. The preflight does not start Docker, create or configure a database, or substitute a development database for the isolated test database.
   - Resolve missing prerequisites before starting an aggregate run: the runner stops at the first failed command. If a prerequisite is unavailable and you leave the bundle unstarted, record its checks as `not-run` with the prerequisite reason in the Gauntlet check inventory. Record the exact command and result of any independent checks you run separately; leave the others `not-run` until executed.

5. Run the focused plan, fix root causes, then rerun it against the final content:

   ```bash
   npm run verify:change -- --focused --files path/one,path/two
   ```

6. For cross-workspace, shared contract, native, security, dependency, or release-level work, run `--final`. The generated receipt fingerprints the supplied files and records every command result.
7. Add environment-dependent evidence only when actually run. Browser/simulator/preflight output does not prove real-device playback, casting, downloads, accessibility, signing, or packaged release behavior.
8. For Gauntlet work:

   - Snapshot task-owned files before checks. Build the package from the plan, each receipt/attempt, structured output, and required checks. Keep failed, skipped, planned, and not-run checks visible. Annotate mock-handler, real browser interaction, native, and external evidence separately, with source and whether classification was inferred or observed.
   - Take independent source-first review before exposing draft or Gauntlet labels; bind the result to candidate, task, evidence, and claims. A missing reviewer is `not-run`.
   - Phase 1 gets a separate source-only handoff with the four `phase1-bindings.json` entries: task/clarifications, candidate diff/source, check inventory, and evidence. Inspect its file list and contents. Do not send the whole run directory, aggregate `gauntlet-input.json`, draft, or final report; broad searches can expose delivery material. After the reviewer records all identities and the source assessment, provide draft and Gauntlet output for phase 2.
   - Use `reviewBindings()` or generated `phase1-bindings.json` for identity. Never compare composite digests to raw per-file SHA-256. Preserve old reports and allow at most one review-driven repair round.

   After phase 2, record the completed reviewer disposition in the Gauntlet input and regenerate the final report. A saved reviewer response alone does not complete the report: if the latest output still says `review.state: not-run` or reports `SEMANTIC_REVIEW`, reconcile the missing binding before claiming review completion. Preserve the original phase-1 identities.

## Claims

- Do not infer broader success from a focused check.
- A pass for an old fingerprint does not cover changed content.
- A skipped check stays skipped with a reason and residual risk.
- A completed review is not a project-check pass and may still have open findings.
- Report test counts and detailed command outcomes only when they are present in evidence bound to the current candidate; omit counts that are absent from receipts or structured runner output.
- A mock callback does not establish an end-to-end browser, native, or external flow, regardless of a broad scope label.
- Tests prove behavior only when the relevant failure was observed or a characterization contract was established before refactoring.

## Completion

Report the supplied files, matched verification rules, fingerprint/revision, focused and final commands with results, skipped evidence, and remaining untested risk.
