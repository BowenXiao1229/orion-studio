use std::path::Path;

use anyhow::{anyhow, Result};

pub const AUTOSTART_VALUE_NAME: &str = "Orion Studio";

#[cfg(windows)]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(windows)]
const STARTUP_APPROVED_RUN_SUBKEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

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
            Ok(true)
        }
        #[cfg(not(windows))]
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
        #[cfg(not(windows))]
        {
            if enabled {
                Err(anyhow!("Launch at startup is only supported on Windows in this build"))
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
}
