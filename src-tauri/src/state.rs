use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};

use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::db;

pub struct AppState {
    pub db: Mutex<Connection>,
    pub db_path: PathBuf,
    pub cache_dir: PathBuf,
    pub active_codex_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    /// Cancellable handle for an in-progress `codex login` / `codex login --device-auth` process.
    pub active_codex_login: Arc<AsyncMutex<Option<(String, oneshot::Sender<()>)>>>,
    pub allow_exit: AtomicBool,
    pub exiting: AtomicBool,
    pub auto_sync: Arc<crate::auto_sync::AutoSyncController>,
    /// Single-flight cancellation flag for an in-progress in-app self-update download/verify.
    pub active_update_cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    pub zotero_lock: Arc<AsyncMutex<()>>,
    pub zotero_backed_up: AtomicBool,
    pub zotero_last_snapshot_at: Mutex<Option<String>>,
}

/// Resolves the Orion Studio data directory:
/// 1. `ORION_DATA_DIR` environment variable override (when set and non-empty),
/// 2. `dirs::data_local_dir()/OrionStudio` (`%LOCALAPPDATA%\OrionStudio` on Windows).
pub fn resolve_data_dir_with_override(env_override: Option<&str>) -> Result<PathBuf> {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(raw));
    }
    Ok(dirs::data_local_dir()
        .ok_or_else(|| anyhow!("Unable to resolve local app data directory (%LOCALAPPDATA%)"))?
        .join("OrionStudio"))
}

impl AppState {
    pub fn init() -> Result<Self> {
        let env_dir = std::env::var("ORION_DATA_DIR").ok();
        let base_dir = resolve_data_dir_with_override(env_dir.as_deref())?;
        let cache_dir = base_dir.join("cache");

        std::fs::create_dir_all(&cache_dir).with_context(|| {
            format!(
                "Failed to create OrionStudio cache dir: {}",
                cache_dir.display()
            )
        })?;

        let db_path = base_dir.join("orion.db");
        let conn = Connection::open(&db_path)
            .with_context(|| format!("Failed to open SQLite database: {}", db_path.display()))?;

        db::init_db(&conn).context("Failed to initialize orion.db schema and seed data")?;

        Ok(Self {
            db: Mutex::new(conn),
            db_path,
            cache_dir,
            active_codex_runs: Arc::new(AsyncMutex::new(HashMap::new())),
            active_codex_login: Arc::new(AsyncMutex::new(None)),
            allow_exit: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            auto_sync: Arc::new(crate::auto_sync::AutoSyncController::new()),
            active_update_cancel: Arc::new(Mutex::new(None)),
            zotero_lock: Arc::new(AsyncMutex::new(())),
            zotero_backed_up: AtomicBool::new(false),
            zotero_last_snapshot_at: Mutex::new(None),
        })
    }

    pub fn lock_db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| anyhow!("Orion Studio SQLite connection mutex was poisoned"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_data_dir_override_and_fallback() {
        let overridden = resolve_data_dir_with_override(Some("  /tmp/orion-isolated  ")).unwrap();
        assert_eq!(overridden, PathBuf::from("/tmp/orion-isolated"));

        let fallback = resolve_data_dir_with_override(Some("   ")).unwrap();
        assert!(fallback.ends_with("OrionStudio"));
    }
}
