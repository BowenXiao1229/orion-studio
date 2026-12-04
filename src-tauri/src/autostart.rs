use std::path::Path;

use anyhow::{anyhow, Result};

pub const AUTOSTART_VALUE_NAME: &str = "Orion Studio";
pub const MACOS_LAUNCH_AGENT_LABEL: &str = "com.orionstudio.app";

#[cfg(windows)]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(windows)]
const STARTUP_APPROVED_RUN_SUBKEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

fn escape_xml_text(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn unescape_xml_text(raw: &str) -> String {
    raw.replace("&apos;", "'")
        .replace("&quot;", "\"")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&")
}

/// Returns true when the executable path belongs to a Cargo build/test directory or an
/// ephemeral/translocated macOS location that must never overwrite a real installed startup entry.
pub fn is_dev_or_ephemeral_exe(exe_path: &Path) -> bool {
    let raw = exe_path.to_string_lossy();
    let clean = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let normalized = clean.replace('\\', "/").to_ascii_lowercase();
    normalized.contains("/target/debug/")
        || normalized.contains("/target/release/")
        || (normalized.contains("/target/") && normalized.contains("/deps/"))
        || normalized.contains("/apptranslocation/")
        || normalized.starts_with("/volumes/")
        || normalized.contains("/.trash/")
}

/// Extracts the executable path from a Windows `HKCU\...\Run` command value.
pub fn parse_autostart_command_path(raw_cmd: &str) -> Option<String> {
    let trimmed = raw_cmd.trim();
    if trimmed.is_empty() {
        return None;
    }

    let extracted = if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        &rest[..end]
    } else {
        let lower = trimmed.to_ascii_lowercase();
        let bytes = lower.as_bytes();
        let mut offset = 0;
        let mut found = trimmed;
        while let Some(rel) = lower[offset..].find(".exe") {
            let end = offset + rel + 4;
            if end == bytes.len() || bytes[end].is_ascii_whitespace() {
                found = &trimmed[..end];
                break;
            }
            offset = end;
        }
        found
    };

    let clean = extracted
        .trim()
        .strip_prefix(r"\\?\")
        .unwrap_or(extracted.trim())
        .trim();
    if clean.is_empty() {
        None
    } else {
        Some(clean.replace('/', r"\"))
    }
}

/// Returns true when an active Windows `Run` entry points to a different executable than the
/// currently running installed binary (for example, a stale duplicate install path after updating).
pub fn should_resync_windows_autostart(existing_cmd: &str, current_exe: &Path) -> bool {
    if is_dev_or_ephemeral_exe(current_exe) {
        return false;
    }
    if format_autostart_command(current_exe).is_err() {
        return false;
    }
    let raw_current = current_exe.to_string_lossy();
    let trimmed_current = raw_current.trim();
    let current_norm = trimmed_current
        .strip_prefix(r"\\?\")
        .unwrap_or(trimmed_current)
        .trim()
        .replace('/', r"\");
    if current_norm.is_empty() {
        return false;
    }
    match parse_autostart_command_path(existing_cmd) {
        Some(existing_norm) => !existing_norm.eq_ignore_ascii_case(&current_norm),
        None => true,
    }
}

/// Extracts the first executable path from a macOS LaunchAgent plist's `ProgramArguments` array.
pub fn parse_macos_launch_agent_exe(plist_content: &str) -> Option<String> {
    let key_idx = plist_content.find("<key>ProgramArguments</key>")?;
    let after_key = &plist_content[key_idx..];
    let array_idx = after_key.find("<array>")?;
    let after_array = &after_key[array_idx..];
    let str_start = after_array.find("<string>")? + "<string>".len();
    let rest = &after_array[str_start..];
    let str_end = rest.find("</string>")?;
    let raw = rest[..str_end].trim();
    if raw.is_empty() {
        None
    } else {
        Some(unescape_xml_text(raw))
    }
}

/// Returns true when an existing macOS LaunchAgent plist points to a different executable than
/// the currently running installed binary.
pub fn should_resync_macos_launch_agent(plist_content: &str, current_exe: &Path) -> bool {
    if is_dev_or_ephemeral_exe(current_exe) {
        return false;
    }
    let current = current_exe.to_string_lossy();
    let current_clean = current.trim();
    if current_clean.is_empty() {
        return false;
    }
    match parse_macos_launch_agent_exe(plist_content) {
        Some(existing) => existing != current_clean,
        None => true,
    }
}

/// Builds a standard macOS `LaunchAgents` plist (`~/Library/LaunchAgents/com.orionstudio.app.plist`).
pub fn build_macos_launch_agent_plist(exe_path: &Path) -> Result<String> {
    let raw = exe_path.to_string_lossy();
    let clean = raw.trim();
    if clean.is_empty() {
        return Err(anyhow!("Executable path for macOS LaunchAgent cannot be empty"));
    }
    let escaped_exe = escape_xml_text(clean);
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{MACOS_LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{escaped_exe}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
</dict>
</plist>
"#
    ))
}

#[cfg(target_os = "macos")]
fn macos_launch_agent_plist_path() -> Result<std::path::PathBuf> {
    let home = dirs::home_dir()
        .ok_or_else(|| anyhow!("无法获取 macOS 用户主目录以配置开机自启"))?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist")))
}

/// Formats an executable path into a safely quoted Windows `Run` registry command string.
/// Strips the extended verbatim `\\?\` prefix when present and wraps the path in double quotes so
/// paths with spaces (e.g. `C:\Program Files\Orion Studio\Orion Studio.exe`) launch reliably.
pub fn format_autostart_command(exe_path: &Path) -> Result<String> {
    let raw = exe_path.to_string_lossy();
    let trimmed = raw.trim();
    let clean = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed).trim();
    if clean.is_empty() {
        return Err(anyhow!("Executable path for auto-start cannot be empty"));
    }
    if clean.contains('"') {
        return Err(anyhow!("Executable path contains invalid quote characters"));
    }
    Ok(format!("\"{clean}\""))
}

/// Parses accepted boolean string values for `auto_start` / `autoStart`.
pub fn parse_bool_setting(raw: &str) -> Result<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Ok(true),
        "false" | "0" | "no" | "off" => Ok(false),
        other => Err(anyhow!("Invalid boolean value for auto_start: '{other}'")),
    }
}

/// Abstraction over the OS startup registry so unit tests never touch the real user registry.
pub trait AutoStartBackend {
    fn is_enabled(&self) -> Result<bool>;
    fn set_enabled(&self, enabled: bool) -> Result<()>;
}

/// Native Windows HKCU Run registry backend for launch-at-startup.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemAutoStart;

#[cfg(windows)]
fn is_disabled_in_startup_approved(hkcu: &winreg::RegKey) -> bool {
    use winreg::enums::KEY_READ;

    let Ok(approved) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_RUN_SUBKEY, KEY_READ) else {
        return false;
    };
    match approved.get_raw_value(AUTOSTART_VALUE_NAME) {
        Ok(raw) if !raw.bytes.is_empty() => (raw.bytes[0] & 0x01) != 0,
        _ => false,
    }
}

