use std::sync::atomic::Ordering;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, Manager, State, Window, WindowEvent};

use crate::db;
use crate::state::AppState;

pub const TRAY_ID: &str = "orion-tray";

// Strictly prefixed `"tray:"` so global menu listeners never collide with
// macOS application menu bar IDs (`"macos:*"`).
const MENU_SHOW: &str = "tray:show";
const MENU_QUICK_IDEA: &str = "tray:quick-idea";
const MENU_SYNC_NOW: &str = "tray:sync-now";
const MENU_SETTINGS: &str = "tray:settings";
const MENU_QUIT: &str = "tray:quit";

#[cfg(target_os = "macos")]
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray-macos.png");
#[cfg(not(target_os = "macos"))]
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/tray.png");

/// Bilingual labels for the system tray / macOS status bar menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TrayMenuLabels {
    show: &'static str,
    quick_idea: &'static str,
    sync_now: &'static str,
    settings: &'static str,
    quit: &'static str,
}

/// Restore, unminimize (if minimized), show, and reliably bring the `"main"` window to front.
/// Reused by tray click actions, macOS menu bar items, macOS Dock reopen, and single-instance IPC.
pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        // On Windows, `set_focus()` alone can be suppressed by the OS foreground lock
        // when triggered from a background tray event or single-instance IPC message.
        // Briefly toggling always-on-top raises the window cleanly above other apps.
        // Gated to Windows only so macOS never flashes window level.
        #[cfg(target_os = "windows")]
        {
            let was_always_on_top = window.is_always_on_top().unwrap_or(false);
            if !was_always_on_top {
                let _ = window.set_always_on_top(true);
                let _ = window.set_always_on_top(false);
            }
        }
        let _ = window.set_focus();
    }
}

/// Remove the system tray icon cleanly before exiting so Windows never leaves a ghost icon.
pub fn cleanup_tray(app: &AppHandle) {
    if let Some(tray) = app.remove_tray_by_id(TRAY_ID) {
        let _ = tray.set_visible(false);
        drop(tray);
    }
}

/// Flush any pending local auto-sync changes (bounded timeout), tear down the tray icon,
/// and terminate the Tauri application.
pub fn exit_app(app: &AppHandle) {
    crate::auto_sync::flush_and_exit(app.clone());
}

pub(crate) fn is_english_lang(raw: &str) -> bool {
    raw.trim().to_ascii_lowercase().starts_with("en")
}

