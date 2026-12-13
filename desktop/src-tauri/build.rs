fn main() {
    tauri_build::build();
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
