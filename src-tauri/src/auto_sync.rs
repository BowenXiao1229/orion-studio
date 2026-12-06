use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Notify;

use crate::db;
use crate::folder_sync::{
    self, export_local_sync_payload, resolve_data_dir_from_db_path,
    resolve_rel_path_to_local_pathbuf, sha256_bytes_hex, SyncMode,
};
use crate::state::AppState;
use crate::webdav_sync;

// ============================================================
// Constants (All strictly local settings, NEVER synced)
// ============================================================

pub const SETTING_AUTO_SYNC_DEBOUNCE_SECS: &str = "sync_auto_debounce_secs";
pub const SETTING_AUTO_SYNC_POLL_SECS: &str = "sync_auto_poll_secs";

pub const DEFAULT_AUTO_SYNC_DEBOUNCE_SECS: u64 = 120;
pub const MIN_AUTO_SYNC_DEBOUNCE_SECS: u64 = 15;
pub const MAX_AUTO_SYNC_DEBOUNCE_SECS: u64 = 900;

pub const DEFAULT_AUTO_SYNC_POLL_SECS: u64 = 300;
pub const MIN_AUTO_SYNC_POLL_SECS: u64 = 60;
pub const MAX_AUTO_SYNC_POLL_SECS: u64 = 3600;

pub const SYNC_EVENT_AUTO_STATE: &str = "sync:auto-state";
pub const SYNC_EVENT_AUTO_COMPLETED: &str = "sync:auto-completed";

pub const LOCAL_SCAN_INTERVAL_SECS: u64 = 15;
pub const FOCUS_CHECK_COOLDOWN_SECS: u64 = 60;
pub const EXIT_FLUSH_TIMEOUT_SECS: u64 = 8;

const STARTUP_GRACE_DELAY_SECS: u64 = 2;
const MAX_DIRTY_DELAY_FLOOR_SECS: u64 = 300;

// ============================================================
// Public DTOs (aligned 1:1 with frontend `src/lib/sync.ts`)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSyncRuntimeState {
    pub enabled: bool,
    pub provider: String,
    pub debounce_secs: u64,
    pub poll_interval_secs: u64,
    pub status: String,
    pub pending_changes: bool,
    pub next_push_at: Option<String>,
    pub next_poll_at: Option<String>,
    pub last_check_at: Option<String>,
    pub last_auto_sync_at: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSyncCompletedEvent {
    pub provider: String,
    pub reason: String,
    pub pulled_records: usize,
    pub pushed_records: usize,
    pub deleted_locally: usize,
    pub deleted_remotely: usize,
    pub media_uploaded: usize,
    pub media_downloaded: usize,
    pub synced_at: String,
}

// ============================================================
// Schedule Clamping & Active Config Snapshot
// ============================================================

pub fn clamp_debounce_secs(secs: u64) -> u64 {
    secs.clamp(MIN_AUTO_SYNC_DEBOUNCE_SECS, MAX_AUTO_SYNC_DEBOUNCE_SECS)
}

pub fn clamp_poll_secs(secs: u64) -> u64 {
    secs.clamp(MIN_AUTO_SYNC_POLL_SECS, MAX_AUTO_SYNC_POLL_SECS)
}

