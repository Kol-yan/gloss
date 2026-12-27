//! Everything the app keeps while it runs, plus the account view the
//! settings window shows.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

use crate::api::{self, ApiError, QuotaState, Session};
use crate::check::PanelSession;
use crate::credentials::Credentials;
use crate::dictation::DictationSession;
use crate::platform::{self, MicrophoneAccess, Permission, Platform};
use crate::settings::{self, Settings, SettingsStore};
use crate::shortcuts::Registered;
use crate::tray::TrayHandles;

pub struct AppState {
    pub engine_ready: AtomicBool,
    pub store: SettingsStore,
    pub settings: Mutex<Settings>,
    pub credentials: Credentials,
    pub client: api::Client,
    pub embedded_local_secret: Mutex<Option<String>>,
    pub platform: Arc<dyn Platform>,
    pub account: Mutex<AccountView>,
    pub own_words: Mutex<crate::writing::OwnWordCache>,
    pub daily_words: Mutex<crate::daily_words::DailyCache>,
    pub panel: Mutex<PanelSession>,
    pub local_field_check: Mutex<Option<crate::check::LocalFieldCheck>>,
    pub dictation: Mutex<DictationSession>,
    pub shortcuts: Mutex<Registered>,
    pub tray: Mutex<Option<TrayHandles>>,
    /// The settings page a `gloss://` link asked for, until the window takes it.
    pub pending_page: Mutex<Option<&'static str>>,
    /// App that had focus before Settings opened, for the General page shortcut.
    pub current_program: Mutex<Option<String>>,
    /// The server's text epoch for this origin, synced through `/api/me`,
    /// plus the exact sentences a fresh action authorized at a positive
    /// epoch. Ambient proofreads consult it before every dispatch.
    pub text_epoch: Mutex<crate::text_epoch::EpochGate>,
    /// The version the connected engine reported.
    pub engine_version: Mutex<Option<String>>,
    /// Why the engine cannot use the saved data, while that is so.
    pub engine_problem: Mutex<Option<&'static str>>,
    /// What the last look for a newer version found.
    pub updates: Mutex<crate::updates::UpdateRecord>,
    /// A speech model is chosen and its key is there. Read only while the
    /// first launch still has steps to show.
    pub speech_ready: AtomicBool,
}

/// Locks a mutex even if a thread panicked while holding it: the data is
/// plain state that stays usable.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub signed_in: bool,
    pub display_name: Option<String>,
    pub access_mode: Option<String>,
    pub ai_enabled: Option<bool>,
    pub checks: Option<QuotaState>,
    pub dictation_seconds: Option<QuotaState>,
    /// Something the learner should know, such as an unreachable server.
    pub notice: Option<String>,
    /// False when the session only lasts until the app quits.
    pub remembered: bool,
    /// While the shortcut is held and the microphone is starting.
    pub shortcut_pressed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub settings: Settings,
    pub current_program: Option<String>,
    pub available_programs: Vec<String>,
    pub account: AccountView,
    pub os: &'static str,
    pub accessibility: Permission,
    /// What macOS calls the settings section for it.
    pub access_section: &'static str,
    /// Microphone access for dictation, read without a prompt.
    pub microphone: MicrophoneAccess,
    pub shortcut_error: Option<String>,
    /// What the app knows about the permission the key monitor needs.
    pub input_monitoring: crate::push_to_talk::MonitorState,
    pub version: &'static str,
    /// The release build number; none in a local build.
    pub build: Option<&'static str>,
    pub engine_version: Option<String>,
    pub engine_problem: Option<&'static str>,
    /// A newer version of this app, while looking for one is on.
    pub new_version: Option<String>,
    /// The list of versions was read lately, so "up to date" is true.
    pub version_checked: bool,
    /// Why the last check did not finish (`problem.rs`), so Settings can say
    /// it in the row of the provider.
    pub problem: serde_json::Value,
    /// Whether a browser with the gloss extension is connected.
    #[cfg(target_os = "macos")]
    pub extension_link: crate::browser_ownership::ExtensionLink,
}

impl AppState {
    pub fn new(store: SettingsStore) -> Self {
        let settings = store.load();
        let credentials = Credentials::new(store.directory());
        let updates = crate::updates::UpdateRecord::load(store.directory());
        Self {
            engine_ready: AtomicBool::new(false),
            store,
            settings: Mutex::new(settings),
            credentials,
            client: api::Client::new(),
            embedded_local_secret: Mutex::new(None),
            platform: platform::current(),
            account: Mutex::new(AccountView::default()),
            own_words: Mutex::new(crate::writing::OwnWordCache::default()),
            daily_words: Mutex::new(crate::daily_words::DailyCache::default()),
            panel: Mutex::new(PanelSession::default()),
            local_field_check: Mutex::new(None),
            dictation: Mutex::new(DictationSession::default()),
            shortcuts: Mutex::new(Registered::default()),
            tray: Mutex::new(None),
            pending_page: Mutex::new(None),
            current_program: Mutex::new(None),
            text_epoch: Mutex::new(crate::text_epoch::EpochGate::default()),
            engine_version: Mutex::new(None),
            engine_problem: Mutex::new(None),
            updates: Mutex::new(updates),
            speech_ready: AtomicBool::new(false),
        }
    }

