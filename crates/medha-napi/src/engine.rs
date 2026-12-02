//! The engine handle the SDK (`@cntxt-labs/medha`) runs on (ADR-0002, plan/sdk-on-rust-engine).
//!
//! One `NapiEngine` holds one `MedhaEngine<HomeStore>`, opened the way the CLI opens a home
//! (`medha_cli::open_home`), so the SDK and the CLI share the store, signing and namespace-scope
//! code as well as the engine. Every operation goes through `call(op, args)`, which runs on libuv's
//! worker pool and resolves to an envelope:
//!
//! - `{ ok: true, value }`: `value` in the TypeScript engine's shape (`EvidentialHint`,
//!   `EntityDetail`, `RecordOutcome`, …), built by the CLI's `ts_view`;
//! - `{ ok: false, error }`: the TypeScript `MedhaError` shape (`name`, `code`, `subsystem`,
//!   `message`, `context`, `hint`), as the CLI's `failure::classify` builds it.
//!
//! Errors travel as data, not as thrown JS errors, so the SDK can rebuild the exact error class.

use std::error::Error;
use std::sync::{Arc, Mutex};

use medha::config::MedhaConfig;
use medha::core::types::{Anchor, EntityKey};
use medha::store::{EntityDefinition, StorePort, StoreRegistries};
use medha::{GuardInput, MedhaEngine, RecordInput};
use medha_cli::failure::{self, Failure};
use medha_cli::home_store::HomeStore;
use medha_cli::ts_view;
use napi::{Env, JsUnknown, Task};
use napi_derive::napi;
use serde::Deserialize;
use serde_json::{json, Value};

type Engine = MedhaEngine<HomeStore>;
type Res<T> = Result<T, Box<dyn Error>>;

#[derive(Default)]
struct Slot {
    engine: Option<Engine>,
    /// The host's registries as given (config.json, or `memory`'s argument), for snapshots.
    host_registries: Value,
}

/// A handle on one engine. Starts closed: `call("open", …)` or `call("memory", …)` opens it.
#[napi]
pub struct NapiEngine {
    slot: Arc<Mutex<Slot>>,
}

impl Default for NapiEngine {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NapiEngine {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            slot: Arc::new(Mutex::new(Slot::default())),
        }
    }

    /// Run one operation off the JS thread. Resolves to `{ ok, value }` or `{ ok, error }`.
    #[napi(
        ts_return_type = "Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>"
    )]
    pub fn call(&self, op: String, args: Option<Value>) -> napi::bindgen_prelude::AsyncTask<Call> {
        napi::bindgen_prelude::AsyncTask::new(Call {
            slot: Arc::clone(&self.slot),
            op,
            args: integral(args.unwrap_or(Value::Null)),
        })
    }
}

/// JavaScript has one number type, so every number arrives as an `f64` (`3.0`). Make the integral
/// ones integers again, so they deserialize into integer fields (a snapshot's `seq`, `at`).
fn integral(value: Value) -> Value {
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() <= 9.007_199_254_740_991e15 => {
                json!(f as i64)
            }
            _ => Value::Number(n),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(integral).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (k, integral(v))).collect())
        }
        other => other,
    }
}

pub struct Call {
    slot: Arc<Mutex<Slot>>,
    op: String,
    args: Value,
}

impl Task for Call {
    type Output = Value;
    type JsValue = JsUnknown;

    fn compute(&mut self) -> napi::Result<Value> {
        let mut slot = match self.slot.lock() {
            Ok(guard) => guard,
            // A panic in an earlier call poisoned the lock; the engine state is still usable.
            Err(poisoned) => poisoned.into_inner(),
        };
        Ok(envelope(dispatch(&mut slot, &self.op, &self.args)))
    }

    fn resolve(&mut self, env: Env, output: Value) -> napi::Result<JsUnknown> {
        env.to_js_value(&output)
    }
}

fn envelope(result: Res<Value>) -> Value {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(err) => {
            json!({ "ok": false, "error": failure::classify_engine(err.as_ref()).to_json() })
        }
    }
}

fn not_open() -> Box<dyn Error> {
    Box::new(Failure::new(
        "EngineClosedError",
        "SDK_ENGINE_CLOSED",
        "sdk",
        "the native engine is not open",
    ))
}