fn format_utc_iso(dt: DateTime<Utc>) -> String {
    dt.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

fn parse_bool_setting(raw: &str) -> bool {
    matches!(raw.trim().to_ascii_lowercase().as_str(), "true" | "1")
}

#[derive(Debug, Clone)]
struct ActiveSyncConfig {
    provider: String,
    configured: bool,
    enabled: bool,
    folder_path: Option<PathBuf>,
    debounce_secs: u64,
    poll_interval_secs: u64,
}

fn read_schedule_from_conn(conn: &Connection) -> (u64, u64) {
    let debounce_secs = db::get_setting(conn, SETTING_AUTO_SYNC_DEBOUNCE_SECS)
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(clamp_debounce_secs)
        .unwrap_or(DEFAULT_AUTO_SYNC_DEBOUNCE_SECS);
    let poll_interval_secs = db::get_setting(conn, SETTING_AUTO_SYNC_POLL_SECS)
        .ok()
        .flatten()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(clamp_poll_secs)
        .unwrap_or(DEFAULT_AUTO_SYNC_POLL_SECS);
    (debounce_secs, poll_interval_secs)
}

fn read_active_sync_config_from_conn(conn: &Connection) -> Result<ActiveSyncConfig> {
    let raw_provider = db::get_setting(conn, webdav_sync::SETTING_SYNC_PROVIDER)?
        .unwrap_or_default();
    let provider = webdav_sync::normalize_sync_provider(&raw_provider)
        .unwrap_or("folder")
        .to_string();
    let (debounce_secs, poll_interval_secs) = read_schedule_from_conn(conn);

    if provider == "webdav" {
        let scheme = db::get_setting(conn, webdav_sync::SETTING_WEBDAV_SCHEME)?
            .unwrap_or_else(|| "https".to_string());
        let raw_url = db::get_setting(conn, webdav_sync::SETTING_WEBDAV_URL)?
            .unwrap_or_default()
            .trim()
            .to_string();
        let username = db::get_setting(conn, webdav_sync::SETTING_WEBDAV_USERNAME)?
            .unwrap_or_default()
            .trim()
            .to_string();
        let stored_pw = db::get_setting(conn, webdav_sync::SETTING_WEBDAV_PASSWORD)?
            .unwrap_or_default();
        let password_set = !webdav_sync::deobfuscate_local_secret(&stored_pw).is_empty();
        let remote_root_ok = !raw_url.is_empty()
            && webdav_sync::normalize_webdav_endpoint(&scheme, &raw_url).is_ok();
        let configured = remote_root_ok && !username.is_empty() && password_set;
        let auto_sync = db::get_setting(conn, webdav_sync::SETTING_WEBDAV_AUTO_SYNC)?
            .map(|s| parse_bool_setting(&s))
            .unwrap_or(false);

        Ok(ActiveSyncConfig {
            provider,
            configured,
            enabled: configured && auto_sync,
            folder_path: None,
            debounce_secs,
            poll_interval_secs,
        })
    } else {
        let folder_path_str = db::get_setting(conn, folder_sync::SETTING_SYNC_FOLDER_PATH)?
            .unwrap_or_default()
            .trim()
            .to_string();
        let configured = !folder_path_str.is_empty();
        let auto_sync = db::get_setting(conn, folder_sync::SETTING_SYNC_AUTO_SYNC)?
            .map(|s| parse_bool_setting(&s))
            .unwrap_or(false);

        Ok(ActiveSyncConfig {
            provider,
            configured,
            enabled: configured && auto_sync,
            folder_path: if configured {
                Some(PathBuf::from(folder_path_str))
            } else {
                None
            },
            debounce_secs,
            poll_interval_secs,
        })
    }
}

fn read_active_sync_config_from_state(state: &AppState) -> Result<ActiveSyncConfig> {
    let conn = state.lock_db()?;
    read_active_sync_config_from_conn(&conn)
}

// ============================================================
// Deterministic Local Syncable Fingerprint (SHA-256)
// ============================================================

fn canonical_row_sort_key(table: &str, row: &serde_json::Map<String, Value>) -> String {
    let pk_col = if table == "app_settings" { "key" } else { "id" };
    row.get(pk_col)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

/// Computes a deterministic SHA-256 fingerprint over all syncable local data:
/// - Canonical JSON of `payload.tables` (sorted by table name and primary key; excludes local-only
///   tables like `journal_metrics_cache` / `zotero_pending_writes` and excluded `app_settings`)
/// - Canonical JSON of `payload.tombstones` (sorted by `(table_name, record_id, deleted_at)`)
/// - Sorted `(rel_path, size, mtime_unix_secs | "missing")` metadata for every referenced media file.
pub fn compute_local_sync_fingerprint(conn: &Connection, data_dir: &Path) -> Result<String> {
    let (mut payload, referenced_media) = export_local_sync_payload(conn, data_dir)?;

    // Ensure canonical row ordering inside every table independent of SQLite physical order
    for (table, rows) in payload.tables.iter_mut() {
        rows.sort_by(|a, b| {
            let ka = canonical_row_sort_key(table, a);
            let kb = canonical_row_sort_key(table, b);
            ka.cmp(&kb)
        });
    }

    payload.tombstones.sort_by(|a, b| {
        (
            a.table_name.as_str(),
            a.record_id.as_str(),
            a.deleted_at.as_str(),
        )
            .cmp(&(
                b.table_name.as_str(),
                b.record_id.as_str(),
                b.deleted_at.as_str(),
            ))
    });

    let mut media_meta: Vec<Value> = Vec::with_capacity(referenced_media.len());
    for rel_path in &referenced_media {
        let entry = match resolve_rel_path_to_local_pathbuf(rel_path, data_dir)
            .ok()
            .and_then(|p| fs::metadata(p).ok())
            .filter(|m| m.is_file())
        {
            Some(meta) => {
                let mtime_secs = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                json!([rel_path, meta.len(), mtime_secs])
            }
            None => json!([rel_path, "missing"]),
        };
        media_meta.push(entry);
    }

    let canonical = json!({
        "tables": payload.tables,
        "tombstones": payload.tombstones,
        "media": media_meta,
    });
    let bytes = serde_json::to_vec(&canonical)?;
    Ok(sha256_bytes_hex(&bytes))
}

// ============================================================
// Pure Testable Auto-Sync State Machine (`AutoSyncTracker`)
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoSyncAction {
    None,
    PushDirty,
    PollRemote,
}

#[derive(Debug, Default)]
pub struct AutoSyncTracker {
    pub last_checked_total_changes: Option<u64>,
    pub last_synced_fingerprint: Option<String>,
    pub last_seen_dirty_fingerprint: Option<String>,
    pub first_dirty_at: Option<DateTime<Utc>>,
    pub last_dirty_at: Option<DateTime<Utc>>,
    pub last_remote_sig_by_provider: HashMap<String, String>,
    pub last_poll_at: Option<DateTime<Utc>>,
    pub last_focus_check_at: Option<DateTime<Utc>>,
    pub last_check_at: Option<DateTime<Utc>>,
    pub last_auto_sync_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    pub is_syncing: bool,
    last_active_provider: Option<String>,
    backoff_until: Option<DateTime<Utc>>,
    consecutive_errors: u32,
}

impl AutoSyncTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_dirty(&self) -> bool {
        self.first_dirty_at.is_some() && self.last_dirty_at.is_some()
    }

    /// Computes when the pending local push becomes due:
    /// `min(last_dirty_at + debounce_secs, first_dirty_at + max(debounce_secs * 2, 300))`.
    pub fn next_push_at(&self, debounce_secs: u64) -> Option<DateTime<Utc>> {
        let first = self.first_dirty_at?;
        let last = self.last_dirty_at?;
        let max_delay_secs = debounce_secs
            .saturating_mul(2)
            .max(MAX_DIRTY_DELAY_FLOOR_SECS);
        let quiet_due = last + chrono::Duration::seconds(debounce_secs as i64);
        let cap_due = first + chrono::Duration::seconds(max_delay_secs as i64);
        let due = quiet_due.min(cap_due);
        if let Some(backoff) = self.backoff_until {
            Some(due.max(backoff))
        } else {
            Some(due)
        }
    }

    /// Records an observed local syncable fingerprint and SQLite `total_changes()` counter.
    ///
    /// Returns `true` if observable dirty state or scheduled push timing changed.
    pub fn observe_local_fingerprint(
        &mut self,
        fingerprint: String,
        total_changes: u64,
        now: DateTime<Utc>,
    ) -> bool {
        self.last_checked_total_changes = Some(total_changes);
        self.last_check_at = Some(now);

        match self.last_synced_fingerprint.as_deref() {
            None => {
                // Establish initial baseline without flagging dirty
                self.last_synced_fingerprint = Some(fingerprint);
                self.last_seen_dirty_fingerprint = None;
                self.first_dirty_at = None;
                self.last_dirty_at = None;
                false
            }
            Some(synced) if synced == fingerprint => {
                let was_dirty = self.is_dirty();
                self.last_seen_dirty_fingerprint = None;
                self.first_dirty_at = None;
                self.last_dirty_at = None;
                was_dirty
            }
            Some(_) => {
                if self.first_dirty_at.is_none() {
                    self.first_dirty_at = Some(now);
                    self.last_dirty_at = Some(now);
                    self.last_seen_dirty_fingerprint = Some(fingerprint);
                    true
                } else if self.last_seen_dirty_fingerprint.as_deref() != Some(fingerprint.as_str())
                {
                    // Coalesce burst edits: keep `first_dirty_at` for max-delay cap, reset quiet timer
                    self.last_dirty_at = Some(now);
                    self.last_seen_dirty_fingerprint = Some(fingerprint);
                    true
                } else {
                    // Same dirty fingerprint (e.g., unrelated local cache write bumped total_changes):
                    // preserve existing debounce window without unfairly postponing push.
                    false
                }
            }
        }
    }

    /// Evaluates what background action is due right now:
    /// - `PushDirty` when dirty AND (`now - last_dirty_at >= debounce_secs` OR
    ///   `now - first_dirty_at >= max(debounce_secs * 2, 300)`)
    /// - `PollRemote` when not dirty AND (`last_poll_at` is `None` OR `now - last_poll_at >= poll_secs`)
    /// - `None` otherwise (or while syncing / inside error backoff).
    pub fn evaluate_action(
        &self,
        now: DateTime<Utc>,
        debounce_secs: u64,
        poll_secs: u64,
    ) -> AutoSyncAction {
        if self.is_syncing {
            return AutoSyncAction::None;
        }
        if let Some(until) = self.backoff_until {
            if now < until {
                return AutoSyncAction::None;
            }
        }

        if let (Some(first), Some(last)) = (self.first_dirty_at, self.last_dirty_at) {
            let max_delay_secs = debounce_secs
                .saturating_mul(2)
                .max(MAX_DIRTY_DELAY_FLOOR_SECS);
            let since_last = now.signed_duration_since(last);
            let since_first = now.signed_duration_since(first);
            if since_last >= chrono::Duration::seconds(debounce_secs as i64)
                || since_first >= chrono::Duration::seconds(max_delay_secs as i64)
            {
                return AutoSyncAction::PushDirty;
            }
            return AutoSyncAction::None;
        }

        let poll_due = match self.last_poll_at {
            None => true,
            Some(last_poll) => {
                now.signed_duration_since(last_poll) >= chrono::Duration::seconds(poll_secs as i64)
            }
        };
        if poll_due {
            AutoSyncAction::PollRemote
        } else {
            AutoSyncAction::None
        }
    }

    /// Marks local state as freshly synced (from either manual sync or background auto-sync).
    /// Immediately clears any pending debounce timers and records the latest remote signature so
    /// post-sync metadata writes never cause a self-trigger loop.
    pub fn mark_synced(
        &mut self,
        provider: &str,
        fingerprint: String,
        total_changes: u64,
        remote_sig: Option<String>,
        now: DateTime<Utc>,
        is_auto_sync: bool,
    ) {
        self.last_checked_total_changes = Some(total_changes);
        self.last_synced_fingerprint = Some(fingerprint);
        self.last_seen_dirty_fingerprint = None;
        self.first_dirty_at = None;
        self.last_dirty_at = None;
        if let Some(sig) = remote_sig
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            self.last_remote_sig_by_provider
                .insert(provider.to_string(), sig);
        }
        self.last_poll_at = Some(now);
        self.last_check_at = Some(now);
        if is_auto_sync {
            self.last_auto_sync_at = Some(now);
        }
        self.last_error = None;
        self.backoff_until = None;
        self.consecutive_errors = 0;
        self.is_syncing = false;
    }

    /// Compares a lightweight remote `manifest.json` signature against the last known signature
    /// for `provider`. Returns `true` ONLY when remote has a new/updated package requiring a full
    /// `SmartMerge`.
    pub fn observe_remote_signature(
        &mut self,
        provider: &str,
        remote_sig: Option<String>,
        now: DateTime<Utc>,
    ) -> bool {
        self.last_poll_at = Some(now);
        self.last_check_at = Some(now);

        let normalized = remote_sig
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let should_sync = match (self.last_remote_sig_by_provider.get(provider), normalized) {
            (None, None) => false,
            (None, Some(_)) => true,
            (Some(prev), Some(curr)) if prev == &curr => false,
            (Some(_), Some(_)) => true,
            // Do not trigger destructive pull if remote manifest disappeared transiently (e.g., unmounted drive)
            (Some(_), None) => false,
        };

        if !should_sync && !self.is_dirty() {
            self.last_error = None;
            self.backoff_until = None;
            self.consecutive_errors = 0;
        }

        should_sync
    }

    pub fn should_run_focus_check(&self, now: DateTime<Utc>) -> bool {
        if self.is_syncing {
            return false;
        }
        if let Some(until) = self.backoff_until {
            if now < until {
                return false;
            }
        }
        match self.last_focus_check_at {
            None => true,
            Some(last) => {
                now.signed_duration_since(last)
                    >= chrono::Duration::seconds(FOCUS_CHECK_COOLDOWN_SECS as i64)
            }
        }
    }

    pub fn record_error(&mut self, err: String, now: DateTime<Utc>, is_poll: bool) {
        self.is_syncing = false;
        self.last_check_at = Some(now);
        if is_poll {
            self.last_poll_at = Some(now);
        }
        self.last_error = Some(err);
        let shift = self.consecutive_errors.min(3);
        let backoff_secs = (60u64 << shift).min(300);
        self.consecutive_errors = self.consecutive_errors.saturating_add(1);
        self.backoff_until = Some(now + chrono::Duration::seconds(backoff_secs as i64));
    }

    pub fn handle_config_change(&mut self, provider: &str, enabled: bool) {
        let provider_changed = self
            .last_active_provider
            .as_deref()
            .map(|prev| prev != provider)
            .unwrap_or(false);
        self.last_active_provider = Some(provider.to_string());
        self.backoff_until = None;
        self.consecutive_errors = 0;
        if !enabled || provider_changed {
            self.last_error = None;
        }
        if provider_changed {
            self.last_poll_at = None;
        }
    }

    fn build_runtime_state(&self, config: &ActiveSyncConfig) -> AutoSyncRuntimeState {
        if !config.enabled {
            return AutoSyncRuntimeState {
                enabled: false,
                provider: config.provider.clone(),
                debounce_secs: config.debounce_secs,
                poll_interval_secs: config.poll_interval_secs,
                status: if self.is_syncing {
                    "syncing".to_string()
                } else {
                    "disabled".to_string()
                },
                pending_changes: false,
                next_push_at: None,
                next_poll_at: None,
                last_check_at: self.last_check_at.map(format_utc_iso),
                last_auto_sync_at: self.last_auto_sync_at.map(format_utc_iso),
                last_error: None,
            };
        }

        let pending_changes = self.is_dirty();
        let status = if self.is_syncing {
            "syncing"
        } else if self.last_error.is_some() {
            "error"
        } else if pending_changes {
            "pending_push"
        } else {
            "idle"
        };

        let next_push_at = if pending_changes && !self.is_syncing {
            self.next_push_at(config.debounce_secs).map(format_utc_iso)
        } else {
            None
        };

        let next_poll_at = if !self.is_syncing {
            self.last_poll_at.map(|last| {
                format_utc_iso(last + chrono::Duration::seconds(config.poll_interval_secs as i64))
            })
        } else {
            None
        };

        AutoSyncRuntimeState {
            enabled: true,
            provider: config.provider.clone(),
            debounce_secs: config.debounce_secs,
            poll_interval_secs: config.poll_interval_secs,
            status: status.to_string(),
            pending_changes,
            next_push_at,
            next_poll_at,
            last_check_at: self.last_check_at.map(format_utc_iso),
            last_auto_sync_at: self.last_auto_sync_at.map(format_utc_iso),
            last_error: self.last_error.clone(),
        }
    }
}

