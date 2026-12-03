use tauri::{App, AppHandle, Theme};

#[cfg(target_os = "macos")]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID},
    Emitter, Manager,
};

#[cfg(target_os = "macos")]
use crate::{db, state::AppState, tray};

// Strictly disjoint `"macos:"` menu IDs so global menu listeners never collide
// with tray menu items (`"tray:*"`).
pub const MACOS_MENU_ABOUT: &str = "macos:about";
pub const MACOS_MENU_CHECK_UPDATE: &str = "macos:check-update";
pub const MACOS_MENU_SETTINGS: &str = "macos:settings";
pub const MACOS_MENU_QUIT: &str = "macos:quit";
pub const MACOS_MENU_TOGGLE_SIDEBAR: &str = "macos:toggle-sidebar";
pub const MACOS_MENU_TOGGLE_THEME: &str = "macos:toggle-theme";
pub const MACOS_MENU_RESEARCH_LINES: &str = "macos:research-lines";
pub const MACOS_MENU_QUICK_IDEA: &str = "macos:quick-idea";

/// Bilingual macOS native menu bar labels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosMenuLabels {
    pub app_menu: &'static str,
    pub about: &'static str,
    pub check_update: &'static str,
    pub settings: &'static str,
    pub services: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    pub quit: &'static str,
    pub edit_menu: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,
    pub view_menu: &'static str,
    pub toggle_sidebar: &'static str,
    pub toggle_theme: &'static str,
    pub research_lines: &'static str,
    pub quick_idea: &'static str,
    pub fullscreen: &'static str,
    pub window_menu: &'static str,
    pub minimize: &'static str,
    pub zoom: &'static str,
    pub close_window: &'static str,
}

/// Return localized labels for the macOS native application menu bar.
pub fn macos_menu_labels(is_en: bool) -> MacosMenuLabels {
    if is_en {
        MacosMenuLabels {
            app_menu: "Orion Studio",
            about: "About Orion Studio",
            check_update: "Check for Updates…",
            settings: "Settings…",
            services: "Services",
            hide: "Hide Orion Studio",
            hide_others: "Hide Others",
            show_all: "Show All",
            quit: "Quit Orion Studio",
            edit_menu: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view_menu: "View",
            toggle_sidebar: "Toggle Sidebar",
            toggle_theme: "Toggle Appearance",
            research_lines: "Manage Research Lines",
            quick_idea: "Quick Idea",
            fullscreen: "Toggle Full Screen",
            window_menu: "Window",
            minimize: "Minimize",
            zoom: "Zoom",
            close_window: "Close Window",
        }
    } else {
        MacosMenuLabels {
            app_menu: "Orion Studio",
            about: "关于 Orion Studio",
            check_update: "检查更新…",
            settings: "设置…",
            services: "服务",
            hide: "隐藏 Orion Studio",
            hide_others: "隐藏其他",
            show_all: "全部显示",
            quit: "退出 Orion Studio",
            edit_menu: "编辑",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "拷贝",
            paste: "粘贴",
            select_all: "全选",
            view_menu: "视图",
            toggle_sidebar: "切换侧边栏",
            toggle_theme: "切换外观",
            research_lines: "管理研究主线",
            quick_idea: "快速灵感",
            fullscreen: "切换全屏幕",
            window_menu: "窗口",
            minimize: "最小化",
            zoom: "缩放",
            close_window: "关闭窗口",
        }
    }
}

/// Map Orion Studio's theme setting (`"dark"`, `"light"`, `"system"` / `"auto"`)
/// into Tauri's native window `Option<Theme>`.
pub fn parse_window_theme(raw: &str) -> Option<Theme> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "dark" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None,
    }
}