fn arg<T: for<'de> Deserialize<'de>>(args: &Value, name: &str) -> Res<T> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null)).map_err(|e| {
        Box::new(Failure::invalid(name, "a value of the expected shape", e)) as Box<dyn Error>
    })
}

fn opt<T: for<'de> Deserialize<'de>>(args: &Value, name: &str) -> Res<Option<T>> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => arg(args, name).map(Some),
    }
}

fn now_of(args: &Value) -> Res<i64> {
    match args.get("now").and_then(Value::as_f64) {
        Some(v) if v.is_finite() => Ok(v as i64),
        _ => Err(Box::new(Failure::invalid(
            "context.now",
            "a finite epoch timestamp",
            args.get("now").cloned().unwrap_or(Value::Null),
        ))),
    }
}

fn dispatch(slot: &mut Slot, op: &str, args: &Value) -> Res<Value> {
    match op {
        "open" => {
            let dir: Option<String> = opt(args, "dir")?;
            let home: Option<String> = opt(args, "home")?;
            let scoped: Option<bool> = opt(args, "scoped")?;
            let (engine, home_dir, config) =
                medha_cli::open_home(dir.as_deref(), home.as_deref(), scoped.unwrap_or(true))?;
            let home = home_dir.display().to_string();
            slot.host_registries = std::fs::read_to_string(home_dir.join("config.json"))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .map(|c| c["registries"].clone())
                .unwrap_or_else(|| json!({}));
            slot.engine = Some(engine);
            Ok(json!({ "home": home, "registries": config.registries }))
        }
        "memory" => {
            let registries: StoreRegistries = opt(args, "registries")?.unwrap_or_default();
            let config = MedhaConfig {
                registries: registries.clone(),
                ..MedhaConfig::default()
            };
            let mut engine = MedhaEngine::open_with(HomeStore::memory(registries.clone()), config)?;
            engine.use_registries(&registries);
            slot.host_registries = args.get("registries").cloned().unwrap_or_else(|| json!({}));
            slot.engine = Some(engine);
            Ok(json!({ "registries": registries }))
        }
        "close" => {
            slot.engine = None;
            Ok(Value::Null)
        }
        "backup" => {
            let engine = slot.engine.as_ref().ok_or_else(not_open)?;
            let now = now_of(args)?;
            let snapshot = medha_cli::init::snapshot_of(engine, &slot.host_registries, now)?;
            Ok(json!({ "snapshot": snapshot }))
        }
        _ => {
            let engine = slot.engine.as_mut().ok_or_else(not_open)?;
            engine_op(engine, op, args)
        }
    }
}

/// An option the native engine cannot take (a JavaScript function, caller-built candidates). The
/// SDK answers it on the TypeScript engine instead.
fn unsupported_option(op: &str, option: &str) -> Box<dyn Error> {
    Box::new(
        Failure::new(
            "UnsupportedOptionError",
            "SDK_UNSUPPORTED_OPTION",
            "sdk",
            format!("the native engine's {op} does not take '{option}'"),
        )
        .with_context(json!({ "op": op, "option": option })),
    )
}

/// A non-negative integer argument, as the TypeScript `Number.isSafeInteger(v) && v >= 0`.
fn non_negative(name: &str, v: f64) -> Res<u64> {
    if v.fract() == 0.0 && (0.0..=9.007_199_254_740_991e15).contains(&v) {
        Ok(v as u64)
    } else {
        Err(Box::new(Failure::invalid(
            name,
            "a non-negative integer",
            v,
        )))
    }
}

/// A positive integer argument, as the TypeScript `Number.isSafeInteger(v) && v >= 1`.
fn positive(name: &str, v: f64) -> Res<usize> {
    if v.fract() == 0.0 && (1.0..=9.007_199_254_740_991e15).contains(&v) {
        Ok(v as usize)
    } else {
        Err(Box::new(Failure::invalid(name, "a positive integer", v)))
    }
}