// ============================================================
// Thread-Safe Controller Managed in `AppState`
// ============================================================

pub struct AutoSyncController {
    tracker: Mutex<AutoSyncTracker>,
    wake_notify: Notify,
    config_changed: AtomicBool,
    focus_check_requested: AtomicBool,
    scheduler_started: AtomicBool,
}

impl Default for AutoSyncController {
    fn default() -> Self {
        Self::new()
    }
}

impl AutoSyncController {
    pub fn new() -> Self {
        Self {
            tracker: Mutex::new(AutoSyncTracker::new()),
            wake_notify: Notify::new(),
            config_changed: AtomicBool::new(false),
            focus_check_requested: AtomicBool::new(false),
            scheduler_started: AtomicBool::new(false),
        }
    }

    pub fn notify_config_changed(&self) {
        self.config_changed.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
    }

    pub fn notify_window_focused(&self) {
        self.focus_check_requested.store(true, Ordering::SeqCst);
        self.wake_notify.notify_one();
    }

    fn is_syncing(&self) -> bool {
        self.tracker
            .lock()
            .map(|t| t.is_syncing)
            .unwrap_or(false)
    }

    /// Snapshots local syncable fingerprint and `total_changes()` right after a completed sync
    /// (manual or automatic) so pending debounce clears immediately and metadata writes never
    /// trigger a follow-up self-sync loop.
    pub fn record_sync_completed_from_state(&self, state: &AppState, remote_sig: Option<String>) {
        let data_dir = resolve_data_dir_from_db_path(&state.db_path);
        // Short DB lock ONLY — dropped before acquiring tracker lock!
        let snapshot = {
            let Ok(conn) = state.lock_db() else {
                return;
            };
            let provider = db::get_setting(&conn, webdav_sync::SETTING_SYNC_PROVIDER)
                .ok()
                .flatten()
                .and_then(|raw| webdav_sync::normalize_sync_provider(&raw).ok())
                .unwrap_or("folder")
                .to_string();
            let total_changes = conn.total_changes();
            let fp = compute_local_sync_fingerprint(&conn, &data_dir).ok();
            (provider, total_changes, fp)
        };

        let (provider, total_changes, maybe_fp) = snapshot;
        if let Some(fp) = maybe_fp {
            if let Ok(mut tracker) = self.tracker.lock() {
                tracker.mark_synced(&provider, fp, total_changes, remote_sig, Utc::now(), false);
            }
        }
    }

