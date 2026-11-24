//! Renders the underline overlay over a test text window into PNG files, so
//! the placement of the lines can be checked without another app.
//!
//! Usage: `cargo run --example overlay_harness -- <output directory>`

fn main() {
    #[cfg(all(target_os = "macos", debug_assertions))]
    {
        let dir = std::env::args().nth(1).unwrap_or_else(|| ".".to_owned());
        match gloss_desktop_lib::render_overlay_harness(std::path::Path::new(&dir)) {
            Ok(files) => files.iter().for_each(|file| println!("{}", file.display())),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    #[cfg(not(all(target_os = "macos", debug_assertions)))]
    eprintln!("The overlay harness runs in debug builds on macOS.");
}
