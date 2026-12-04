fn main() {
    let is_windows_msvc = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");

    if is_windows_msvc {
        // Embed the Common Controls v6 manifest via MSVC linker flags so both the main binary
        // AND `cargo test --lib` test harnesses resolve `comctl32.dll!TaskDialogIndirect`
        // (required by `tauri-plugin-dialog`) without duplicate RT_MANIFEST resources.
        let attrs = tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attrs).expect("failed to run tauri-build");

        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
        // Raise Windows MSVC main-thread stack reserve from 1 MB default to 4 MB as defense-in-depth
        // alongside heap-boxed async Tauri command Futures.
        println!("cargo:rustc-link-arg=/STACK:4194304");
    } else {
        tauri_build::build();
    }
}