    pub fn get_runtime_state(&self, state: &AppState) -> Result<AutoSyncRuntimeState> {
        // Short DB lock dropped BEFORE locking tracker
        let config = read_active_sync_config_from_state(state)?;
        let tracker = self
            .tracker
            .lock()
            .map_err(|_| anyhow!("AutoSyncTracker mutex was poisoned"))?;
        Ok(tracker.build_runtime_state(&config))
    }

    pub fn set_schedule(
        &self,
        state: &AppState,
        debounce_secs: u64,
        poll_interval_secs: u64,
    ) -> Result<AutoSyncRuntimeState> {
        let clamped_debounce = clamp_debounce_secs(debounce_secs);
        let clamped_poll = clamp_poll_secs(poll_interval_secs);

        // Short DB lock dropped BEFORE notifying scheduler / reading runtime state
        {
            let conn = state.lock_db()?;
            db::set_setting(
                &conn,
                SETTING_AUTO_SYNC_DEBOUNCE_SECS,
                &clamped_debounce.to_string(),
            )?;
            db::set_setting(
                &conn,
                SETTING_AUTO_SYNC_POLL_SECS,
                &clamped_poll.to_string(),
            )?;
        }

        self.notify_config_changed();
        self.get_runtime_state(state)
    }

    pub(crate) fn emit_runtime_state(&self, app: &AppHandle, state: &AppState) -> Result<()> {
        let runtime = self.get_runtime_state(state)?;
        let _ = app.emit(SYNC_EVENT_AUTO_STATE, &runtime);
        Ok(())
    }
}

// ============================================================
// Background Scheduler, Tray Trigger & Bounded Flush-on-Quit
// ============================================================

struct LocalScanOutcome {
    config: ActiveSyncConfig,
    state_changed: bool,
}

fn scan_local_state_short_lock(
    state: &AppState,
    controller: &AutoSyncController,
    was_config_changed: bool,
) -> Result<LocalScanOutcome> {
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);

    // 1. Read fast-gate watermark from tracker without holding DB lock
    let (has_baseline, last_checked_tc) = {
        let tr = controller
            .tracker
            .lock()
            .map_err(|_| anyhow!("AutoSyncTracker mutex was poisoned"))?;
        (
            tr.last_synced_fingerprint.is_some(),
            tr.last_checked_total_changes,
        )
    };

    // 2. Acquire short DB lock: check active config & fast `total_changes()` gate
    let (config, current_tc, maybe_fp) = {
        let conn = state.lock_db()?;
        let cfg = read_active_sync_config_from_conn(&conn)?;
        let tc = conn.total_changes();
        let need_fingerprint = !has_baseline || (cfg.enabled && last_checked_tc != Some(tc));
        let fp = if need_fingerprint {
            Some(compute_local_sync_fingerprint(&conn, &data_dir)?)
        } else {
            None
        };
        (cfg, tc, fp)
    };

    // 3. Update tracker without holding DB lock
    let mut state_changed = false;
    {
        let mut tr = controller
            .tracker
            .lock()
            .map_err(|_| anyhow!("AutoSyncTracker mutex was poisoned"))?;

        let provider_changed = tr
            .last_active_provider
            .as_deref()
            .map(|p| p != config.provider.as_str())
            .unwrap_or(false);
        if was_config_changed || provider_changed {
            tr.handle_config_change(&config.provider, config.enabled);
            state_changed = true;
        }

        if let Some(fp) = maybe_fp {
            if tr.observe_local_fingerprint(fp, current_tc, Utc::now()) {
                state_changed = true;
            }
        }
    }

    Ok(LocalScanOutcome {
        config,
        state_changed,
    })
}

async fn execute_background_sync(
    app: &AppHandle,
    state: &AppState,
    provider: &str,
    reason: &str,
) -> Result<Option<AutoSyncCompletedEvent>> {
    if reason != "exit_flush" && state.exiting.load(Ordering::SeqCst) {
        return Ok(None);
    }

    {
        if let Ok(mut tr) = state.auto_sync.tracker.lock() {
            tr.is_syncing = true;
        }
    }
    let _ = state.auto_sync.emit_runtime_state(app, state);

    let outcome: Result<AutoSyncCompletedEvent> = if provider == "webdav" {
        webdav_sync::sync_webdav_now(app, state, SyncMode::SmartMerge)
            .await
            .map(|res| AutoSyncCompletedEvent {
                provider: "webdav".to_string(),
                reason: reason.to_string(),
                pulled_records: res.pulled_records,
                pushed_records: res.pushed_records,
                deleted_locally: res.deleted_locally,
                deleted_remotely: res.deleted_remotely,
                media_uploaded: res.media_uploaded,
                media_downloaded: res.media_downloaded,
                synced_at: res.synced_at,
            })
    } else {
        folder_sync::sync_now(app, state, SyncMode::SmartMerge)
            .await
            .map(|res| AutoSyncCompletedEvent {
                provider: "folder".to_string(),
                reason: reason.to_string(),
                pulled_records: res.pulled_records,
                pushed_records: res.pushed_records,
                deleted_locally: res.deleted_locally,
                deleted_remotely: res.deleted_remotely,
                media_uploaded: res.media_uploaded,
                media_downloaded: res.media_downloaded,
                synced_at: res.synced_at,
            })
    };

    match outcome {
        Ok(event) => {
            if let Ok(mut tr) = state.auto_sync.tracker.lock() {
                tr.is_syncing = false;
                tr.last_auto_sync_at = Some(Utc::now());
                tr.last_error = None;
                tr.backoff_until = None;
                tr.consecutive_errors = 0;
            }
            let _ = app.emit(SYNC_EVENT_AUTO_COMPLETED, &event);
            let _ = state.auto_sync.emit_runtime_state(app, state);
            Ok(Some(event))
        }
        Err(err) => {
            if let Ok(mut tr) = state.auto_sync.tracker.lock() {
                tr.record_error(err.to_string(), Utc::now(), false);
            }
            let _ = state.auto_sync.emit_runtime_state(app, state);
            Err(err)
        }
    }
}

