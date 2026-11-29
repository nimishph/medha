---
id: napi-engine-claims
plan: plan/sdk-on-rust-engine
title: Name the binding's operations and check them against the TypeScript engine
---

Why: the two claims on this requirement held as soon as the binding existed, long before it ran
every operation. The binding is now complete and a comparison test holds it to the TypeScript
engine, so the claims can say so. The operation list also used CLI names (reinstate,
remove-episode); these are the engine's own.

## MODIFIED Requirement: the NAPI binding exposes the engine, not only the maths {#req-napi-engine}

`crates/medha-napi` exports math kernels today (Wilson, recency, EMA, trust), which nothing calls.
It gains an engine handle that opens a home (or a memory store) the way the CLI opens one
(`medha_cli::open_home`), and runs every operation of the TypeScript `Medha` engine the SDK uses:
record, reportGuard, define, propose, decision, override, retract, removeEpisode,
removedEpisodes, hints, list, show, drift, simulate, explore, pack, hintsForContext,
detectPitfalls, distillTrajectory, policyLatch, preflight, backup, restore, compact and adopt.

Calls take and return JSON values whose shapes match the TypeScript types (`EvidentialHint`,
`PackOutcome`, …), so the SDK's types stay as they are. Store I/O runs as async tasks off the JS
thread. An engine error comes back as data in the TypeScript `MedhaError` shape (`name`, `code`,
`message`, `context`, `hint`), with the engine's own argument names, so the SDK can rethrow the
same error class. An option the native engine cannot take (a JavaScript function, caller-built
pack candidates) is refused as `SDK_UNSUPPORTED_OPTION`, for the SDK to answer on the TypeScript
engine.

`medha/src/__tests__/napi-engine.test.ts` holds the binding to the TypeScript engine: seeded
scripts of every write, bad input included, compared outcome by outcome and entity list by entity
list, then every read and maintenance operation compared over a spread of options.

```yojana:claim
kind: text
expression: /pub struct NapiEngine/ in crates/medha-napi/src/**/*.rs
```

```yojana:claim
kind: text
expression: /AsyncTask|async fn/ in crates/medha-napi/src/**/*.rs
```

```yojana:claim
kind: text
expression: /"(removedEpisodes|hintsForContext|distillTrajectory|policyLatch|adopt)" =>/ in crates/medha-napi/src/engine.rs
```

```yojana:claim
kind: text
expression: SDK_UNSUPPORTED_OPTION in crates/medha-napi/src/engine.rs
```

```yojana:claim
kind: path
expression: medha/src/__tests__/napi-engine.test.ts
```
