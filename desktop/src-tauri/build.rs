include!("app_commands.rs");

fn main() {
    println!("cargo:rerun-if-changed=app_commands.rs");
    let manifest = tauri_build::AppManifest::new().commands(APP_COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("the Tauri build step failed; check capabilities/ and app_commands.rs");
    compile_browser_peer_shim();
}

/// The macOS peer shim (`src/browser_peer.c`): plain C against the installed
/// SDK's libproc headers. It is compiled only for macOS targets.
fn compile_browser_peer_shim() {
    println!("cargo:rerun-if-changed=src/browser_peer.c");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    cc::Build::new()
        .file("src/browser_peer.c")
        .std("c11")
        .warnings(true)
        .warnings_into_errors(true)
        .compile("gloss_browser_peer");
}