async fn poll_remote_and_sync_if_needed(
    app: &AppHandle,
    state: &AppState,
    config: &ActiveSyncConfig,
    reason: &str,
) {
    if state.exiting.load(Ordering::SeqCst) {
        return;
    }

    let sig_result: Result<Option<String>> = if config.provider == "webdav" {
        webdav_sync::fetch_remote_manifest_signature(state).await
    } else {
        match config.folder_path.as_ref() {
            Some(dir) => Ok(folder_sync::read_local_manifest_signature(dir)),
            None => Ok(None),
        }
    };

    match sig_result {
        Ok(remote_sig) => {
            let should_sync = {
                let Ok(mut tr) = state.auto_sync.tracker.lock() else {
                    return;
                };
                tr.observe_remote_signature(&config.provider, remote_sig, Utc::now())
            };

            if should_sync {
                let _ = execute_background_sync(app, state, &config.provider, reason).await;
            } else {
                let _ = state.auto_sync.emit_runtime_state(app, state);
            }
        }
        Err(err) => {
            if let Ok(mut tr) = state.auto_sync.tracker.lock() {
                tr.record_error(err.to_string(), Utc::now(), true);
            }
            let _ = state.auto_sync.emit_runtime_state(app, state);
        }
    }
}

/// Starts the single-instance background auto-sync scheduler task for Orion Studio.
///
/// Behavior:
/// 1. Waits 2s after startup, initializes the baseline local syncable fingerprint, and runs an
///    initial startup `SmartMerge` when configured and auto-sync is enabled.
/// 2. Wakes every 15s (or immediately on config/focus `Notify`) to run a cheap SQLite
///    `total_changes()` gate -> local fingerprint diff -> debounced push (`PushDirty`) or
///    lightweight `manifest.json`-only remote poll (`PollRemote` / `focus_check`).
/// 3. Never holds `state.lock_db()` across any `.await` point.
pub fn start_background_scheduler(app: AppHandle) {
    let Some(initial_state) = app.try_state::<AppState>() else {
        return;
    };
    if initial_state
        .auto_sync
        .scheduler_started
        .swap(true, Ordering::SeqCst)
    {
        return;
    }

    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(STARTUP_GRACE_DELAY_SECS)).await;

        let Some(state) = app.try_state::<AppState>() else {
            return;
        };
        if state.exiting.load(Ordering::SeqCst) {
            return;
        }

        // Establish baseline fingerprint & run startup SmartMerge if enabled
        if let Ok(scan) = scan_local_state_short_lock(&state, &state.auto_sync, true) {
            let _ = state.auto_sync.emit_runtime_state(&app, &state);
            if scan.config.enabled && !state.exiting.load(Ordering::SeqCst) {
                let _ =
                    execute_background_sync(&app, &state, &scan.config.provider, "startup").await;
            }
        }

        loop {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(LOCAL_SCAN_INTERVAL_SECS)) => {}
                _ = state.auto_sync.wake_notify.notified() => {}
            }

            if state.exiting.load(Ordering::SeqCst) {
                break;
            }

            let was_config_changed = state
                .auto_sync
                .config_changed
                .swap(false, Ordering::SeqCst);
            let was_focus_requested = state
                .auto_sync
                .focus_check_requested
                .swap(false, Ordering::SeqCst);

            let scan =
                match scan_local_state_short_lock(&state, &state.auto_sync, was_config_changed) {
                    Ok(s) => s,
                    Err(_) => continue,
                };

            let config = scan.config;

            if !config.enabled {
                if scan.state_changed || was_config_changed {
                    let _ = state.auto_sync.emit_runtime_state(&app, &state);
                }
                continue;
            }

            if scan.state_changed || was_config_changed {
                let _ = state.auto_sync.emit_runtime_state(&app, &state);
            }

            let now = Utc::now();
            let action = {
                let Ok(tr) = state.auto_sync.tracker.lock() else {
                    continue;
                };
                tr.evaluate_action(now, config.debounce_secs, config.poll_interval_secs)
            };

            match action {
                AutoSyncAction::PushDirty => {
                    let _ = execute_background_sync(
                        &app,
                        &state,
                        &config.provider,
                        "debounced_push",
                    )
                    .await;
                }
                AutoSyncAction::PollRemote => {
                    poll_remote_and_sync_if_needed(&app, &state, &config, "remote_poll").await;
                }
                AutoSyncAction::None => {
                    if was_focus_requested {
                        let allow_focus = {
                            let Ok(mut tr) = state.auto_sync.tracker.lock() else {
                                continue;
                            };
                            if tr.should_run_focus_check(now) {
                                tr.last_focus_check_at = Some(now);
                                true
                            } else {
                                false
                            }
                        };
                        if allow_focus {
                            poll_remote_and_sync_if_needed(&app, &state, &config, "focus_check")
                                .await;
                        }
                    }
                }
            }
        }
    });
}

/// Testable pre-exit flush helper: inspects local syncable fingerprint under a short DB lock
/// (dropped before `.await`) and invokes `sync_fn` ONLY when `enabled` is true AND local changes
/// are dirty relative to the last synced fingerprint.
pub(crate) async fn flush_if_dirty_with<F, Fut>(
    enabled: bool,
    tracker: &Mutex<AutoSyncTracker>,
    db_mutex: &Mutex<Connection>,
    data_dir: &Path,
    sync_fn: F,
) -> Result<bool>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    if !enabled {
        return Ok(false);
    }

    // Short DB lock ONLY — dropped before tracker lock and before `.await`
    let (fp, tc) = {
        let conn = db_mutex
            .lock()
            .map_err(|_| anyhow!("Orion Studio SQLite connection mutex was poisoned"))?;
        let tc = conn.total_changes();
        let fp = compute_local_sync_fingerprint(&conn, data_dir)?;
        (fp, tc)
    };

    let needs_flush = {
        let mut tr = tracker
            .lock()
            .map_err(|_| anyhow!("AutoSyncTracker mutex was poisoned"))?;
        let _ = tr.observe_local_fingerprint(fp, tc, Utc::now());
        tr.is_dirty()
    };

    if !needs_flush {
        return Ok(false);
    }

    sync_fn().await?;
    Ok(true)
}

async fn flush_dirty_before_exit(app: &AppHandle, state: &AppState) -> Result<bool> {
    // If another sync is currently in-flight, wait briefly for it to complete cleanly
    // (bounded by the caller's EXIT_FLUSH_TIMEOUT_SECS) before checking dirty state.
    if state.auto_sync.is_syncing() {
        let _ = folder_sync::sync_operation_lock().lock().await;
    }

    let config = read_active_sync_config_from_state(state)?;
    let data_dir = resolve_data_dir_from_db_path(&state.db_path);
    let provider = config.provider.clone();

    flush_if_dirty_with(
        config.enabled,
        &state.auto_sync.tracker,
        &state.db,
        &data_dir,
        || async move {
            let _ = execute_background_sync(app, state, &provider, "exit_flush").await?;
            Ok(())
        },
    )
    .await
}