    pub fn settings(&self) -> Settings {
        lock(&self.settings).clone()
    }

    pub fn server(&self) -> Url {
        settings::parse_server_url(&self.settings().server_url)
            .unwrap_or_else(|_| Url::parse(settings::DEFAULT_SERVER_URL).expect("default server URL is valid"))
    }

    pub fn origin(&self) -> String {
        settings::origin_string(&self.server())
    }

    pub fn set_embedded_local_secret(&self, secret: Option<String>) {
        *lock(&self.embedded_local_secret) = secret;
    }

    pub fn session(&self) -> Option<Session> {
        let server = self.server();
        let stored = self.credentials.load(&settings::origin_string(&server))?;
        // A development cookie name no longer fits a production server (and
        // the other way round): the session is read with the name the server
        // uses for this address, which `getSessionCookieName` derives the same
        // way. A refusal then starts a fresh local session.
        let cookie_name = match (stored.cookie_name.as_str(), server.port()) {
            ("glossy_session_3000", Some(3000)) => "glossy_session".to_owned(),
            (name, _) => name.to_owned(),
        };
        Some(Session { server, token: stored.token, cookie_name, owned: stored.owned })
    }

    /// The session, or a new local session when the stored one no longer works. A
    /// server that changes its cookie name (a production build without the
    /// port suffix) or loses the local session must not leave the app stuck.
    pub async fn session_or_local_session(&self) -> Option<Session> {
        let Some(session) = self.session() else {
            self.create_local_session().await?;
            return self.session();
        };
        match self.client.me(&session).await {
            Err(error) if error.is_unauthorized() => {
                log::info!("[gloss] stored session refused ({}); creating a local session", session.cookie_name);
                self.credentials.delete(&settings::origin_string(&session.server));
                self.create_local_session().await?;
                self.session()
            }
            _ => Some(session),
        }
    }

    /// Creates this computer's local learner session and stores it.
    pub async fn create_local_session(&self) -> Option<Session> {
        let secret = lock(&self.embedded_local_secret).clone()?;
        let server = self.server();
        let origin = settings::origin_string(&server);
        match self.client.create_local_session(&server, &secret).await {
            Ok((cookie_name, token)) => {
                log::info!("[gloss] local learner session created (cookie {cookie_name})");
                self.credentials.save(
                    &origin,
                    &crate::credentials::StoredSession {
                        token: token.clone(),
                        cookie_name: cookie_name.clone(),
                        owned: true,
                    },
                );
                Some(Session { server, token, cookie_name, owned: true })
            }
            Err(error) => {
                log::info!("[gloss] local learner session not created: {}", error.learner_message(&origin));
                None
            }
        }
    }

    /// The sentence for a failed request. Without a session the cause may be
    /// the saved data, and then that is what the person hears.
    pub fn error_message(&self, error: &ApiError) -> String {
        match (error, *lock(&self.engine_problem)) {
            (ApiError::Unauthorized, Some(problem)) => problem.to_owned(),
            _ => error.learner_message(&self.origin()),
        }
    }

    /// Runs `change` on the account view and tells the windows, so a live
    /// state (the key being held) reaches the settings window at once.
    pub fn update_account(&self, change: impl FnOnce(&mut AccountView)) {
        change(&mut lock(&self.account));
    }

    /// The menu bar row for missing access, or None while gloss may work.
    pub fn access_row(&self, front: Option<&str>) -> Option<String> {
        crate::accessibility::menu_row(self.platform.as_ref(), front)
    }

    /// The version to offer; nothing while the person has the check off.
    pub fn new_version(&self) -> Option<String> {
        if !self.settings().check_for_updates {
            return None;
        }
        lock(&self.updates).newer_than(env!("CARGO_PKG_VERSION"))
    }

    pub fn overview(&self) -> Overview {
        Overview {
            settings: self.settings(),
            current_program: lock(&self.current_program).clone(),
            available_programs: self.platform.running_app_names(),
            account: lock(&self.account).clone(),
            os: platform::os_name(),
            accessibility: self.platform.accessibility(),
            access_section: crate::accessibility::section_name(self.platform.access_per_app()),
            microphone: self.platform.microphone(),
            shortcut_error: lock(&self.shortcuts).error.clone(),
            input_monitoring: crate::push_to_talk::state(),
            version: env!("CARGO_PKG_VERSION"),
            build: option_env!("GLOSS_BUILD").filter(|build| !build.is_empty()),
            engine_version: lock(&self.engine_version).clone(),
            engine_problem: *lock(&self.engine_problem),
            new_version: self.new_version(),
            version_checked: lock(&self.updates).current_at(settings::now_epoch()),
            problem: crate::problem::json(),
            #[cfg(target_os = "macos")]
            extension_link: crate::browser_ownership::global_registry()
                .extension_link(self.engine_ready.load(std::sync::atomic::Ordering::Acquire)),
        }
    }
}