#[cfg(windows)]
fn clear_startup_approved_entry(hkcu: &winreg::RegKey) {
    use winreg::enums::KEY_SET_VALUE;

    if let Ok(approved) = hkcu.open_subkey_with_flags(STARTUP_APPROVED_RUN_SUBKEY, KEY_SET_VALUE) {
        let _ = approved.delete_value(AUTOSTART_VALUE_NAME);
    }
}

impl AutoStartBackend for SystemAutoStart {
    fn is_enabled(&self) -> Result<bool> {
        #[cfg(windows)]
        {
            use std::io::ErrorKind;
            use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
            use winreg::RegKey;

            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let run_key = match hkcu.open_subkey_with_flags(RUN_SUBKEY, KEY_READ) {
                Ok(k) => k,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
                Err(e) => return Err(anyhow!("无法读取 Windows 开机自启注册表项: {e}")),
            };

            let value = match run_key.get_value::<String, _>(AUTOSTART_VALUE_NAME) {
                Ok(v) => v,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
                Err(e) => return Err(anyhow!("无法读取 Orion Studio 开机自启状态: {e}")),
            };

            if value.trim().is_empty() {
                return Ok(false);
            }
            if is_disabled_in_startup_approved(&hkcu) {
                return Ok(false);
            }
            // Self-heal stale autostart paths left behind by an earlier duplicate installation.
            if let Ok(exe_path) = std::env::current_exe() {
                if should_resync_windows_autostart(&value, &exe_path) {
                    if let Ok(cmd) = format_autostart_command(&exe_path) {
                        if let Ok(write_key) =
                            hkcu.open_subkey_with_flags(RUN_SUBKEY, winreg::enums::KEY_SET_VALUE)
                        {
                            let _ = write_key.set_value(AUTOSTART_VALUE_NAME, &cmd);
                        }
                    }
                }
            }
            Ok(true)
        }
        #[cfg(target_os = "macos")]
        {
            let plist_path = macos_launch_agent_plist_path()?;
            match std::fs::metadata(&plist_path) {
                Ok(meta) if meta.is_file() && meta.len() > 0 => {
                    if let (Ok(content), Ok(exe_path)) =
                        (std::fs::read_to_string(&plist_path), std::env::current_exe())
                    {
                        if should_resync_macos_launch_agent(&content, &exe_path) {
                            if let Ok(updated) = build_macos_launch_agent_plist(&exe_path) {
                                let _ = std::fs::write(&plist_path, updated.as_bytes());
                            }
                        }
                    }
                    Ok(true)
                }
                Ok(_) => Ok(false),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(anyhow!("无法读取 macOS LaunchAgent 配置: {e}")),
            }
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            Ok(false)
        }
    }