/// Gracefully flushes dirty local syncable changes (bounded by `EXIT_FLUSH_TIMEOUT_SECS = 8`s)
/// before tearing down the tray icon and exiting the application.
///
/// Safe to invoke from any UI/menu/window-close/macOS-Quit path: uses an atomic re-entry guard
/// on `state.exiting`, sets `state.allow_exit = true`, and hides the `"main"` window immediately.
pub fn flush_and_exit(app: AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        crate::tray::cleanup_tray(&app);
        app.exit(0);
        return;
    };

    if state.exiting.swap(true, Ordering::SeqCst) {
        return;
    }
    state.allow_exit.store(true, Ordering::SeqCst);

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }

    // Wake background scheduler so its loop terminates cleanly
    state.auto_sync.wake_notify.notify_waiters();

    let app_for_task = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(st) = app_for_task.try_state::<AppState>() {
            let _ = tokio::time::timeout(
                Duration::from_secs(EXIT_FLUSH_TIMEOUT_SECS),
                flush_dirty_before_exit(&app_for_task, &st),
            )
            .await;
        }
        crate::tray::cleanup_tray(&app_for_task);
        app_for_task.exit(0);
    });
}

/// Spawns an asynchronous `SmartMerge` for the currently active sync provider if configured
/// (used by the Windows/macOS system tray menu "Sync Now" item).
pub fn trigger_tray_sync_now(app: AppHandle) {
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(state) = app_clone.try_state::<AppState>() else {
            return;
        };
        if state.exiting.load(Ordering::SeqCst) || state.auto_sync.is_syncing() {
            return;
        }
        let config = match read_active_sync_config_from_state(&state) {
            Ok(c) => c,
            Err(_) => return,
        };
        if !config.configured {
            let _ = state.auto_sync.emit_runtime_state(&app_clone, &state);
            return;
        }
        let _ = execute_background_sync(&app_clone, &state, &config.provider, "tray_manual").await;
    });
}

