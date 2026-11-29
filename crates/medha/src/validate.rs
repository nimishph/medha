//! Episode validation before an append: the TypeScript `validateEpisodeInput` (medha-core
//! `episode.ts`). The TypeScript store runs it on every append, so the Rust engine runs it on every
//! write too; the same malformed write is refused by both engines, with the same argument name.
//!
//! Registry membership (kind, signal) is checked by the engine before it gets here.

use medha_core::types::Anchor;
use medha_store::{EntityDefinition, EpisodeInput, EpisodePayload};

use crate::errors::MedhaError;

fn invalid(name: &'static str, expected: &str, received: impl std::fmt::Display) -> MedhaError {
    MedhaError::InvalidArgument {
        name,
        reason: format!("expected {expected}, received {received}"),
    }
}

/// A number as JavaScript prints it (`5`, not `5.0`).
fn js(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 9.007_199_254_740_992e15 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

fn non_empty(name: &'static str, value: &str) -> Result<(), MedhaError> {
    if value.trim().is_empty() {
        return Err(invalid(name, "a non-empty string", value));
    }
    Ok(())
}

fn optional_non_empty(name: &'static str, value: Option<&String>) -> Result<(), MedhaError> {
    match value {
        Some(v) => non_empty(name, v),
        None => Ok(()),
    }
}

fn anchor(kind_name: &'static str, value_name: &'static str, a: &Anchor) -> Result<(), MedhaError> {
    if a.kind.is_empty() {
        return Err(invalid(kind_name, "a non-empty string", &a.kind));
    }
    if a.value.is_empty() {
        return Err(invalid(value_name, "a non-empty string", &a.value));
    }
    Ok(())
}

/// The TypeScript `validateEntityDefinition`.
pub fn validate_definition(definition: &EntityDefinition) -> Result<(), MedhaError> {
    non_empty("definition.title", &definition.title)?;
    non_empty("definition.rationale", &definition.rationale)?;
    for tag in definition.tags.iter().flatten() {
        non_empty("definition.tags[]", tag)?;
    }
    if let Some(ct) = &definition.context_targets {
        for (name, items) in [
            ("definition.contextTargets.files[]", &ct.files),
            ("definition.contextTargets.languages[]", &ct.languages),
            ("definition.contextTargets.keywords[]", &ct.keywords),
        ] {
            for item in items.iter().flatten() {
                non_empty(name, item)?;
            }
        }
    }
    Ok(())
}

/// Refuse an episode the TypeScript store would refuse.
pub fn validate_episode_input(input: &EpisodeInput) -> Result<(), MedhaError> {
    non_empty("episode.key.id", &input.key.id)?;
    match &input.payload {
        EpisodePayload::Signal {
            anchors,
            note,
            updater,
            weight,
            case_id,
            ..
        } => {
            for a in anchors.iter().flatten() {
                anchor("episode.anchors[].kind", "episode.anchors[].value", a)?;
            }
            optional_non_empty("episode.updater", updater.as_ref())?;
            if let Some(w) = weight {
                if !w.is_finite() || !(0.0..=1.0).contains(w) {
                    return Err(invalid(
                        "episode.weight",
                        "a finite number in [0,1]",
                        js(*w),
                    ));
                }
            }
            optional_non_empty("episode.note", note.as_ref())?;
            optional_non_empty("episode.caseId", case_id.as_ref())?;
        }
        EpisodePayload::Guard { note, .. } => {
            optional_non_empty("episode.note", note.as_ref())?;
        }
        EpisodePayload::Override { reason, .. } => non_empty("episode.reason", reason)?,
        EpisodePayload::Proposal {
            provenance,
            theta0,
            note,
            evidence_refs,
            anchor: proposal_anchor,
            ..
        } => {
            non_empty("episode.provenance", provenance)?;
            if let Some(t) = theta0 {
                if !(0.0..=1.0).contains(t) {
                    return Err(invalid("episode.theta0", "a number in [0,1]", js(*t)));
                }
            }
            optional_non_empty("episode.note", note.as_ref())?;
            for r in evidence_refs.iter().flatten() {
                non_empty("episode.evidenceRefs[]", r)?;
            }
            if let Some(a) = proposal_anchor {
                anchor("episode.anchor.kind", "episode.anchor.value", a)?;
            }
        }
        EpisodePayload::Sweep { reason, .. } => non_empty("episode.reason", reason)?,
        EpisodePayload::Retract { reason, .. } => non_empty("episode.reason", reason)?,
        EpisodePayload::Define { definition } => validate_definition(definition)?,
        EpisodePayload::Decision {
            case_id,
            parent_id,
            condition,
            ..
        } => {
            non_empty("episode.caseId", case_id)?;
            non_empty("episode.condition", condition)?;
            optional_non_empty("episode.parentId", parent_id.as_ref())?;
        }
        EpisodePayload::Baseline { .. } => {}
    }
    Ok(())
}
