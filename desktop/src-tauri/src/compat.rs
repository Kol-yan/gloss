//! Whether this app and the server it is connected to still work together.
//! The same rules as `extension/lib/compat.mjs`.

use std::cmp::Ordering;

use serde::Deserialize;

/// The range of server contracts (`GLOSS_API_VERSION`) this app understands.
const SUPPORTED_API: std::ops::RangeInclusive<u64> = 1..=1;

pub const UPDATE_APP_NOTICE: &str = "Update gloss for Mac.";
pub const UPDATE_SERVER_NOTICE: &str = "Update gloss at the address in use.";

/// `GET /api/meta`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMeta {
    pub server: String,
    pub api: u64,
    pub min_client: MinClient,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MinClient {
    pub desktop: String,
}

/// One phrase naming what to update, or `None` when the two fit.
pub fn update_notice(meta: &ServerMeta, app_version: &str) -> Option<&'static str> {
    if meta.api < *SUPPORTED_API.start() {
        return Some(UPDATE_SERVER_NOTICE);
    }
    let too_old = compare_versions(app_version, &meta.min_client.desktop) == Some(Ordering::Less);
    (meta.api > *SUPPORTED_API.end() || too_old).then_some(UPDATE_APP_NOTICE)
}

/// Semantic version order: 0.2.0-alpha.3 < 0.2.0-beta.1 < 0.2.0. `None` when
/// one of the two is not a version.
pub(crate) fn compare_versions(left: &str, right: &str) -> Option<Ordering> {
    let (left_numbers, left_suffix) = split_version(left)?;
    let (right_numbers, right_suffix) = split_version(right)?;
    Some(left_numbers.cmp(&right_numbers).then_with(|| match (left_suffix, right_suffix) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(left), Some(right)) => compare_suffixes(left, right),
    }))
}

fn split_version(version: &str) -> Option<([u64; 3], Option<&str>)> {
    let (numbers, suffix) = match version.split_once('-') {
        Some((numbers, suffix)) if !suffix.is_empty() => (numbers, Some(suffix)),
        Some(_) => return None,
        None => (version, None),
    };
    let parts: Vec<u64> = numbers.split('.').map(|part| part.parse().ok()).collect::<Option<_>>()?;
    Some((parts.try_into().ok()?, suffix))
}

fn compare_suffixes(left: &str, right: &str) -> Ordering {
    let mut left = left.split('.');
    let mut right = right.split('.');
    loop {
        let order = match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => Ordering::Less,
            (Some(_), None) => Ordering::Greater,
            (Some(a), Some(b)) => match (a.parse::<u64>(), b.parse::<u64>()) {
                (Ok(a), Ok(b)) => a.cmp(&b),
                (Ok(_), Err(_)) => Ordering::Less,
                (Err(_), Ok(_)) => Ordering::Greater,
                (Err(_), Err(_)) => a.cmp(b),
            },
        };
        if order != Ordering::Equal {
            return order;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(api: u64, desktop: &str) -> ServerMeta {
        ServerMeta { server: "0.2.0".into(), api, min_client: MinClient { desktop: desktop.into() } }
    }

    #[test]
    fn versions_follow_semantic_versioning() {
        let ordered = [
            "0.1.0-alpha.1",
            "0.1.0-alpha.2",
            "0.1.0-alpha.10",
            "0.1.0-beta.1",
            "0.1.0-rc.1",
            "0.1.0",
            "0.1.1-alpha.1",
            "0.2.0",
            "1.0.0",
        ];
        for pair in ordered.windows(2) {
            assert_eq!(compare_versions(pair[0], pair[1]), Some(Ordering::Less), "{pair:?}");
            assert_eq!(compare_versions(pair[1], pair[0]), Some(Ordering::Greater), "{pair:?}");
        }
        assert_eq!(compare_versions("0.1.0", "0.1.0"), Some(Ordering::Equal));
        assert_eq!(compare_versions("next", "0.1.0"), None);
    }

    #[test]
    fn names_the_side_to_update() {
        assert_eq!(update_notice(&meta(1, "0.1.0-alpha.1"), "0.1.0-alpha.1"), None);
        assert_eq!(update_notice(&meta(1, "0.1.0-alpha.2"), "0.1.0-alpha.1"), Some(UPDATE_APP_NOTICE));
        assert_eq!(update_notice(&meta(2, "0.1.0-alpha.1"), "0.1.0-alpha.1"), Some(UPDATE_APP_NOTICE));
        assert_eq!(update_notice(&meta(0, "9.0.0"), "0.1.0-alpha.1"), Some(UPDATE_SERVER_NOTICE));
        assert_eq!(update_notice(&meta(1, "soon"), "0.1.0-alpha.1"), None);
    }
}