fn tray_menu_labels(is_en: bool) -> TrayMenuLabels {
    if is_en {
        TrayMenuLabels {
            show: "Show Orion Studio",
            quick_idea: "Quick Idea",
            sync_now: "Sync Now",
            settings: "Settings",
            quit: "Quit Orion Studio",
        }
    } else {
        TrayMenuLabels {
            show: "显示 Orion Studio",
            quick_idea: "快速灵感",
            sync_now: "立即同步",
            settings: "设置",
            quit: "彻底退出 Orion Studio",
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn show_menu_on_left_click_for_platform(is_macos: bool) -> bool {
    // macOS HIG: clicking the menu bar status item opens its menu;
    // Windows/Linux: left-click restores the main window and right-click opens the menu.
    is_macos
}

fn build_tray_menu<R: tauri::Runtime, M: Manager<R>>(
    manager: &M,
    is_en: bool,
) -> tauri::Result<Menu<R>> {
    let labels = tray_menu_labels(is_en);
    let show_item = MenuItem::with_id(manager, MENU_SHOW, labels.show, true, None::<&str>)?;
    let quick_idea_item =
        MenuItem::with_id(manager, MENU_QUICK_IDEA, labels.quick_idea, true, None::<&str>)?;
    let sync_now_item =
        MenuItem::with_id(manager, MENU_SYNC_NOW, labels.sync_now, true, None::<&str>)?;
    let settings_item =
        MenuItem::with_id(manager, MENU_SETTINGS, labels.settings, true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(manager)?;
    let quit_item = MenuItem::with_id(manager, MENU_QUIT, labels.quit, true, None::<&str>)?;
    Menu::with_items(
        manager,
        &[
            &show_item,
            &quick_idea_item,
            &sync_now_item,
            &settings_item,
            &separator,
            &quit_item,
        ],
    )
}

/// Initialize the system tray / macOS menu bar status icon and context menu (idempotent).
pub fn setup_tray(app: &App) -> tauri::Result<()> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }

    let initial_en = app
        .try_state::<AppState>()
        .and_then(|state| {
            state
                .lock_db()
                .ok()
                .and_then(|conn| db::get_setting(&conn, "language").ok().flatten())
        })
        .map(|lang| is_english_lang(&lang))
        .unwrap_or(false);

    let menu = build_tray_menu(app, initial_en)?;

    let tray_icon = Image::from_bytes(TRAY_ICON_BYTES)
        .ok()
        .or_else(|| app.default_window_icon().cloned());

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Orion Studio")
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW => restore_main_window(app),
            MENU_QUICK_IDEA => {
                restore_main_window(app);
                let _ = app.emit("orion:quick-idea", ());
            }
            MENU_SYNC_NOW => {
                crate::auto_sync::trigger_tray_sync_now(app.clone());
            }
            MENU_SETTINGS => {
                restore_main_window(app);
                let _ = app.emit("orion:navigate", "settings");
            }
            MENU_QUIT => exit_app(app),
            _ => {}
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .icon_as_template(true)
            .show_menu_on_left_click(show_menu_on_left_click_for_platform(true));
    }

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder
            .show_menu_on_left_click(false)
            .on_tray_icon_event(|tray, event| match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
                | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => {
                    restore_main_window(tray.app_handle());
                }
                _ => {}
            });
    }

    if let Some(icon) = tray_icon {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

/// Update tray context menu labels (and macOS native menu bar labels) dynamically
/// when UI locale changes (never rebuilds the tray icon).
#[tauri::command]
pub fn tray_set_language(app: AppHandle, lang: String) -> Result<(), String> {
    let is_en = is_english_lang(&lang);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(&app, is_en).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }
    crate::macos_window::update_menu_language(&app, is_en).map_err(|e| e.to_string())?;
    Ok(())
}

fn should_hide_to_tray_on_close(window_label: &str, allow_exit: bool, close_to_tray: bool) -> bool {
    window_label == "main" && !allow_exit && close_to_tray
}

/// Intercept close requests on `"main"` to hide to tray unless explicit quit is requested
/// or the user disabled `close_to_tray` in settings; also notify background auto-sync on focus.
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            if window.label() != "main" {
                return;
            }

            let app = window.app_handle();
            let (allow_exit, exiting, close_to_tray) = match app.try_state::<AppState>() {
                Some(state) => {
                    let allow = state.allow_exit.load(Ordering::SeqCst);
                    let is_exiting = state.exiting.load(Ordering::SeqCst);
                    let to_tray = should_close_to_tray(&state);
                    (allow, is_exiting, to_tray)
                }
                None => (false, false, true),
            };

            if should_hide_to_tray_on_close(window.label(), allow_exit, close_to_tray) {
                api.prevent_close();
                let _ = window.hide();
            } else if !exiting {
                api.prevent_close();
                crate::auto_sync::flush_and_exit(app.clone());
            } else {
                cleanup_tray(app);
            }
        }
        WindowEvent::Focused(true) => {
            if window.label() == "main" {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    state.auto_sync.notify_window_focused();
                }
            }
        }
        WindowEvent::Destroyed => {
            if window.label() == "main" {
                cleanup_tray(window.app_handle());
            }
        }
        _ => {}
    }
}

/// Explicitly exit Orion Studio from UI (bypassing close-to-tray interception),
/// gracefully flushing any dirty auto-sync state first.
#[tauri::command]
pub fn app_quit(app: AppHandle, _state: State<'_, AppState>) -> Result<(), String> {
    crate::auto_sync::flush_and_exit(app);
    Ok(())
}

fn should_close_to_tray(state: &AppState) -> bool {
    let Ok(conn) = state.lock_db() else {
        return true;
    };
    match db::get_setting(&conn, "close_to_tray") {
        Ok(Some(raw)) => parse_bool_setting(&raw, true),
        _ => true,
    }
}