// ============================================================
// Comprehensive Unit & Integration Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    use rusqlite::params;
    use uuid::Uuid;

    use crate::folder_sync::{
        build_manifest_signature, ensure_sync_tombstones_table, is_setting_excluded_from_sync,
        read_local_manifest_signature, FolderMediaEntry, FolderSyncManifest,
        FOLDER_SYNC_SCHEMA_VERSION, SYNC_DATA_FILE_NAME, SYNC_MANIFEST_FILE_NAME,
    };

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orion_auto_sync_test_{tag}_{}",
                Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn setup_test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        ensure_sync_tombstones_table(&conn).unwrap();
        let _ = conn.execute(
            "ALTER TABLE lab_daily_notes ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'",
            [],
        );
        conn
    }

    #[test]
    fn local_sync_fingerprint_detects_business_writes_and_ignores_local_caches() {
        let tmp = TestTempDir::new("fingerprint");
        let data_dir = tmp.path();
        let conn = setup_test_db();

        let fp0 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        let tc0 = conn.total_changes();

        // Write to local-only cache tables & excluded machine-local settings
        conn.execute(
            "INSERT INTO journal_metrics_cache (venue_key, canonical_name, updated_at)
             VALUES ('nature', 'Nature', '2026-12-04T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO zotero_pending_writes (id, write_type, target_item_key, payload_json, created_at)
             VALUES ('pw-1', 'annotation', 'ITEM01', '{}', '2026-12-04T00:00:00Z')",
            [],
        )
        .unwrap();
        db::set_setting(&conn, SETTING_AUTO_SYNC_DEBOUNCE_SECS, "60").unwrap();
        db::set_setting(&conn, SETTING_AUTO_SYNC_POLL_SECS, "180").unwrap();
        db::set_setting(&conn, "sync_last_check_at", "2026-12-04T00:00:00Z").unwrap();
        db::set_setting(&conn, folder_sync::SETTING_SYNC_LAST_SYNC_AT, "2026-12-04T00:00:00Z")
            .unwrap();
        db::set_setting(&conn, "custom_api_key", "sk-local-secret-only").unwrap();
        db::set_setting(&conn, "zotero_dir", r"D:\Local\Zotero").unwrap();

        // total_changes MUST have incremented, yet fingerprint MUST remain identical!
        assert!(conn.total_changes() > tc0);
        let fp_after_local_caches = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_eq!(fp0, fp_after_local_caches);

        // Business write to `ideas` MUST change fingerprint
        conn.execute(
            "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
             VALUES ('idea-1', 'Initial Idea', 'Body', 'inbox', '', '[]', '', 'medium', '', '', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z')",
            [],
        )
        .unwrap();
        let fp_after_idea = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_after_idea, fp0);

        // Updating business row MUST change fingerprint again
        conn.execute(
            "UPDATE ideas SET title = 'Refined Idea', updated_at = '2026-12-04T00:01:00Z' WHERE id = 'idea-1'",
            [],
        )
        .unwrap();
        let fp_after_update = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_after_update, fp_after_idea);

        // Referenced media transition (missing -> present -> resized) MUST change fingerprint
        let media_path = data_dir.join("media").join("lab_notes").join("gel_01.png");
        let images_json = serde_json::json!([
            {
                "id": "img-1",
                "path": media_path.to_string_lossy(),
                "caption": "Gel",
                "createdAt": "2026-12-04T00:02:00Z"
            }
        ])
        .to_string();
        conn.execute(
            "INSERT INTO lab_daily_notes (id, date, content, mentions_json, research_line, mood_tag, images_json, created_at, updated_at)
             VALUES ('note-1', '2026-12-04', 'WB result', '[]', '', '', ?1, '2026-12-04T00:02:00Z', '2026-12-04T00:02:00Z')",
            params![images_json],
        )
        .unwrap();
        let fp_media_missing = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_media_missing, fp_after_update);

        fs::create_dir_all(media_path.parent().unwrap()).unwrap();
        fs::write(&media_path, b"\x89PNG-short").unwrap();
        let fp_media_present = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_media_present, fp_media_missing);

        fs::write(&media_path, b"\x89PNG-much-longer-updated-image-payload").unwrap();
        let fp_media_modified = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_media_modified, fp_media_present);

        // Adding a sync tombstone MUST change fingerprint
        conn.execute(
            "INSERT INTO sync_tombstones (table_name, record_id, deleted_at)
             VALUES ('ideas', 'idea-old', '2026-12-04T00:03:00Z')",
            [],
        )
        .unwrap();
        let fp_after_tombstone = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp_after_tombstone, fp_media_modified);
    }

    #[test]
    fn debounce_tracker_coalesces_bursts_caps_max_delay_and_clears_on_manual_sync() {
        let mut tracker = AutoSyncTracker::new();
        let t0 = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let debounce = 120u64;
        let poll = 300u64;

        // Baseline init + initial sync establishes clean state & last_poll_at
        assert!(!tracker.observe_local_fingerprint("fp0".to_string(), 10, t0));
        tracker.mark_synced(
            "folder",
            "fp0".to_string(),
            10,
            Some("sig0".to_string()),
            t0,
            false,
        );
        assert!(!tracker.is_dirty());
        assert_eq!(
            tracker.evaluate_action(t0 + chrono::Duration::seconds(30), debounce, poll),
            AutoSyncAction::None
        );

        // Rapid burst of edits coalesces and caps at max(debounce*2, 300) = 300s from first edit
        let t_edit1 = t0 + chrono::Duration::seconds(10);
        assert!(tracker.observe_local_fingerprint("fp1".to_string(), 11, t_edit1));
        assert!(tracker.is_dirty());
        assert_eq!(tracker.first_dirty_at, Some(t_edit1));
        assert_eq!(tracker.last_dirty_at, Some(t_edit1));

        // 60s later: still within 120s debounce
        assert_eq!(
            tracker.evaluate_action(t_edit1 + chrono::Duration::seconds(60), debounce, poll),
            AutoSyncAction::None
        );

        // Edit 2 at +90s resets quiet timer but preserves first_dirty_at
        let t_edit2 = t_edit1 + chrono::Duration::seconds(90);
        assert!(tracker.observe_local_fingerprint("fp2".to_string(), 12, t_edit2));
        assert_eq!(tracker.first_dirty_at, Some(t_edit1));
        assert_eq!(tracker.last_dirty_at, Some(t_edit2));

        // Edit 3 at +200s resets quiet timer again
        let t_edit3 = t_edit1 + chrono::Duration::seconds(200);
        assert!(tracker.observe_local_fingerprint("fp3".to_string(), 13, t_edit3));
        assert_eq!(tracker.first_dirty_at, Some(t_edit1));
        assert_eq!(tracker.last_dirty_at, Some(t_edit3));

        // Unrelated cache write (same dirty fingerprint "fp3") MUST NOT shift last_dirty_at
        assert!(!tracker.observe_local_fingerprint(
            "fp3".to_string(),
            99,
            t_edit1 + chrono::Duration::seconds(250)
        ));
        assert_eq!(tracker.last_dirty_at, Some(t_edit3));

        // At +290s (90s since edit3 < 120s, 290s since edit1 < 300s): still None
        assert_eq!(
            tracker.evaluate_action(t_edit1 + chrono::Duration::seconds(290), debounce, poll),
            AutoSyncAction::None
        );
        // At +300s (100s since edit3 < 120s, BUT 300s since edit1 >= max(240, 300)): PushDirty!
        assert_eq!(
            tracker.evaluate_action(t_edit1 + chrono::Duration::seconds(300), debounce, poll),
            AutoSyncAction::PushDirty
        );

        // Normal quiet-period debounce (single edit -> PushDirty right at +120s)
        let t1 = t_edit1 + chrono::Duration::seconds(310);
        tracker.mark_synced(
            "folder",
            "fp3".to_string(),
            100,
            Some("sig1".to_string()),
            t1,
            true,
        );
        assert!(!tracker.is_dirty());
        let t_single = t1 + chrono::Duration::seconds(5);
        assert!(tracker.observe_local_fingerprint("fp4".to_string(), 101, t_single));
        assert_eq!(
            tracker.evaluate_action(t_single + chrono::Duration::seconds(119), debounce, poll),
            AutoSyncAction::None
        );
        assert_eq!(
            tracker.evaluate_action(t_single + chrono::Duration::seconds(120), debounce, poll),
            AutoSyncAction::PushDirty
        );

        // Manual sync clears pending debounce immediately and prevents self-trigger
        let t_manual = t_single + chrono::Duration::seconds(40);
        tracker.mark_synced(
            "folder",
            "fp4".to_string(),
            105,
            Some("sig2".to_string()),
            t_manual,
            false,
        );
        assert!(!tracker.is_dirty());
        assert!(tracker.first_dirty_at.is_none());
        assert!(tracker.last_dirty_at.is_none());
        assert_eq!(
            tracker.evaluate_action(t_manual + chrono::Duration::seconds(10), debounce, poll),
            AutoSyncAction::None
        );

        // Clean state triggers PollRemote once poll_secs has elapsed
        assert_eq!(
            tracker.evaluate_action(t_manual + chrono::Duration::seconds(299), debounce, poll),
            AutoSyncAction::None
        );
        assert_eq!(
            tracker.evaluate_action(t_manual + chrono::Duration::seconds(300), debounce, poll),
            AutoSyncAction::PollRemote
        );
    }

    #[test]
    fn remote_manifest_signature_skips_unchanged_and_detects_updates() {
        let tmp = TestTempDir::new("remote_sig");
        let sync_dir = tmp.path();
        let t0 = DateTime::parse_from_rfc3339("2026-12-04T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        // Empty folder has no manifest signature
        assert_eq!(read_local_manifest_signature(sync_dir), None);

        // Invalid/empty data_sha256 is rejected
        let empty_sha_mf = FolderSyncManifest {
            schema_version: FOLDER_SYNC_SCHEMA_VERSION,
            updated_at: "2026-12-04T12:00:00Z".to_string(),
            last_device_id: "dev-a".to_string(),
            last_device_name: "WinPC".to_string(),
            last_device_os: "Windows".to_string(),
            data_file: SYNC_DATA_FILE_NAME.to_string(),
            data_sha256: "   ".to_string(),
            total_records: 1,
            media: BTreeMap::new(),
        };
        fs::write(
            sync_dir.join(SYNC_MANIFEST_FILE_NAME),
            serde_json::to_vec(&empty_sha_mf).unwrap(),
        )
        .unwrap();
        assert_eq!(read_local_manifest_signature(sync_dir), None);

        // Valid manifest v1
        let mf1 = FolderSyncManifest {
            schema_version: FOLDER_SYNC_SCHEMA_VERSION,
            updated_at: "2026-12-04T12:00:00Z".to_string(),
            last_device_id: "dev-a".to_string(),
            last_device_name: "WinPC".to_string(),
            last_device_os: "Windows".to_string(),
            data_file: SYNC_DATA_FILE_NAME.to_string(),
            data_sha256: "a".repeat(64),
            total_records: 5,
            media: BTreeMap::new(),
        };
        fs::write(
            sync_dir.join(SYNC_MANIFEST_FILE_NAME),
            serde_json::to_vec_pretty(&mf1).unwrap(),
        )
        .unwrap();

        let sig1 = read_local_manifest_signature(sync_dir).unwrap();
        assert_eq!(sig1, build_manifest_signature(&mf1));
        assert_eq!(sig1, format!("{}:2026-12-04T12:00:00Z:0", "a".repeat(64)));

        let mut tracker = AutoSyncTracker::new();
        tracker.mark_synced("folder", "fp0".to_string(), 1, Some(sig1.clone()), t0, false);

        // Unchanged remote signature -> MUST skip full sync
        assert!(!tracker.observe_remote_signature(
            "folder",
            Some(sig1.clone()),
            t0 + chrono::Duration::seconds(300)
        ));

        // Another device updates manifest.json (new sha, updated_at, and 1 media entry)
        let mut mf2 = mf1.clone();
        mf2.data_sha256 = "b".repeat(64);
        mf2.updated_at = "2026-12-04T12:05:00Z".to_string();
        mf2.media.insert(
            "media/lab_notes/x.png".to_string(),
            FolderMediaEntry {
                sync_rel_path: "media/lab_notes/x.png".to_string(),
                sha256: "c".repeat(64),
                size_bytes: 123,
                updated_at: "2026-12-04T12:05:00Z".to_string(),
            },
        );
        fs::write(
            sync_dir.join(SYNC_MANIFEST_FILE_NAME),
            serde_json::to_vec_pretty(&mf2).unwrap(),
        )
        .unwrap();

        let sig2 = read_local_manifest_signature(sync_dir).unwrap();
        assert_ne!(sig2, sig1);
        assert_eq!(sig2, format!("{}:2026-12-04T12:05:00Z:1", "b".repeat(64)));

        // Changed remote signature -> MUST trigger sync
        assert!(tracker.observe_remote_signature(
            "folder",
            Some(sig2.clone()),
            t0 + chrono::Duration::seconds(600)
        ));

        // After syncing, observing sig2 again MUST skip
        tracker.mark_synced(
            "folder",
            "fp1".to_string(),
            2,
            Some(sig2.clone()),
            t0 + chrono::Duration::seconds(601),
            true,
        );
        assert!(!tracker.observe_remote_signature(
            "folder",
            Some(sig2),
            t0 + chrono::Duration::seconds(901)
        ));
    }

    #[test]
    fn auto_sync_schedule_settings_excluded_from_sync_export() {
        let tmp = TestTempDir::new("excluded_settings");
        let conn = setup_test_db();

        for key in [
            SETTING_AUTO_SYNC_DEBOUNCE_SECS,
            SETTING_AUTO_SYNC_POLL_SECS,
            "sync_auto_custom_flag",
            "sync_last_check_at",
            "sync_last_auto_sync_at",
        ] {
            assert!(
                is_setting_excluded_from_sync(key),
                "Setting '{key}' MUST be excluded from sync export"
            );
        }

        db::set_setting(&conn, SETTING_AUTO_SYNC_DEBOUNCE_SECS, "60").unwrap();
        db::set_setting(&conn, SETTING_AUTO_SYNC_POLL_SECS, "180").unwrap();
        db::set_setting(&conn, "sync_last_check_at", "2026-12-04T00:00:00Z").unwrap();
        db::set_setting(&conn, "theme", "dark").unwrap();

        let (payload, _) = export_local_sync_payload(&conn, tmp.path()).unwrap();
        let exported_keys: Vec<String> = payload
            .tables
            .get("app_settings")
            .unwrap()
            .iter()
            .filter_map(|row| row.get("key").and_then(Value::as_str).map(String::from))
            .collect();

        assert!(exported_keys.iter().any(|k| k == "theme"));
        assert!(!exported_keys.iter().any(|k| k.starts_with("sync_auto_")));
        assert!(!exported_keys.iter().any(|k| k.starts_with("sync_last_")));
    }

    #[tokio::test]
    async fn flush_helper_only_syncs_when_dirty() {
        let tmp = TestTempDir::new("flush_helper");
        let data_dir = tmp.path();
        let db_mutex = Mutex::new(setup_test_db());
        let tracker = Mutex::new(AutoSyncTracker::new());

        // Establish synced baseline
        {
            let conn = db_mutex.lock().unwrap();
            let fp0 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
            let tc0 = conn.total_changes();
            tracker.lock().unwrap().mark_synced(
                "folder",
                fp0,
                tc0,
                Some("sig0".to_string()),
                Utc::now(),
                false,
            );
        }

        let calls = Arc::new(AtomicUsize::new(0));

        // 1. Clean DB with enabled=true -> MUST NOT sync
        let c1 = calls.clone();
        let flushed = flush_if_dirty_with(true, &tracker, &db_mutex, data_dir, || async move {
            c1.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(!flushed);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 2. Local cache / excluded setting writes ONLY -> MUST NOT sync
        {
            let conn = db_mutex.lock().unwrap();
            conn.execute(
                "INSERT INTO journal_metrics_cache (venue_key, canonical_name, updated_at)
                 VALUES ('cell', 'Cell', '2026-12-04T00:00:00Z')",
                [],
            )
            .unwrap();
            db::set_setting(&conn, SETTING_AUTO_SYNC_DEBOUNCE_SECS, "90").unwrap();
        }
        let c2 = calls.clone();
        let flushed = flush_if_dirty_with(true, &tracker, &db_mutex, data_dir, || async move {
            c2.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(!flushed);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 3. Real business write, but enabled=false -> MUST NOT sync
        {
            let conn = db_mutex.lock().unwrap();
            conn.execute(
                "INSERT INTO ideas (id, title, content, status, research_line, tags_json, source, priority, organized_markdown, image_path, created_at, updated_at)
                 VALUES ('idea-flush', 'Unsaved Before Quit', 'Important', 'inbox', '', '[]', '', 'high', '', '', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z')",
                [],
            )
            .unwrap();
        }
        let c3 = calls.clone();
        let flushed = flush_if_dirty_with(false, &tracker, &db_mutex, data_dir, || async move {
            c3.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(!flushed);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // 4. Same dirty DB with enabled=true -> MUST flush once!
        let c4 = calls.clone();
        let flushed = flush_if_dirty_with(true, &tracker, &db_mutex, data_dir, || async move {
            c4.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(flushed);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // 5. After recording sync completion, subsequent flush check MUST NOT sync again
        {
            let conn = db_mutex.lock().unwrap();
            let fp1 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
            let tc1 = conn.total_changes();
            tracker.lock().unwrap().mark_synced(
                "folder",
                fp1,
                tc1,
                Some("sig1".to_string()),
                Utc::now(),
                true,
            );
        }
        let c5 = calls.clone();
        let flushed = flush_if_dirty_with(true, &tracker, &db_mutex, data_dir, || async move {
            c5.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(!flushed);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn fingerprint_detects_research_topic_create_edit_and_delete() {
        use crate::core_commands::scholars;
        use crate::core_models::ResearchTopicInput;

        let tmp = TestTempDir::new("fp_research_topics");
        let data_dir = tmp.path();
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();

        let fp0 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();

        // 1. Create research topic
        let created = scholars::topic_upsert_inner(
            &conn,
            ResearchTopicInput {
                id: None,
                name: "Gene Editing".into(),
                keywords: vec!["CRISPR".into()],
                description: Some("Line 1".into()),
                color: Some("#6366f1".into()),
                active: Some(true),
            },
        )
        .unwrap();
        let fp1 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp0, fp1, "Creating a research line must change sync fingerprint");

        // 2. Edit research topic (rename + color + pause)
        scholars::topic_upsert_inner(
            &conn,
            ResearchTopicInput {
                id: Some(created.id.clone()),
                name: "Prime Editing".into(),
                keywords: vec!["CRISPR".into(), "PE3".into()],
                description: Some("Updated".into()),
                color: Some("#10b981".into()),
                active: Some(false),
            },
        )
        .unwrap();
        let fp2 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp1, fp2, "Editing a research line must change sync fingerprint");

        // 3. Delete research topic (records tombstone)
        scholars::topic_delete_inner(&conn, &created.id).unwrap();
        let fp3 = compute_local_sync_fingerprint(&conn, data_dir).unwrap();
        assert_ne!(fp2, fp3, "Deleting a research line must change sync fingerprint");
        assert_ne!(
            fp0, fp3,
            "Tombstone after deleting a research line must keep fingerprint distinct from initial empty state"
        );
    }
}