    fn set_enabled(&self, enabled: bool) -> Result<()> {
        #[cfg(windows)]
        {
            use std::io::ErrorKind;
            use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
            use winreg::RegKey;

            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            if enabled {
                let exe_path = std::env::current_exe()
                    .map_err(|e| anyhow!("无法获取当前可执行文件路径: {e}"))?;
                let cmd = format_autostart_command(&exe_path)?;
                let (run_key, _) = hkcu
                    .create_subkey(RUN_SUBKEY)
                    .map_err(|e| anyhow!("无法打开 Windows 开机自启注册表项: {e}"))?;
                run_key
                    .set_value(AUTOSTART_VALUE_NAME, &cmd)
                    .map_err(|e| anyhow!("写入 Windows 开机自启失败: {e}"))?;
                clear_startup_approved_entry(&hkcu);
                Ok(())
            } else {
                match hkcu.open_subkey_with_flags(RUN_SUBKEY, KEY_SET_VALUE) {
                    Ok(run_key) => match run_key.delete_value(AUTOSTART_VALUE_NAME) {
                        Ok(()) => {}
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(e) => return Err(anyhow!("移除 Windows 开机自启失败: {e}")),
                    },
                    Err(e) if e.kind() == ErrorKind::NotFound => {}
                    Err(e) => return Err(anyhow!("无法打开 Windows 开机自启注册表项: {e}")),
                }
                clear_startup_approved_entry(&hkcu);
                Ok(())
            }
        }
        #[cfg(target_os = "macos")]
        {
            let plist_path = macos_launch_agent_plist_path()?;
            if enabled {
                let exe_path = std::env::current_exe()
                    .map_err(|e| anyhow!("无法获取当前可执行文件路径: {e}"))?;
                let plist_content = build_macos_launch_agent_plist(&exe_path)?;
                if let Some(parent) = plist_path.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| anyhow!("无法创建 LaunchAgents 目录: {e}"))?;
                }
                std::fs::write(&plist_path, plist_content.as_bytes())
                    .map_err(|e| anyhow!("写入 macOS 开机自启 LaunchAgent 失败: {e}"))?;
                Ok(())
            } else {
                match std::fs::remove_file(&plist_path) {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(anyhow!("移除 macOS 开机自启 LaunchAgent 失败: {e}")),
                }
            }
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            if enabled {
                Err(anyhow!(
                    "Launch at startup is currently supported on Windows and macOS"
                ))
            } else {
                Ok(())
            }
        }
    }
}