fn parse_bool_setting(raw: &str, default: bool) -> bool {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => true,
        "false" | "0" | "no" | "off" => false,
        _ => default,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn tray_png_decodes_cleanly() {
        let img = Image::from_bytes(include_bytes!("../icons/tray.png"))
            .expect("bundled tray.png must decode as valid PNG");
        assert!(img.width() > 0 && img.height() > 0);
    }

    #[test]
    fn tray_macos_template_png_is_valid_monochrome_black() {
        let img = Image::from_bytes(include_bytes!("../icons/tray-macos.png"))
            .expect("bundled tray-macos.png must decode as valid PNG");
        assert_eq!(img.width(), 44, "macOS Retina template icon must be 44px wide");
        assert_eq!(img.height(), 44, "macOS Retina template icon must be 44px tall");

        let rgba = img.rgba();
        assert_eq!(rgba.len(), (44 * 44 * 4) as usize);

        let mut non_transparent = 0usize;
        for px in rgba.chunks_exact(4) {
            let (r, g, b, a) = (px[0], px[1], px[2], px[3]);
            if a > 0 {
                non_transparent += 1;
                assert_eq!(
                    (r, g, b),
                    (0, 0, 0),
                    "macOS template icon pixel with alpha={a} must be pure black (0,0,0), got ({r},{g},{b})"
                );
            }
        }
        assert!(
            non_transparent > 100,
            "macOS template icon must contain visible emblem pixels, got {non_transparent}"
        );
    }

    #[test]
    fn parse_bool_setting_handles_common_values() {
        assert!(parse_bool_setting("true", false));
        assert!(parse_bool_setting("1", false));
        assert!(parse_bool_setting(" YES ", false));
        assert!(!parse_bool_setting("false", true));
        assert!(!parse_bool_setting("0", true));
        assert!(!parse_bool_setting("off", true));
        assert!(parse_bool_setting("", true));
        assert!(!parse_bool_setting("unknown", false));
    }

    #[test]
    fn is_english_lang_handles_locales() {
        assert!(is_english_lang("en"));
        assert!(is_english_lang("en-US"));
        assert!(is_english_lang(" EN "));
        assert!(!is_english_lang("zh-CN"));
        assert!(!is_english_lang("auto"));
        assert!(!is_english_lang(""));
    }

    #[test]
    fn tray_menu_labels_match_locale() {
        assert_eq!(
            tray_menu_labels(true),
            TrayMenuLabels {
                show: "Show Orion Studio",
                quick_idea: "Quick Idea",
                sync_now: "Sync Now",
                settings: "Settings",
                quit: "Quit Orion Studio",
            }
        );
        assert_eq!(
            tray_menu_labels(false),
            TrayMenuLabels {
                show: "显示 Orion Studio",
                quick_idea: "快速灵感",
                sync_now: "立即同步",
                settings: "设置",
                quit: "彻底退出 Orion Studio",
            }
        );
    }

    #[test]
    fn tray_menu_ids_are_unique_and_disjoint_from_macos_menu() {
        let ids = [
            MENU_SHOW,
            MENU_QUICK_IDEA,
            MENU_SYNC_NOW,
            MENU_SETTINGS,
            MENU_QUIT,
        ];
        let set: HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(set.len(), ids.len());
        for id in ids {
            assert!(id.starts_with("tray:"));
            assert!(!id.starts_with("macos:"));
        }
    }

    #[test]
    fn tray_platform_left_click_policy_follows_os_conventions() {
        assert!(show_menu_on_left_click_for_platform(true));
        assert!(!show_menu_on_left_click_for_platform(false));
    }

    #[test]
    fn close_interception_respects_window_exit_and_preference() {
        assert!(should_hide_to_tray_on_close("main", false, true));
        assert!(!should_hide_to_tray_on_close("main", true, true));
        assert!(!should_hide_to_tray_on_close("main", false, false));
        assert!(!should_hide_to_tray_on_close("secondary", false, true));
    }
}
