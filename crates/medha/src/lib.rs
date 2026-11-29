pub mod client;
pub mod config;
pub mod engine;
pub mod errors;
pub mod maintenance;
pub mod validate;

pub use client::{AgentSession, ClientStatusReport, MedhaClient, MedhaClientBuilder};
pub use config::{
    BackendKind, MedhaConfig, CONFIG_FILE, CONFIG_LAYOUT_VERSION, MEDHA_HOME_DIR, SQLITE_FILE,
};
pub use engine::{
    is_builtin_updater, matches_context_targets, ConditionStatus, ContextFilter, DecisionInput,
    DistilledProposal, EnginePackOptions, GateExplanation, GuardInput, LatchEvidence, LiftedStatus,
    MedhaEngine, Pitfall, ProposeInput, ProposeOutcome, RecordInput, RetractOutcome, ShowReport,
    SimulationReport, StatusLatch, ThresholdExplanation, TrajectoryEvidence, TrajectoryLesson,
};
pub use errors::MedhaError;
pub use maintenance::{
    CompactionReport, PreflightReport, SweepChange, SweepOptions, SweepReport, DEFAULT_FOLD_DAYS,
};

// Re-export underlying foundational layers
pub use medha_core as core;
pub use medha_store as store;
pub use medha_sync as sync;