pub fn is_enabled() -> Result<bool> {
    SystemAutoStart.is_enabled()
}

pub fn set_enabled(enabled: bool) -> Result<()> {
    SystemAutoStart.set_enabled(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Mutex;

    struct MemoryAutoStart {
        entry: Mutex<Option<String>>,
        exe_path: PathBuf,
        fail_writes: bool,
    }

    impl MemoryAutoStart {
        fn new(exe_path: &str) -> Self {
            Self {
                entry: Mutex::new(None),
                exe_path: PathBuf::from(exe_path),
                fail_writes: false,
            }
        }
    }

    impl AutoStartBackend for MemoryAutoStart {
        fn is_enabled(&self) -> Result<bool> {
            let guard = self.entry.lock().unwrap();
            Ok(guard.as_deref().is_some_and(|s| !s.trim().is_empty()))
        }

        fn set_enabled(&self, enabled: bool) -> Result<()> {
            if self.fail_writes {
                return Err(anyhow!("simulated registry failure"));
            }
            let mut guard = self.entry.lock().unwrap();
            if enabled {
                *guard = Some(format_autostart_command(&self.exe_path)?);
            } else {
                *guard = None;
            }
            Ok(())
        }
    }

    #[test]
    fn test_format_autostart_command_handles_spaces_unicode_and_verbatim_prefix() {
        let normal = format_autostart_command(Path::new(
            r"C:\Program Files\Orion Studio\Orion Studio.exe",
        ))
        .unwrap();
        assert_eq!(normal, r#""C:\Program Files\Orion Studio\Orion Studio.exe""#);

        let verbatim = format_autostart_command(Path::new(
            r"\\?\D:\科研\Orion Studio\Orion Studio.exe",
        ))
        .unwrap();
        assert_eq!(verbatim, r#""D:\科研\Orion Studio\Orion Studio.exe""#);

        assert!(format_autostart_command(Path::new("")).is_err());
        assert!(format_autostart_command(Path::new("   ")).is_err());
        assert!(format_autostart_command(Path::new(r#"C:\bad"path\app.exe"#)).is_err());
    }

    #[test]
    fn test_parse_bool_setting() {
        for truthy in ["true", "TRUE", " 1 ", "yes", "On"] {
            assert!(parse_bool_setting(truthy).unwrap());
        }
        for falsy in ["false", "FALSE", "0", " no ", "off"] {
            assert!(!parse_bool_setting(falsy).unwrap());
        }
        assert!(parse_bool_setting("").is_err());
        assert!(parse_bool_setting("maybe").is_err());
    }

    #[test]
    fn test_memory_backend_idempotent_enable_and_disable() {
        let backend = MemoryAutoStart::new(r"C:\Program Files\Orion Studio\Orion Studio.exe");
        assert!(!backend.is_enabled().unwrap());

        // Disable when already disabled is idempotent
        backend.set_enabled(false).unwrap();
        assert!(!backend.is_enabled().unwrap());

        // Enable twice is idempotent
        backend.set_enabled(true).unwrap();
        backend.set_enabled(true).unwrap();
        assert!(backend.is_enabled().unwrap());
        assert_eq!(
            backend.entry.lock().unwrap().as_deref(),
            Some(r#""C:\Program Files\Orion Studio\Orion Studio.exe""#)
        );

        // Disable twice is idempotent
        backend.set_enabled(false).unwrap();
        backend.set_enabled(false).unwrap();
        assert!(!backend.is_enabled().unwrap());
    }

    #[test]
    fn test_build_macos_launch_agent_plist() {
        let plist = build_macos_launch_agent_plist(Path::new(
            "/Applications/Orion Studio.app/Contents/MacOS/Orion Studio",
        ))
        .unwrap();
        assert!(plist.contains("<string>com.orionstudio.app</string>"));
        assert!(plist.contains(
            "<string>/Applications/Orion Studio.app/Contents/MacOS/Orion Studio</string>"
        ));
        assert!(plist.contains("<key>RunAtLoad</key>"));

        let escaped = build_macos_launch_agent_plist(Path::new("/tmp/A&B<App>/Orion")).unwrap();
        assert!(escaped.contains("/tmp/A&amp;B&lt;App&gt;/Orion"));
        assert_eq!(
            parse_macos_launch_agent_exe(&escaped).as_deref(),
            Some("/tmp/A&B<App>/Orion")
        );
        assert!(build_macos_launch_agent_plist(Path::new("   ")).is_err());
    }

    #[test]
    fn test_windows_autostart_stale_path_resync_detection() {
        assert_eq!(
            parse_autostart_command_path(
                r#""C:\Users\alice\AppData\Local\Orion Studio\orion-studio.exe""#
            )
            .as_deref(),
            Some(r"C:\Users\alice\AppData\Local\Orion Studio\orion-studio.exe")
        );
        assert_eq!(
            parse_autostart_command_path(
                r"\\?\C:\Program Files\Orion Studio\orion-studio.exe --minimized"
            )
            .as_deref(),
            Some(r"C:\Program Files\Orion Studio\orion-studio.exe")
        );
        assert_eq!(parse_autostart_command_path("   "), None);

        // Stale per-user path vs current per-machine binary => must resync.
        assert!(should_resync_windows_autostart(
            r#""C:\Users\alice\AppData\Local\Orion Studio\orion-studio.exe""#,
            Path::new(r"C:\Program Files\Orion Studio\orion-studio.exe")
        ));

        // Same path (ignoring case and \\?\ prefix) => no unnecessary write.
        assert!(!should_resync_windows_autostart(
            r#""c:\program files\orion studio\orion-studio.exe""#,
            Path::new(r"\\?\C:\Program Files\Orion Studio\orion-studio.exe")
        ));

        // Dev / cargo test binaries must never overwrite a user's installed autostart path.
        assert!(!should_resync_windows_autostart(
            r#""C:\Program Files\Orion Studio\orion-studio.exe""#,
            Path::new(r"D:\repo\src-tauri\target\debug\orion-studio.exe")
        ));
        assert!(!should_resync_windows_autostart(
            r#""C:\Program Files\Orion Studio\orion-studio.exe""#,
            Path::new(r"D:\repo\src-tauri\target\debug\deps\orion_studio_lib-1234.exe")
        ));
    }

    #[test]
    fn test_macos_launch_agent_stale_path_resync_detection() {
        let old_plist = build_macos_launch_agent_plist(Path::new(
            "/Users/alice/Downloads/Orion Studio.app/Contents/MacOS/orion-studio",
        ))
        .unwrap();

        assert!(should_resync_macos_launch_agent(
            &old_plist,
            Path::new("/Applications/Orion Studio.app/Contents/MacOS/orion-studio")
        ));
        assert!(!should_resync_macos_launch_agent(
            &old_plist,
            Path::new("/Users/alice/Downloads/Orion Studio.app/Contents/MacOS/orion-studio")
        ));
        assert!(!should_resync_macos_launch_agent(
            &old_plist,
            Path::new("/Volumes/Orion Studio/Orion Studio.app/Contents/MacOS/orion-studio")
        ));
        assert!(!should_resync_macos_launch_agent(
            &old_plist,
            Path::new("/private/var/folders/xx/T/AppTranslocation/1/d/Orion Studio.app/Contents/MacOS/orion-studio")
        ));
    }
}
