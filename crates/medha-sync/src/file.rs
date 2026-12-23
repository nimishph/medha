use crate::errors::SyncError;
use crate::merge::merge_episodes;
use crate::snapshot::{
    migrate_snapshot, serialize_snapshot, MemorySnapshotV1, CURRENT_MEMORY_SCHEMA_VERSION,
};
use crate::traits::{PullResult, PushResult, ReconcileResult, SyncPort, SyncState, SyncStatus};
use medha_store::StorePort;
use std::fs;
use std::path::{Path, PathBuf};

pub struct FileSyncAdapter {
    file_path: PathBuf,
    last_observed_content: Option<Option<String>>,
}

impl FileSyncAdapter {
    pub fn new(file_path: impl AsRef<Path>) -> Self {
        Self {
            file_path: file_path.as_ref().to_path_buf(),
            last_observed_content: None,
        }
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    fn read_raw_file(&self) -> Option<String> {
        if self.file_path.exists() {
            fs::read_to_string(&self.file_path).ok()
        } else {
            None
        }
    }

    fn atomic_write_file(&self, content: &str) -> Result<(), SyncError> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_path = self.file_path.with_extension(format!("tmp.{}", now));
        fs::write(&tmp_path, content)?;
        fs::rename(&tmp_path, &self.file_path)?;
        Ok(())
    }
}

impl SyncPort for FileSyncAdapter {
    fn name(&self) -> &str {
        "file"
    }

    fn status(&self, store: &dyn StorePort) -> Result<SyncStatus, SyncError> {
        let local_states = store.list()?;
        let local_count = local_states.len();
        let ref_str = self.file_path.to_string_lossy().to_string();

        if !self.file_path.exists() {
            return Ok(SyncStatus {
                state: SyncState::Uninitialized,
                local_count,
                remote_count: None,
                local_head: None,
                remote_head: None,
                ref_name: Some(ref_str),
                remote_url: None,
                message: Some(format!(
                    "Sync file does not exist: {}",
                    self.file_path.display()
                )),
            });
        }

        let raw = match fs::read_to_string(&self.file_path) {
            Ok(s) => s,
            Err(e) => {
                return Ok(SyncStatus {
                    state: SyncState::Diverged,
                    local_count,
                    remote_count: None,
                    local_head: None,
                    remote_head: None,
                    ref_name: Some(ref_str),
                    remote_url: None,
                    message: Some(e.to_string()),
                });
            }
        };

        let val: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(e) => {
                return Ok(SyncStatus {
                    state: SyncState::Diverged,
                    local_count,
                    remote_count: None,
                    local_head: None,
                    remote_head: None,
                    ref_name: Some(ref_str),
                    remote_url: None,
                    message: Some(e.to_string()),
                });
            }
        };

        let snapshot = match migrate_snapshot(val) {
            Ok(s) => s,
            Err(e) => {
                return Ok(SyncStatus {
                    state: SyncState::Diverged,
                    local_count,
                    remote_count: None,
                    local_head: None,
                    remote_head: None,
                    ref_name: Some(ref_str),
                    remote_url: None,
                    message: Some(e.to_string()),
                });
            }
        };

        let remote_count = snapshot.entities.len();
        let state = if local_count == remote_count {
            SyncState::Synced
        } else if local_count > remote_count {
            SyncState::Ahead
        } else {
            SyncState::Behind
        };