/// Tells the settings window and the tray that something changed.
pub fn publish(app: &AppHandle) {
    let state = app.state::<AppState>();
    crate::daily_words::clear_if_unavailable(app);
    let _ = app.emit_to("settings", "overview", state.overview());
    crate::tray::refresh(app);
}

/// Asks the server who the stored session belongs to and updates the view.
pub async fn refresh_account(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !state.engine_ready.load(Ordering::Acquire) {
        publish(app);
        return;
    }
    let origin = state.origin();
    let meta = state.client.meta(&state.server()).await;
    let update = meta.as_ref().and_then(|meta| crate::compat::update_notice(meta, env!("CARGO_PKG_VERSION")));
    let reached = meta.is_some();
    if let Some(meta) = meta {
        *lock(&state.engine_version) = Some(meta.server);
    }
    let mut view = match state.session() {
        None => AccountView { remembered: state.credentials.is_persistent(), ..AccountView::default() },
        Some(session) => match state.client.me(&session).await {
            Ok(me) => signed_in_view(&me, state.credentials.is_persistent()),
            Err(error) if error.is_unauthorized() => {
                state.credentials.delete(&origin);
                AccountView {
                    notice: Some("Your workspace has ended. Try again to reconnect.".into()),
                    remembered: state.credentials.is_persistent(),
                    ..AccountView::default()
                }
            }
            Err(error) => {
                let previous = lock(&state.account).clone();
                AccountView {
                    signed_in: true,
                    notice: Some(error.learner_message(&origin)),
                    remembered: state.credentials.is_persistent(),
                    ..previous
                }
            }
        },
    };
    // Only an answer about versions may change what the window says about them.
    if reached {
        crate::problem::note_update(update);
    }
    // A mismatch explains every other problem, so it is the one to show.
    if let Some(notice) = update {
        view.notice = Some(notice.into());
    }
    *lock(&state.account) = view;
    publish(app);
    // Fresh words after the account is ready. The fetch runs on its own
    // thread and republishes; publish itself never asks for a refresh, so
    // there is no recursion through the tray.
    crate::daily_words::request_refresh(app);
}

fn signed_in_view(me: &api::MeResponse, remembered: bool) -> AccountView {
    let notice = if me.access_mode == "byok" {
        Some("This workspace uses your own OpenRouter key, which the desktop app cannot send yet.".into())
    } else if !me.ai_enabled {
        Some("Cloud checking is switched off on this server right now.".into())
    } else {
        None
    };
    AccountView {
        signed_in: true,
        display_name: Some(me.learner.display_name.clone()),
        access_mode: Some(me.access_mode.clone()),
        ai_enabled: Some(me.ai_enabled),
        checks: me.quotas.get("proofread").copied(),
        dictation_seconds: me.quotas.get("asrSeconds").copied(),
        notice,
        remembered,
        ..AccountView::default()
    }
}

/// A session that works: the stored one, or a fresh local session when the
/// engine refused it (for example, after a cookie name change). `None` only
/// when the local engine cannot provide a session.
pub async fn working_session(state: &AppState) -> Option<Session> {
    if !state.engine_ready.load(Ordering::Acquire) {
        return None;
    }
    let session = state.session_or_local_session().await?;
    state.credentials.save(
        &settings::origin_string(&session.server),
        &crate::credentials::StoredSession {
            token: session.token.clone(),
            cookie_name: session.cookie_name.clone(),
            owned: session.owned,
        },
    );
    Some(session)
}

/// After a request answered `unauthorized`, the stored token is useless.
pub fn forget_session_if_unauthorized(app: &AppHandle, error: &ApiError) {
    if !error.is_unauthorized() {
        return;
    }
    let state = app.state::<AppState>();
    state.credentials.delete(&state.origin());
    *lock(&state.account) = AccountView {
        notice: Some("Your workspace has ended. Try again to reconnect.".into()),
        remembered: state.credentials.is_persistent(),
        ..AccountView::default()
    };
    publish(app);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_overview_carries_the_recorded_problem() {
        let directory = std::env::temp_dir().join(format!("gloss-overview-problem-{}", std::process::id()));
        let state = AppState::new(SettingsStore::new(&directory));
        // The local record is per thread in tests, so other tests cannot clear it.
        crate::problem::set_local_failed(true);
        let view = serde_json::to_value(state.overview()).unwrap();
        crate::problem::set_local_failed(false);
        assert!(view["problem"]["kind"].is_string(), "{view}");
        let _ = std::fs::remove_dir_all(&directory);
    }
}