/// Configure platform-specific window state on `"main"` during app setup.
///
/// On Windows/Linux this is a no-op so the existing frameless (`decorations: false`)
/// window remains completely intact.
/// On macOS, `tauri.macos.conf.json` creates the `"main"` window directly with native
/// decorations, `TitleBarStyle::Overlay`, `hiddenTitle: true`, `acceptFirstMouse: true`,
/// and centered `trafficLightPosition`; we intentionally do NOT call `set_decorations`
/// or `set_title_bar_style` again here (which would mutate `NSWindow.styleMask` after
/// `WryWebViewParent` attaches and steal first-responder from `WKWebView`). We only
/// sync the initial native Light/Dark window appearance from saved preferences.
pub fn configure_main_window(app: &App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("main") {
            if let Some(theme_pref) = app.try_state::<AppState>().and_then(|state| {
                state
                    .lock_db()
                    .ok()
                    .and_then(|conn| db::get_setting(&conn, "theme").ok().flatten())
            }) {
                let _ = window.set_theme(parse_window_theme(&theme_pref));
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn build_macos_menu<R: tauri::Runtime, M: Manager<R>>(
    manager: &M,
    is_en: bool,
) -> tauri::Result<Menu<R>> {
    let labels = macos_menu_labels(is_en);

    // 1. Orion Studio application menu
    let about_item =
        MenuItem::with_id(manager, MACOS_MENU_ABOUT, labels.about, true, None::<&str>)?;
    let check_update_item = MenuItem::with_id(
        manager,
        MACOS_MENU_CHECK_UPDATE,
        labels.check_update,
        true,
        None::<&str>,
    )?;
    let settings_item = MenuItem::with_id(
        manager,
        MACOS_MENU_SETTINGS,
        labels.settings,
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let services_item = PredefinedMenuItem::services(manager, Some(labels.services))?;
    let hide_item = PredefinedMenuItem::hide(manager, Some(labels.hide))?;
    let hide_others_item = PredefinedMenuItem::hide_others(manager, Some(labels.hide_others))?;
    let show_all_item = PredefinedMenuItem::show_all(manager, Some(labels.show_all))?;
    // Custom Quit item so Cmd+Q runs our bounded auto-sync flush before exiting.
    let quit_item = MenuItem::with_id(
        manager,
        MACOS_MENU_QUIT,
        labels.quit,
        true,
        Some("CmdOrCtrl+Q"),
    )?;

    let app_submenu = Submenu::with_items(
        manager,
        labels.app_menu,
        true,
        &[
            &about_item,
            &check_update_item,
            &PredefinedMenuItem::separator(manager)?,
            &settings_item,
            &PredefinedMenuItem::separator(manager)?,
            &services_item,
            &hide_item,
            &hide_others_item,
            &show_all_item,
            &PredefinedMenuItem::separator(manager)?,
            &quit_item,
        ],
    )?;

    // 2. Edit menu — required on macOS so Cmd+C / Cmd+V / Cmd+A / Cmd+Z work in WKWebView
    let edit_submenu = Submenu::with_items(
        manager,
        labels.edit_menu,
        true,
        &[
            &PredefinedMenuItem::undo(manager, Some(labels.undo))?,
            &PredefinedMenuItem::redo(manager, Some(labels.redo))?,
            &PredefinedMenuItem::separator(manager)?,
            &PredefinedMenuItem::cut(manager, Some(labels.cut))?,
            &PredefinedMenuItem::copy(manager, Some(labels.copy))?,
            &PredefinedMenuItem::paste(manager, Some(labels.paste))?,
            &PredefinedMenuItem::select_all(manager, Some(labels.select_all))?,
        ],
    )?;

    // 3. View menu
    let toggle_sidebar_item = MenuItem::with_id(
        manager,
        MACOS_MENU_TOGGLE_SIDEBAR,
        labels.toggle_sidebar,
        true,
        Some("CmdOrCtrl+B"),
    )?;
    let toggle_theme_item = MenuItem::with_id(
        manager,
        MACOS_MENU_TOGGLE_THEME,
        labels.toggle_theme,
        true,
        None::<&str>,
    )?;
    let research_lines_item = MenuItem::with_id(
        manager,
        MACOS_MENU_RESEARCH_LINES,
        labels.research_lines,
        true,
        None::<&str>,
    )?;
    let quick_idea_item = MenuItem::with_id(
        manager,
        MACOS_MENU_QUICK_IDEA,
        labels.quick_idea,
        true,
        Some("CmdOrCtrl+I"),
    )?;
    let fullscreen_item = PredefinedMenuItem::fullscreen(manager, Some(labels.fullscreen))?;

    let view_submenu = Submenu::with_items(
        manager,
        labels.view_menu,
        true,
        &[
            &toggle_sidebar_item,
            &toggle_theme_item,
            &research_lines_item,
            &quick_idea_item,
            &PredefinedMenuItem::separator(manager)?,
            &fullscreen_item,
        ],
    )?;

    // 4. Window menu — using WINDOW_SUBMENU_ID lets Tauri/AppKit register it as the
    // native NSApp windows menu (enabling macOS window tiling & window list items).
    let window_submenu = Submenu::with_id_and_items(
        manager,
        WINDOW_SUBMENU_ID,
        labels.window_menu,
        true,
        &[
            &PredefinedMenuItem::minimize(manager, Some(labels.minimize))?,
            &PredefinedMenuItem::maximize(manager, Some(labels.zoom))?,
            &PredefinedMenuItem::separator(manager)?,
            &PredefinedMenuItem::close_window(manager, Some(labels.close_window))?,
        ],
    )?;

    Menu::with_items(
        manager,
        &[&app_submenu, &edit_submenu, &view_submenu, &window_submenu],
    )
}

#[cfg(target_os = "macos")]
fn handle_macos_menu_event(app: &AppHandle, id: &str) {
    match id {
        MACOS_MENU_ABOUT => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:open-about", ());
        }
        MACOS_MENU_CHECK_UPDATE => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:check-update", ());
        }
        MACOS_MENU_SETTINGS => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:navigate", "settings");
        }
        MACOS_MENU_QUIT => {
            crate::auto_sync::flush_and_exit(app.clone());
        }
        MACOS_MENU_TOGGLE_SIDEBAR => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:toggle-sidebar", ());
        }
        MACOS_MENU_TOGGLE_THEME => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:toggle-theme", ());
        }
        MACOS_MENU_RESEARCH_LINES => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:open-research-lines", ());
        }
        MACOS_MENU_QUICK_IDEA => {
            tray::restore_main_window(app);
            let _ = app.emit("orion:quick-idea", ());
        }
        _ => {}
    }
}