/// Serialize an engine result and turn every Rust `TrustHint` in it into the TypeScript
/// `EvidentialHint`, as the MCP server does.
fn ts_value(engine: &Engine, value: impl serde::Serialize, now: i64) -> Res<Value> {
    let mut v = serde_json::to_value(value)?;
    medha_cli::mcp_shapes::ts_hints(engine, &mut v, now);
    Ok(v)
}

/// The TypeScript `pack` (and `hintsForContext`) on the native engine.
fn pack(
    engine: &Engine,
    options: &Value,
    now: i64,
    filter: Option<medha::ContextFilter>,
) -> Res<Value> {
    for option in ["candidates", "costEstimator", "pitfalls"] {
        if !options[option].is_null() {
            return Err(unsupported_option("pack", option));
        }
    }
    let budget = options["budget"].as_f64().ok_or_else(|| {
        Box::new(Failure::invalid(
            "options.budget",
            "a non-negative integer",
            options["budget"].clone(),
        )) as Box<dyn Error>
    })?;
    let budget = non_negative("options.budget", budget)? as usize;
    let defaults = medha::EnginePackOptions::default();
    let opts = medha::EnginePackOptions {
        budget,
        kind: options["kind"].as_str().map(str::to_string),
        namespace: options["namespace"].as_str().map(str::to_string),
        ids: serde_json::from_value(options["ids"].clone()).unwrap_or(None),
        exploration_ratio: options["explorationRatio"]
            .as_f64()
            .unwrap_or(defaults.exploration_ratio),
        seed: options["seed"].as_u64(),
        min_trust: options["minTrust"].as_f64().unwrap_or(defaults.min_trust),
        allow_quarantined: options["allowQuarantined"].as_bool().unwrap_or(false),
        allow_retired: options["allowRetired"].as_bool().unwrap_or(false),
    };
    let outcome = match filter {
        Some(f) => engine.pack_in_context(opts, Some(&f), now)?,
        None => engine.pack(opts, now)?,
    };
    ts_value(engine, &outcome, now)
}

fn require_kind(engine: &Engine, key: &EntityKey) -> Res<()> {
    Ok(engine.require_kind(key)?)
}

