use std::sync::atomic::Ordering;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Emitter, Manager, State, Window, WindowEvent};

use crate::db;
use crate::state::AppState;

pub const TRAY_ID: &str = "orion-tray";
const MENU_SHOW: &str = "show";
const MENU_SETTINGS: &str = "settings";
const MENU_QUIT: &str = "quit";

/// Restore, unminimize (if minimized), show, and focus the `"main"` window.
pub fn restore_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn is_english_lang(raw: &str) -> bool {
    raw.trim().to_ascii_lowercase().starts_with("en")
}

fn build_tray_menu<R: tauri::Runtime, M: Manager<R>>(
    manager: &M,
    is_en: bool,
) -> tauri::Result<Menu<R>> {
    let (show_label, settings_label, quit_label) = if is_en {
        ("Show Orion Studio", "Settings", "Quit Orion Studio")
    } else {
        ("显示 Orion Studio", "设置", "彻底退出 Orion Studio")
    };
    let show_item = MenuItem::with_id(manager, MENU_SHOW, show_label, true, None::<&str>)?;
    let settings_item =
        MenuItem::with_id(manager, MENU_SETTINGS, settings_label, true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(manager)?;
    let quit_item = MenuItem::with_id(manager, MENU_QUIT, quit_label, true, None::<&str>)?;
    Menu::with_items(manager, &[&show_item, &settings_item, &separator, &quit_item])
}

/// Initialize the Windows/desktop system tray icon and context menu.
pub fn setup_tray(app: &App) -> tauri::Result<()> {
    let initial_en = app
        .try_state::<AppState>()
        .and_then(|state| state.lock_db().ok().and_then(|conn| db::get_setting(&conn, "language").ok().flatten()))
        .map(|lang| is_english_lang(&lang))
        .unwrap_or(false);

    let menu = build_tray_menu(app, initial_en)?;

    let tray_icon = Image::from_bytes(include_bytes!("../icons/tray.png"))
        .ok()
        .or_else(|| app.default_window_icon().cloned());

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Orion Studio")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_SHOW => restore_main_window(app),
            MENU_SETTINGS => {
                restore_main_window(app);
                let _ = app.emit("orion:navigate", "settings");
            }
            MENU_QUIT => {
                if let Some(state) = app.try_state::<AppState>() {
                    state.allow_exit.store(true, Ordering::SeqCst);
                }
                app.exit(0);
            }
            _ => {}
        })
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

    if let Some(icon) = tray_icon {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

/// Update tray context menu labels dynamically when UI locale changes.
#[tauri::command]
pub fn tray_set_language(app: AppHandle, lang: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let menu = build_tray_menu(&app, is_english_lang(&lang)).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Intercept close requests on `"main"` to hide to tray unless explicit quit is requested
/// or the user disabled `close_to_tray` in settings.
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() != "main" {
            return;
        }

        let app = window.app_handle();
        let (allow_exit, close_to_tray) = match app.try_state::<AppState>() {
            Some(state) => {
                let allow = state.allow_exit.load(Ordering::SeqCst);
                let to_tray = should_close_to_tray(&state);
                (allow, to_tray)
            }
            None => (false, true),
        };

        if !allow_exit && close_to_tray {
            api.prevent_close();
            let _ = window.hide();
        }
    }
}

/// Explicitly exit Orion Studio from UI (bypassing close-to-tray interception).
#[tauri::command]
pub fn app_quit(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.allow_exit.store(true, Ordering::SeqCst);
    app.exit(0);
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

    #[test]
    fn tray_png_decodes_cleanly() {
        let img = Image::from_bytes(include_bytes!("../icons/tray.png"))
            .expect("bundled tray.png must decode as valid PNG");
        assert!(img.width() > 0 && img.height() > 0);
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
}