/// Install the native macOS system menu bar and attach its menu event handler.
/// No-op on Windows/Linux so the frameless desktop window stays chrome-free.
pub fn setup_macos_menu(app: &App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let initial_en = app
            .try_state::<AppState>()
            .and_then(|state| {
                state
                    .lock_db()
                    .ok()
                    .and_then(|conn| db::get_setting(&conn, "language").ok().flatten())
            })
            .map(|lang| tray::is_english_lang(&lang))
            .unwrap_or(false);

        let menu = build_macos_menu(app, initial_en)?;
        app.set_menu(menu)?;
        app.on_menu_event(|app_handle, event| {
            handle_macos_menu_event(app_handle, event.id().as_ref());
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
    Ok(())
}

/// Dynamically update the native macOS menu bar labels when the user switches UI language.
/// Safe no-op on Windows/Linux.
pub fn update_menu_language(app: &AppHandle, is_en: bool) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let menu = build_macos_menu(app, is_en)?;
        app.set_menu(menu)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, is_en);
    }
    Ok(())
}

/// Sync native macOS window appearance (`Theme::Light` / `Theme::Dark`) with Orion's theme
/// so the overlay titlebar, native context menus, and popovers match the active palette.
/// Safe no-op on non-macOS platforms.
#[tauri::command]
pub fn macos_set_window_theme(app: AppHandle, theme: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("main") {
            window
                .set_theme(parse_window_theme(&theme))
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, theme);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn parse_window_theme_maps_known_values() {
        assert_eq!(parse_window_theme("dark"), Some(Theme::Dark));
        assert_eq!(parse_window_theme(" DARK "), Some(Theme::Dark));
        assert_eq!(parse_window_theme("light"), Some(Theme::Light));
        assert_eq!(parse_window_theme("Light"), Some(Theme::Light));
        assert_eq!(parse_window_theme("system"), None);
        assert_eq!(parse_window_theme("auto"), None);
        assert_eq!(parse_window_theme(""), None);
    }

    #[test]
    fn macos_menu_labels_support_en_and_zh() {
        let en = macos_menu_labels(true);
        assert_eq!(en.app_menu, "Orion Studio");
        assert_eq!(en.edit_menu, "Edit");
        assert_eq!(en.view_menu, "View");
        assert_eq!(en.window_menu, "Window");
        assert_eq!(en.quit, "Quit Orion Studio");
        assert_eq!(en.quick_idea, "Quick Idea");

        let zh = macos_menu_labels(false);
        assert_eq!(zh.app_menu, "Orion Studio");
        assert_eq!(zh.edit_menu, "编辑");
        assert_eq!(zh.view_menu, "视图");
        assert_eq!(zh.window_menu, "窗口");
        assert_eq!(zh.quit, "退出 Orion Studio");
        assert_eq!(zh.quick_idea, "快速灵感");
    }

    #[test]
    fn macos_menu_ids_are_unique_and_disjoint_from_tray_ids() {
        let macos_ids = [
            MACOS_MENU_ABOUT,
            MACOS_MENU_CHECK_UPDATE,
            MACOS_MENU_SETTINGS,
            MACOS_MENU_QUIT,
            MACOS_MENU_TOGGLE_SIDEBAR,
            MACOS_MENU_TOGGLE_THEME,
            MACOS_MENU_RESEARCH_LINES,
            MACOS_MENU_QUICK_IDEA,
        ];
        let set: HashSet<&str> = macos_ids.iter().copied().collect();
        assert_eq!(set.len(), macos_ids.len(), "macOS menu IDs must be unique");
        for id in macos_ids {
            assert!(
                id.starts_with("macos:"),
                "macOS menu id {id} must use macos: prefix to avoid colliding with tray events"
            );
        }
    }

    #[test]
    fn tauri_macos_overlay_config_is_valid_and_preserves_window_geometry() {
        let base: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json must be valid JSON");
        let macos: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.macos.conf.json"))
                .expect("tauri.macos.conf.json must be valid JSON");

        let base_win = &base["app"]["windows"][0];
        let mac_win = &macos["app"]["windows"][0];

        assert_eq!(base_win["decorations"], serde_json::json!(false));
        assert_eq!(mac_win["label"], base_win["label"]);
        assert_eq!(mac_win["title"], base_win["title"]);
        assert_eq!(mac_win["width"], base_win["width"]);
        assert_eq!(mac_win["height"], base_win["height"]);
        assert_eq!(mac_win["minWidth"], base_win["minWidth"]);
        assert_eq!(mac_win["minHeight"], base_win["minHeight"]);
        assert_eq!(mac_win["resizable"], base_win["resizable"]);
        assert_eq!(mac_win["shadow"], base_win["shadow"]);
        assert_eq!(mac_win["center"], base_win["center"]);

        assert_eq!(mac_win["decorations"], serde_json::json!(true));
        assert_eq!(mac_win["titleBarStyle"], serde_json::json!("Overlay"));
        assert_eq!(mac_win["hiddenTitle"], serde_json::json!(true));
        assert_eq!(mac_win["trafficLightPosition"]["x"], serde_json::json!(14.0));
        assert_eq!(mac_win["trafficLightPosition"]["y"], serde_json::json!(20.0));
    }
}