fn engine_op(engine: &mut Engine, op: &str, args: &Value) -> Res<Value> {
    match op {
        // Map<entityKeyString, EvidentialHint>, as an array: unknown keys are left out.
        "hints" => {
            let keys: Vec<EntityKey> = arg(args, "keys")?;
            let now = now_of(args)?;
            let mut out = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for key in &keys {
                require_kind(engine, key)?;
                // A Map in TypeScript: a repeated key keeps its first place.
                if engine.get(key)?.is_some() && seen.insert(key.ts_key_string()) {
                    out.push(ts_view::hint(engine, key, now)?);
                }
            }
            Ok(Value::Array(out))
        }
        // EntityState, or null when the entity is unknown (the TypeScript `store.get`).
        "get" => {
            let key: EntityKey = arg(args, "key")?;
            match engine.get(&key)? {
                Some(state) => Ok(serde_json::to_value(state)?),
                None => Ok(Value::Null),
            }
        }
        // EntityState[], in the TypeScript `store.list` order.
        "states" => Ok(serde_json::to_value(engine.list()?)?),
        // Every hint the filter keeps, ordered by trust desc then key; the SDK paginates.
        "list" => {
            #[derive(Deserialize, Default)]
            struct Filter {
                kind: Option<String>,
                status: Option<String>,
                namespace: Option<String>,
                drifting: Option<bool>,
                ids: Option<Vec<String>>,
            }
            let filter: Filter = opt(args, "filter")?.unwrap_or_default();
            let now = now_of(args)?;
            if let Some(kind) = &filter.kind {
                require_kind(engine, &EntityKey::new("", kind, "x"))?;
            }
            let mut items: Vec<(String, f64, Value)> = Vec::new();
            for state in engine.list()? {
                let hint = ts_view::hint(engine, &state.key, now)?;
                let keep = filter.kind.as_ref().is_none_or(|k| &state.key.kind == k)
                    && filter
                        .status
                        .as_ref()
                        .is_none_or(|s| hint["status"].as_str() == Some(s.as_str()))
                    && filter
                        .namespace
                        .as_ref()
                        .is_none_or(|n| &state.key.namespace == n)
                    && filter
                        .drifting
                        .is_none_or(|d| hint["temporal"]["isDrifting"].as_bool() == Some(d))
                    && filter
                        .ids
                        .as_ref()
                        .is_none_or(|ids| ids.contains(&state.key.id));
                if keep {
                    let trust = hint["trustScore"].as_f64().unwrap_or(0.0);
                    items.push((state.key.ts_key_string(), trust, hint));
                }
            }
            items.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            Ok(Value::Array(items.into_iter().map(|(_, _, h)| h).collect()))
        }
        // EntityDetail.
        "show" => {
            let key: EntityKey = arg(args, "key")?;
            let now = now_of(args)?;
            let recent: Option<f64> = opt(args, "recent")?;
            let recent = match recent {
                None => 10,
                Some(r) if r.fract() == 0.0 && (1.0..=9.007_199_254_740_991e15).contains(&r) => {
                    r as usize
                }
                Some(r) => {
                    return Err(Box::new(Failure::invalid(
                        "options.recent",
                        "a positive integer",
                        r,
                    )))
                }
            };
            require_kind(engine, &key)?;
            let report = ts_view::show_report(engine, "", &key, now, recent)?;
            Ok(report["detail"].clone())
        }
        // RecordOutcome: { hint, state, updater? }.
        "record" => {
            let key: EntityKey = arg(args, "key")?;
            let signal: String = arg(args, "signal")?;
            let now = now_of(args)?;
            let anchor: Option<Anchor> = opt(args, "anchor")?;
            let updater: Option<String> = opt(args, "updater")?;
            let res = engine.record_with_updater(
                RecordInput {
                    key: key.clone(),
                    signal,
                    at: now,
                    ensure: opt(args, "ensure")?.unwrap_or(false),
                    author: opt(args, "author")?,
                    anchors: anchor.map(|a| vec![a]),
                    run_ref: opt(args, "runRef")?,
                    note: opt(args, "note")?,
                    case_id: opt(args, "caseId")?,
                },
                updater.as_deref().filter(|u| !u.is_empty()),
            )?;
            let hint = ts_view::hint(engine, &key, now)?;
            // `state` is left out, not null, when the signal changed nothing (TypeScript `undefined`).
            let mut out = json!({ "hint": hint });
            if let Some(state) = &res.state {
                out["state"] = serde_json::to_value(state)?;
            }
            let episode = serde_json::to_value(&res.episode)?;
            if res.state.is_some() {
                if let Some(name) = episode.get("updater").and_then(Value::as_str) {
                    out["updater"] = json!({ "name": name });
                }
            }
            Ok(out)
        }
        // EvidentialHint.
        "reportGuard" => {
            let key: EntityKey = arg(args, "key")?;
            let now = now_of(args)?;
            let at: Option<f64> = opt(args, "at")?;
            let at = at.map(|a| a as i64).unwrap_or(now);
            engine.guard(GuardInput {
                key: key.clone(),
                ok: arg(args, "ok")?,
                kind: opt(args, "kind")?,
                at,
                author: opt(args, "author")?,
                note: opt(args, "note")?,
            })?;
            Ok(ts_view::hint(engine, &key, now)?)
        }
        // { episode, definition }.
        "define" => {
            let key: EntityKey = arg(args, "key")?;
            let definition: EntityDefinition = arg(args, "definition")?;
            let now = now_of(args)?;
            let res =
                engine.define_entity_by(&key, definition.clone(), now, opt(args, "author")?)?;
            Ok(json!({ "episode": res.episode, "definition": definition }))
        }
        // ProposeOutcome: the hint's own fields, plus hint, state, episode, promoted,
        // promotionReason and provenances.
        "propose" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Proposal {
                key: Option<EntityKey>,
                kind: Option<String>,
                id: Option<String>,
                namespace: Option<String>,
                description: Option<String>,
                evidence_refs: Option<Vec<String>>,
                anchor: Option<Anchor>,
                provenance: Option<String>,
                theta0: Option<f64>,
                author: Option<String>,
                at: Option<f64>,
                note: Option<String>,
            }
            let p: Proposal = arg(args, "proposal")?;
            let now = now_of(args)?;
            let options: Value = args.get("options").cloned().unwrap_or(Value::Null);
            let key = match p.key {
                Some(key) => key,
                None => EntityKey::new(
                    p.namespace.as_deref().unwrap_or(""),
                    p.kind.as_deref().unwrap_or("rule"),
                    p.id.as_deref().unwrap_or(""),
                ),
            };
            let provenance = p
                .provenance
                .or_else(|| options["provenance"].as_str().map(str::to_string))
                .unwrap_or_else(|| "propose".to_string());
            let author = options["author"].as_str().map(str::to_string).or(p.author);
            let at = p.at.map(|a| a as i64).unwrap_or(now);
            let outcome = engine.propose_with(medha::ProposeInput {
                key: key.clone(),
                provenance,
                theta0: p.theta0,
                description: p.description,
                evidence_refs: p.evidence_refs,
                author,
                note: p.note,
                anchor: p.anchor,
                at,
            })?;
            let hint = ts_view::hint(engine, &key, now)?;
            let mut out = hint.clone();
            out["hint"] = hint;
            if let Some(state) = &outcome.appended.state {
                out["state"] = serde_json::to_value(state)?;
            }
            out["episode"] = serde_json::to_value(&outcome.appended.episode)?;
            out["promoted"] = json!(outcome.promoted);
            if !outcome.promotion_reason.is_empty() {
                out["promotionReason"] = json!(outcome.promotion_reason);
            }
            out["provenances"] = json!(outcome.provenances);
            Ok(out)
        }
        // { episode, caseId }.
        "decision" => {
            let key: EntityKey = arg(args, "key")?;
            let input: Value = args.get("input").cloned().unwrap_or(Value::Null);
            let now = now_of(args)?;
            let case_id = input["caseId"].as_str().map(str::to_string);
            let create = match input["mode"].as_str() {
                Some(mode) => mode == "create",
                None => case_id.is_none(),
            };
            let decision = serde_json::from_value(input["decision"].clone()).map_err(|e| {
                Box::new(Failure::invalid("decision", "a decision", e)) as Box<dyn Error>
            })?;
            let (appended, case_id) = engine.decision_with(medha::DecisionInput {
                key,
                case_id,
                create,
                parent_id: input["parentId"].as_str().map(str::to_string),
                detach: input["detach"].as_bool() == Some(true),
                condition: input["condition"].as_str().unwrap_or("").to_string(),
                decision,
                author: opt(args, "author")?,
                at: now,
            })?;
            Ok(json!({ "episode": appended.episode, "caseId": case_id }))
        }
        // EvidentialHint, or null when the entity is unknown (logged, no effect).
        "override" => {
            let key: EntityKey = arg(args, "key")?;
            let action: String = arg(args, "action")?;
            let reason: String = arg(args, "reason")?;
            let now = now_of(args)?;
            require_kind(engine, &key)?;
            let status = match action.as_str() {
                "retire" => medha::core::types::LifecycleStatus::Retired,
                "quarantine" => medha::core::types::LifecycleStatus::Quarantined,
                "restore" => medha::core::types::LifecycleStatus::Probation,
                other => {
                    return Err(Box::new(Failure::invalid(
                        "action",
                        "'retire' | 'quarantine' | 'restore'",
                        other,
                    )))
                }
            };
            let res = engine.override_status(&key, status, &reason, now)?;
            match res.state {
                None => Ok(Value::Null),
                Some(_) => Ok(ts_view::hint(engine, &key, now)?),
            }
        }
        // { episode, state?, hint, lifted? }.
        "retract" => {
            let seq: f64 = arg(args, "targetSeq")?;
            if seq.fract() != 0.0 || seq < 0.0 {
                return Err(Box::new(Failure::invalid(
                    "targetSeq",
                    "a non-negative integer",
                    seq,
                )));
            }
            let reason: String = arg(args, "reason")?;
            let now = now_of(args)?;
            let key: Option<EntityKey> = opt(args, "key")?;
            let res = engine.retract_checked_by(
                seq as u64,
                &reason,
                now,
                key.as_ref(),
                opt(args, "author")?,
            )?;
            let target = res.appended.episode.key.clone();
            let mut out = json!({
                "episode": res.appended.episode,
                "hint": ts_view::hint(engine, &target, now)?,
            });
            if let Some(state) = &res.appended.state {
                out["state"] = serde_json::to_value(state)?;
            }
            if let Some(lifted) = &res.lifted {
                out["lifted"] = serde_json::to_value(lifted)?;
            }
            Ok(out)
        }
        // { removed, remainingCount }.
        "removeEpisode" => {
            let seq: f64 = arg(args, "seq")?;
            if seq.fract() != 0.0 || seq < 0.0 {
                return Err(Box::new(Failure::invalid(
                    "seq",
                    "a non-negative integer",
                    seq,
                )));
            }
            let reason: Option<String> = opt(args, "reason")?;
            if let Some(r) = reason.as_deref().filter(|r| r.trim().is_empty()) {
                return Err(Box::new(Failure::invalid(
                    "reason",
                    "a non-empty string",
                    r,
                )));
            }
            let episodes = engine.store().episodes(None, None)?;
            if !episodes.iter().any(|e| e.seq == seq as u64) {
                return Ok(json!({ "removed": false, "remainingCount": episodes.len() }));
            }
            let now = now_of(args)?;
            engine.remove_episode_with_audit(seq as u64, opt(args, "author")?, reason, now)?;
            let remaining = engine.store().episodes(None, None)?.len();
            Ok(json!({ "removed": true, "remainingCount": remaining }))
        }
        // RemovedEpisodeRecord[].
        "removedEpisodes" => {
            let raw = engine.store().get_meta(Engine::REMOVED_EPISODES_META_KEY)?;
            Ok(raw
                .and_then(|r| serde_json::from_str::<Value>(&r).ok())
                .filter(Value::is_array)
                .unwrap_or_else(|| json!([])))
        }
        // DriftReport: { asOf, count, limitApplied, drifting }.
        "drift" => {
            let now = now_of(args)?;
            let limit: Option<f64> = opt(args, "limit")?;
            let limit = limit.map(|l| positive("options.limit", l)).transpose()?;
            let report = medha_cli::read::drift_report(engine, "", now, limit)?;
            Ok(report["report"].clone())
        }
        // HintDelta: the hint now, and as it would be after one more signal.
        "simulate" => {
            let key: EntityKey = arg(args, "key")?;
            let signal: String = arg(args, "signal")?;
            let now = now_of(args)?;
            require_kind(engine, &key)?;
            // A throwaway replay of the log, with the signal recorded on top.
            let mut scratch: MedhaEngine<medha::store::MemoryStore> =
                MedhaEngine::open_in_memory()?;
            scratch.use_registries(&engine.store().registries().clone());
            let log = engine.store().episodes(None, None)?;
            scratch.store_mut().replace_log(&log)?;
            scratch.record(RecordInput {
                key: key.clone(),
                signal,
                at: now,
                ensure: true,
                author: None,
                anchors: None,
                run_ref: None,
                note: None,
                case_id: None,
            })?;
            let after = ts_view::hint(&scratch, &key, now)?;
            let before = ts_view::hint(engine, &key, now)?;
            let delta = after["trustScore"].as_f64().unwrap_or(0.0)
                - before["trustScore"].as_f64().unwrap_or(0.0);
            Ok(json!({
                "key": key,
                "asOf": now,
                "before": before,
                "after": after,
                "deltaTrust": ts_view::num((delta * 1e6).round() / 1e6),
                "statusChanged": before["status"] != after["status"],
            }))
        }
        // Candidate[]: probation entities drawn by uncertainty, then the rest by trust.
        "explore" => {
            let candidates: Vec<EntityKey> = arg(args, "candidates")?;
            let policy: Value = args.get("policy").cloned().unwrap_or(Value::Null);
            let now = now_of(args)?;
            let slots = non_negative("policy.slots", policy["slots"].as_f64().unwrap_or(f64::NAN))?
                as usize;
            let seed = policy["seed"].as_f64().or_else(|| args["seed"].as_f64());
            let Some(seed) = seed else {
                return Err(Box::new(Failure::invalid(
                    "policy.seed",
                    "a non-negative integer (or seed the context)",
                    "undefined",
                )));
            };
            let seed = non_negative("seed", seed)?;
            if candidates.is_empty() || slots == 0 {
                return Ok(json!([]));
            }
            // Every candidate with a state, duplicates kept (TypeScript maps each through hints).
            for key in &candidates {
                require_kind(engine, key)?;
            }
            let mut entries: Vec<(EntityKey, Value)> = Vec::new();
            for key in &candidates {
                if engine.get(key)?.is_some() {
                    entries.push((key.clone(), ts_view::hint(engine, key, now)?));
                }
            }
            if entries.is_empty() {
                return Ok(json!([]));
            }
            let uncertainty = |h: &Value| {
                medha::core::wilson::default_wilson_width(
                    h["evidence"]["successes"].as_f64().unwrap_or(0.0),
                    h["evidence"]["totalTrials"].as_f64().unwrap_or(0.0),
                )
                .unwrap_or(1.0)
            };
            let mut probation: Vec<&(EntityKey, Value)> = entries
                .iter()
                .filter(|(_, h)| h["status"] == "probation")
                .collect();
            probation.sort_by_key(|e| e.0.ts_key_string());
            let mut merit: Vec<&(EntityKey, Value)> = entries
                .iter()
                .filter(|(_, h)| h["status"] != "probation")
                .collect();
            merit.sort_by(|a, b| {
                let ta = a.1["trustScore"].as_f64().unwrap_or(0.0);
                let tb = b.1["trustScore"].as_f64().unwrap_or(0.0);
                tb.total_cmp(&ta)
                    .then_with(|| a.0.ts_key_string().cmp(&b.0.ts_key_string()))
            });
            // The TypeScript pickWeighted: seeded weighted sampling without replacement.
            let mut rng = medha::core::Mulberry32::new(seed);
            let count = slots.min(probation.len());
            let mut pool = probation;
            let mut picked = Vec::new();
            while picked.len() < count && !pool.is_empty() {
                let total: f64 = pool.iter().map(|e| uncertainty(&e.1)).sum();
                if total <= 0.0 {
                    picked.push(pool.remove(0));
                    continue;
                }
                let mut draw = rng.next_f64() * total;
                let mut index = 0;
                while index < pool.len() {
                    draw -= uncertainty(&pool[index].1);
                    if draw <= 0.0 {
                        break;
                    }
                    index += 1;
                }
                let index = index.min(pool.len() - 1);
                picked.push(pool.remove(index));
            }
            let remaining = slots - picked.len();
            let mut out = Vec::new();
            for (entry, by) in picked
                .into_iter()
                .map(|e| (e, "probation"))
                .chain(merit.into_iter().take(remaining).map(|e| (e, "merit")))
            {
                out.push(json!({
                    "key": entry.0,
                    "hint": entry.1,
                    "uncertainty": uncertainty(&entry.1),
                    "admittedBy": by,
                }));
            }
            Ok(Value::Array(out))
        }
        // PackOutcome.
        "pack" => {
            let options: Value = args.get("options").cloned().unwrap_or(Value::Null);
            let now = now_of(args)?;
            let filter: Option<medha::ContextFilter> =
                serde_json::from_value(options["contextFilter"].clone()).unwrap_or(None);
            pack(engine, &options, now, filter)
        }
        // PackOutcome, for the entities whose context targets match the filter.
        "hintsForContext" => {
            let filter: medha::ContextFilter = arg(args, "filter")?;
            let options: Value = args.get("options").cloned().unwrap_or(Value::Null);
            let now = now_of(args)?;
            let mut pack_options = json!({
                "budget": options["budget"].as_f64().unwrap_or(2000.0),
            });
            for k in ["kind", "namespace"] {
                if !options[k].is_null() {
                    pack_options[k] = options[k].clone();
                }
            }
            pack(engine, &pack_options, now, Some(filter))
        }
        // Pitfall[].
        "detectPitfalls" => {
            let options: Value = args.get("options").cloned().unwrap_or(Value::Null);
            let now = now_of(args)?;
            let pitfalls = engine.detect_pitfalls(
                options["kind"].as_str(),
                options["namespace"].as_str(),
                options["minFailures"].as_f64().unwrap_or(5.0),
                options["limit"].as_f64().map(|l| l as usize),
                now,
            )?;
            ts_value(engine, &pitfalls, now)
        }
        // { proposals, filedCount }.
        "distillTrajectory" => {
            let trajectory: medha::TrajectoryEvidence = arg(args, "trajectory")?;
            let auto_file = args["options"]["autoFile"].as_bool() == Some(true);
            let now = now_of(args)?;
            let (proposals, filed) = engine.distill_trajectory(&trajectory, auto_file, now)?;
            Ok(json!({ "proposals": proposals, "filedCount": filed }))
        }
        // PolicyLatchOutcome.
        "policyLatch" => {
            let input: medha::core::policy_latch::PolicyLatchInput = arg(args, "input")?;
            let now = now_of(args)?;
            require_kind(engine, &input.key)?;
            let outcome = engine.policy_latch(&input, now)?;
            let mut out = ts_value(engine, &outcome, now)?;
            // A latched outcome names the latch that holds it, as the TypeScript one does.
            if outcome.latched {
                if let Some(latch) = engine.latch_of(&input.key)? {
                    out["statusLatch"] = serde_json::to_value(latch)?;
                }
            }
            Ok(out)
        }
        // PreflightReport.
        "preflight" => {
            let now = now_of(args)?;
            Ok(medha_cli::read::preflight_json(engine, now)?)
        }
        // { restored, episodes: { before, after }, migration? }.
        "restore" => {
            let source = args.get("source").cloned().unwrap_or(Value::Null);
            if !source.is_object() {
                // The TypeScript migrateStoreSnapshot's wording.
                return Err(Box::new(Failure::invalid(
                    "snapshot",
                    "a valid JSON object",
                    source,
                )));
            }
            let from_version = source["formatVersion"].as_u64();
            let snapshot = medha::sync::migrate_snapshot(source)?;
            let episodes = snapshot.episodes.unwrap_or_default();
            let before = engine.store().episodes(None, None)?.len() as i64;
            engine.store_mut().replace_log(&episodes)?;
            if let Some(meta) = snapshot.meta {
                for (k, v) in meta {
                    engine.store_mut().set_meta(&k, &v)?;
                }
            }
            // The seqs replaced: { from: 0, to: -1 } when the store was empty, as in TypeScript.
            let mut out = json!({
                "restored": { "from": 0, "to": before - 1 },
                "episodes": { "before": before, "after": episodes.len() },
            });
            let to_version = medha::sync::snapshot::CURRENT_MEMORY_SCHEMA_VERSION as u64;
            if let Some(from) = from_version.filter(|v| *v != to_version) {
                out["migration"] = json!({ "from": from, "to": to_version });
            }
            Ok(out)
        }
        // CompactionReport.
        "compact" => {
            let now = now_of(args)?;
            let older_than: Option<f64> = args["options"]["olderThan"].as_f64();
            // The TypeScript resolveSweepOption.
            if let Some(v) = older_than {
                if !(v.is_finite() && v > 0.0) {
                    return Err(Box::new(Failure::invalid(
                        "olderThan",
                        "a positive finite number",
                        v,
                    )));
                }
            }
            let days = older_than.unwrap_or(medha::DEFAULT_FOLD_DAYS);
            let report = medha_cli::maintain::compact_days(engine, days, now)?;
            Ok(json!({
                "asOf": now,
                "olderThanDays": days,
                "cutoffAt": now - (days * 86_400_000.0) as i64,
                "compacted": report["compacted"],
                "baselinesWritten": report["baselinesWritten"],
                "remainingEpisodes": report["remainingEpisodes"],
                "entities": engine.list()?.len(),
            }))
        }
        // { baselinesWritten, folded, remainingEpisodes }.
        "adopt" => {
            let now = now_of(args)?;
            medha_cli::keys::adopt(engine, now)
        }
        other => Err(Box::new(
            Failure::new(
                "UnsupportedOperationError",
                "SDK_UNSUPPORTED_OPERATION",
                "sdk",
                format!("the native engine has no operation '{other}'"),
            )
            .with_context(json!({ "op": other })),
        )),
    }
}
