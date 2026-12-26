//! The pages and folders outside gloss that Settings and the menu open: help,
//! the problem form, the page of a new version, the logs and the macOS login
//! items. Every address is fixed here; no window can pass one in.

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::state::{AppState, lock};

const REPOSITORY: &str = "https://github.com/Kol-yan/gloss";
/// Updating, removing, permissions and problems, in plain words.
const HELP_URL: &str = "https://github.com/Kol-yan/gloss/blob/main/docs/help.md";
const NOT_OPENED: &str = "That could not be opened. Try again.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AppLink {
    Help,
    ReportProblem,
    Update,
    Logs,
    LoginItems,
}

/// The bug form with the product and the version filled in, and nothing else:
/// the person writes the rest and sends it themselves.
fn report_url(version: &str, build: Option<&str>, engine: Option<&str>) -> String {
    let system = if cfg!(target_os = "macos") { "macOS" } else { std::env::consts::OS };
    let mut details = format!("gloss {version}");
    if let Some(build) = build {
        details.push_str(&format!(" (build {build})"));
    }
    // The engine reports its version itself, so only a version passes.
    let plain =
        |engine: &&str| engine.len() <= 40 && engine.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b));
    if let Some(engine) = engine.filter(plain) {
        details.push_str(&format!(", engine {engine}"));
    }
    details.push_str(&format!(", {system}"));
    let mut url = Url::parse(&format!("{REPOSITORY}/issues/new")).expect("a fixed address");
    url.query_pairs_mut()
        .append_pair("template", "bug.yml")
        .append_pair("product", "Mac app")
        .append_pair("version", &details);
    url.into()
}

/// The page of the version gloss found, or the list when it knows none.
fn update_url(version: Option<&str>) -> String {
    match version {
        Some(version) => format!("{REPOSITORY}/releases/tag/desktop-v{version}"),
        None => format!("{REPOSITORY}/releases"),
    }
}

pub fn open(app: &AppHandle, link: AppLink) -> Result<(), String> {
    let state = app.state::<AppState>();
    let page = |url: String| app.opener().open_url(url, None::<&str>).is_ok();
    let opened = match link {
        AppLink::Help => page(HELP_URL.to_owned()),
        AppLink::ReportProblem => {
            let overview_build = option_env!("GLOSS_BUILD").filter(|build| !build.is_empty());
            let engine = lock(&state.engine_version).clone();
            page(report_url(env!("CARGO_PKG_VERSION"), overview_build, engine.as_deref()))
        }
        AppLink::Update => page(update_url(state.new_version().as_deref())),
        AppLink::Logs => app
            .path()
            .app_log_dir()
            .is_ok_and(|folder| app.opener().open_path(folder.to_string_lossy(), None::<&str>).is_ok()),
        AppLink::LoginItems => crate::login_item::open_settings(),
    };
    if opened {
        return Ok(());
    }
    log::warn!("[gloss] {link:?} could not be opened");
    Err(NOT_OPENED.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_form_gets_the_product_and_the_version_only() {
        let url = Url::parse(&report_url("0.1.0-alpha.1", Some("12"), Some("0.1.0-alpha.1"))).unwrap();
        assert_eq!(url.host_str(), Some("github.com"));
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        let system = if cfg!(target_os = "macos") { "macOS" } else { std::env::consts::OS };
        assert_eq!(
            pairs,
            [
                ("template".to_owned(), "bug.yml".to_owned()),
                ("product".to_owned(), "Mac app".to_owned()),
                ("version".to_owned(), format!("gloss 0.1.0-alpha.1 (build 12), engine 0.1.0-alpha.1, {system}")),
            ]
        );
        assert!(!report_url("0.1.0", None, Some("text & more words")).contains("words"));
    }

    #[test]
    fn a_new_version_opens_its_own_page() {
        assert_eq!(
            update_url(Some("0.1.0-alpha.2")),
            "https://github.com/Kol-yan/gloss/releases/tag/desktop-v0.1.0-alpha.2"
        );
        assert_eq!(update_url(None), "https://github.com/Kol-yan/gloss/releases");
    }
}