        Ok(SyncStatus {
            state,
            local_count,
            remote_count: Some(remote_count),
            local_head: None,
            remote_head: None,
            ref_name: Some(ref_str),
            remote_url: None,
            message: None,
        })
    }

    fn peek(&self) -> Result<Option<MemorySnapshotV1>, SyncError> {
        if !self.file_path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&self.file_path)?;
        let val: serde_json::Value = serde_json::from_str(&raw)?;
        let snapshot = migrate_snapshot(val)?;
        Ok(Some(snapshot))
    }

    fn pull(&mut self, store: &mut dyn StorePort) -> Result<PullResult, SyncError> {
        let local_states = store.list()?;
        let local_total = local_states.len();

        let raw = self.read_raw_file();
        let raw_str = match raw {
            Some(s) => s,
            None => {
                self.last_observed_content = Some(None);
                return Ok(PullResult {
                    ok: true,
                    updated: false,
                    pulled_count: 0,
                    local_total,
                    error: None,
                });
            }
        };

        let val: serde_json::Value = serde_json::from_str(&raw_str)?;
        let snapshot = migrate_snapshot(val)?;
        self.last_observed_content = Some(Some(raw_str));

        let local_episodes = store.episodes(None, None)?;

        if let Some(incoming_eps) = snapshot.episodes {
            if !incoming_eps.is_empty() {
                let merged = merge_episodes(&local_episodes, &incoming_eps);
                if merged.len() != local_episodes.len() {
                    store.replace_log(&merged)?;
                    store.rebuild()?;
                    let updated_states = store.list()?;
                    return Ok(PullResult {
                        ok: true,
                        updated: true,
                        pulled_count: incoming_eps.len(),
                        local_total: updated_states.len(),
                        error: None,
                    });
                }
            }
        }

        Ok(PullResult {
            ok: true,
            updated: false,
            pulled_count: 0,
            local_total,
            error: None,
        })
    }

    fn push(&mut self, store: &dyn StorePort, now: Option<i64>) -> Result<PushResult, SyncError> {
        // CAS check
        if let Some(ref expected) = self.last_observed_content {
            let current = self.read_raw_file();
            if &current != expected {
                return Ok(PushResult {
                    ok: false,
                    pushed_count: 0,
                    commit: None,
                    error: Some(format!(
                        "Sync file diverged: {} changed since last pull. Pull again before pushing.",
                        self.file_path.display()
                    )),
                });
            }
        }

        let local_episodes = store.episodes(None, None)?;
        // A push from a fresh process has observed nothing, so the CAS check above cannot guard
        // it. Never clobber a teammate's evidence: write the union of the file's episodes and
        // ours. An unreadable file is refused rather than overwritten.
        let remote_episodes = match self.read_raw_file() {
            None => Vec::new(),
            Some(raw) => {
                let val: serde_json::Value = serde_json::from_str(&raw)?;
                let remote = migrate_snapshot(val)?;
                match remote.episodes {
                    Some(eps) if !eps.is_empty() => eps,
                    // Entity states with no episode log (an older, state-only snapshot) cannot be
                    // merged episode by episode; overwriting them would drop a teammate's evidence.
                    _ if !remote.entities.is_empty() => {
                        return Ok(PushResult {
                            ok: false,
                            pushed_count: 0,
                            commit: None,
                            error: Some(format!(
                                "Sync file {} holds {} entity state(s) but no episode log, so a push cannot merge into it without dropping them. Move it aside (keep a copy) before pushing.",
                                self.file_path.display(),
                                remote.entities.len()
                            )),
                        });
                    }
                    _ => Vec::new(),
                }
            }
        };
        let (entities, episodes) = if remote_episodes.is_empty() {
            (store.list()?, local_episodes)
        } else {
            let merged = merge_episodes(&local_episodes, &remote_episodes);
            let mut folded: Vec<_> =
                medha_store::folding::fold_log_with_registries(&merged, Some(store.registries()))
                    .into_values()
                    .collect();
            folded.sort_by_key(|s| s.key.to_string_repr());
            (folded, merged)
        };
        let as_of = now.unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });

        let snapshot = MemorySnapshotV1 {
            schema_version: CURRENT_MEMORY_SCHEMA_VERSION,
            as_of,
            registries: Some(store.registries().clone()),
            entities: entities.clone(),
            episodes: if episodes.is_empty() {
                None
            } else {
                Some(episodes)
            },
            meta: None,
        };

        let serialized = serialize_snapshot(&snapshot)?;
        self.atomic_write_file(&serialized)?;
        self.last_observed_content = Some(Some(serialized));

        Ok(PushResult {
            ok: true,
            pushed_count: entities.len(),
            commit: None,
            error: None,
        })
    }

    fn reconcile(
        &mut self,
        store: &mut dyn StorePort,
        now: Option<i64>,
    ) -> Result<ReconcileResult, SyncError> {
        let pull_res = self.pull(store)?;
        if !pull_res.ok {
            return Ok(ReconcileResult {
                ok: false,
                pulled_count: 0,
                pushed_count: 0,
                total_count: pull_res.local_total,
                commit: None,
                error: pull_res.error,
            });
        }

        let push_res = self.push(store, now)?;
        let final_count = store.list()?.len();

        Ok(ReconcileResult {
            ok: push_res.ok,
            pulled_count: pull_res.pulled_count,
            pushed_count: push_res.pushed_count,
            total_count: final_count,
            commit: None,
            error: push_res.error,
        })
    }
}
