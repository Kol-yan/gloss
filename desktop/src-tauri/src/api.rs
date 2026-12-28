//! Client for the gloss server API. The types mirror the parts of
//! `src/shared/contracts.ts` this app uses; a response that does not parse is
//! treated as a bad response, never guessed.
//!
//! There is no guest sign-in. On first launch the app creates one stable
//! local learner through `POST /api/access/local/desktop`; the app keeps its
//! cookie and the extension receives the session through the browser link.
//! The invite helpers below are kept for the offline round-trip test only.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use reqwest::header::{
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, COOKIE, HeaderMap, HeaderName, HeaderValue, SET_COOKIE,
};
use reqwest::{Method, RequestBuilder, StatusCode, redirect};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::credentials::looks_like_token;
use crate::provider_keys::ProviderKeyCredential;

pub const SESSION_COOKIE: &str = "glossy_session";
const MAX_LEARNING_JOURNAL_BYTES: usize = 8 * 1024 * 1024;

pub struct LearningJournalDownload {
    pub file_name: String,
    pub contents: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningJournalImportResult {
    pub imported: usize,
    pub already_present: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SuggestionCategory {
    Error,
    Expression,
    /// Also any category a newer server adds: one unknown word must not cost
    /// the learner the whole answer. An optional improvement is the safe
    /// reading, because it is never preselected and never counted as the
    /// learner's mistake.
    #[serde(other)]
    Style,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub id: String,
    pub source: String,
    pub category: SuggestionCategory,
    pub start: usize,
    pub end: usize,
    pub original: String,
    pub replacement: String,
    pub reason: String,
    pub meaning_change: bool,
    pub meaning: Option<String>,
    #[serde(default)]
    pub ipa: Option<String>,
    /// The server decision key of a model fix: dismissals are remembered by
    /// it across clients and restarts. Absent on older servers and local fixes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_key: Option<String>,
    /// "learning" for a word the learner is learning; absent for fixes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// That word and its place in the order words are offered. Only the
    /// shared check core in the webview reads it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word: Option<serde_json::Value>,
    /// Set by the shared check core: the suggestion waits in the window and
    /// gets no line in the text.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub quiet: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct QuotaState {
    pub used: f64,
    pub limit: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofreadResponse {
    pub text_hash: String,
    pub suggestions: Vec<Suggestion>,
    pub quota: QuotaState,
    /// Zero-based positions, in request sentence order, of sentences a
    /// memory-only lookup could not answer from memory. Required on every
    /// memory-only answer and absent otherwise.
    #[serde(default)]
    pub unknown: Option<Vec<usize>>,
    /// Positions a memory-only lookup answered from before the last change of
    /// the check. Newer servers only; the webview may send them once more.
    #[serde(default)]
    pub outdated: Option<Vec<usize>>,
    /// A sentence stayed out of AI because it has a key or a card number.
    #[serde(default)]
    pub held_back: Option<bool>,
    /// Check-memory revisions carried on newer proofread replies: the text
    /// epoch, the dismissal revision and the settings revision. Optional so
    /// older servers keep working unchanged.
    #[serde(default)]
    pub text_epoch: Option<u64>,
    #[serde(default)]
    pub decisions_revision: Option<u64>,
    #[serde(default)]
    pub settings_revision: Option<String>,
}

/// `GET /api/check-memory/state`: both revisions and the epoch, no text.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckMemoryState {
    pub text_epoch: u64,
    pub decisions_revision: u64,
    #[serde(default)]
    pub settings_revision: Option<String>,
}

/// `GET /api/check-memory/dismissed?since=N`: dismissal keys added since the
/// caller's known revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckMemoryDismissed {
    pub text_epoch: u64,
    pub decisions_revision: u64,
    #[serde(default)]
    pub keys: Vec<String>,
}

/// One applied edit relative to its sentence, for `POST /api/check-memory/applied`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckMemoryAppliedEdit {
    pub start: usize,
    pub end: usize,
    pub replacement: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeLearner {
    #[serde(default)]
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeResponse {
    pub learner: MeLearner,
    pub access_mode: String,
    pub ai_enabled: bool,
    pub quotas: HashMap<String, QuotaState>,
    /// The server's text epoch for this learner: bumped by "forget my
    /// texts". Missing on older servers; then the epoch is unknown.
    #[serde(default)]
    pub text_epoch: Option<u64>,
}

/// The answer of "forget my texts" and of one status poll: the new epoch
/// and the operation id while the physical erase is still pending.
#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetTextsResult {
    pub status: String,
    #[serde(default)]
    pub operation_id: Option<u64>,
    #[serde(default)]
    pub epoch: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationResponse {
    /// Punctuated, fillers removed, the learner's words unchanged; equal to
    /// the raw transcript when the clean-up step was unavailable.
    pub text: String,
    /// Editing is switched on, but the text is as it was heard.
    #[serde(default)]
    pub unedited: bool,
    #[serde(default)]
    pub counted_words: Vec<DictationWordUse>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationWordUse {
    pub word: String,
    pub use_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnWord {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayWordFull {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub used_today: bool,
}

impl TodayWordFull {
    pub fn to_cached(&self) -> crate::daily_words::CachedWord {
        crate::daily_words::CachedWord { text: self.text.clone(), used_today: self.used_today }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WordsTodayResponse {
    #[serde(default)]
    pub words: Vec<TodayWordFull>,
    #[serde(default)]
    pub own_words: Vec<OwnWord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WritingEventKind {
    IndependentWriting,
    AssistedUse,
    OwnWordWrong,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgramKind {
    Browser,
    Mail,
    Chat,
    Documents,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingEvent {
    pub word_id: String,
    pub kind: WritingEventKind,
    pub day: String,
    pub occurred_at: String,
    pub program_kind: ProgramKind,
}

/// One event the server accepted. The service echoes each accepted event once
/// per request: in-request repeats collapse to a single entry, and unknown,
/// hidden or foreign word ids are absent. The day lets the app refresh only
/// for a word counted today.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedWritingEvent {
    pub word_id: String,
    pub kind: WritingEventKind,
    pub day: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct WritingEventsResponse {
    #[serde(default)]
    pub recorded: Vec<RecordedWritingEvent>,
}

impl WritingEventsResponse {
    /// Today's words mark a word only after independent writing; assisted
    /// use never changes the `used_today` flag the menu and island show.
    #[cfg(test)]
    pub fn counted_independent_use(&self) -> bool {
        self.recorded.iter().any(|event| event.kind == WritingEventKind::IndependentWriting)
    }

    /// The refresh trigger: an accepted independent use for the current UTC
    /// day. An old-day echo cannot change today's menu or island.
    pub fn counted_independent_use_on(&self, day: &str) -> bool {
        self.recorded.iter().any(|event| event.kind == WritingEventKind::IndependentWriting && event.day == day)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpeechStreamAudioEncoding {
    #[serde(rename = "PCM_16KHZ")]
    Pcm16Khz,
    #[serde(rename = "PCM_24KHZ")]
    Pcm24Khz,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechStreamErrorCode {
    BatchTranscriptionRequired,
    AiDisabled,
    BudgetExhausted,
    QuotaExceeded,
    RateLimited,
    InvalidAudio,
    InvalidSequence,
    DurationLimit,
    AudioIncomplete,
    ProviderKeyRejected,
    ProviderUnavailable,
    SessionExpired,
    Internal,
}

impl SpeechStreamErrorCode {
    fn as_str(self) -> &'static str {
        match self {
            Self::BatchTranscriptionRequired => "batch_transcription_required",
            Self::AiDisabled => "ai_disabled",
            Self::BudgetExhausted => "budget_exhausted",
            Self::QuotaExceeded => "quota_exceeded",
            Self::RateLimited => "rate_limited",
            Self::InvalidAudio => "invalid_audio",
            Self::InvalidSequence => "invalid_sequence",
            Self::DurationLimit => "duration_limit",
            Self::AudioIncomplete => "audio_incomplete",
            Self::ProviderKeyRejected => "provider_key_rejected",
            Self::ProviderUnavailable => "provider_unavailable",
            Self::SessionExpired => "session_expired",
            Self::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type")]
pub enum SpeechStreamEvent {
    Ready {
        id: u64,
        #[serde(rename = "recordingId")]
        recording_id: String,
        #[serde(rename = "audioEncoding")]
        audio_encoding: SpeechStreamAudioEncoding,
        #[serde(rename = "maxDurationSeconds")]
        max_duration_seconds: u32,
    },
    Partial {
        id: u64,
        text: String,
    },
    Final {
        id: u64,
        text: String,
        #[serde(rename = "rawText")]
        raw_text: String,
        cleaned: bool,
        #[serde(default)]
        unedited: bool,
        #[serde(rename = "durationSeconds")]
        duration_seconds: f64,
        #[serde(default, rename = "countedWords")]
        counted_words: Vec<DictationWordUse>,
    },
    Error {
        id: u64,
        code: SpeechStreamErrorCode,
        message: String,
    },
}

impl SpeechStreamEvent {
    fn id(&self) -> u64 {
        match self {
            Self::Ready { id, .. } | Self::Partial { id, .. } | Self::Final { id, .. } | Self::Error { id, .. } => *id,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeechStreamEventsResponse {
    pub events: Vec<SpeechStreamEvent>,
    pub next_event_id: u64,
}

/// Local generation and server UUID are separate on purpose: UI callbacks
/// are fenced by `generation`, while the HTTP bridge is addressed by UUID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpeechStreamSession {
    generation: u64,
    session_id: Uuid,
    recording_id: Uuid,
    max_duration_seconds: u32,
}

impl SpeechStreamSession {
    #[cfg(test)]
    pub fn generation(&self) -> u64 {
        self.generation
    }

    #[cfg(test)]
    pub fn recording_id(&self) -> Uuid {
        self.recording_id
    }

    pub fn max_duration_seconds(&self) -> u32 {
        self.max_duration_seconds
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpeechStreamControlStatus {
    Stopping,
    Cancelled,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeechStreamStartRequest {
    recording_id: String,
    audio_encoding: SpeechStreamAudioEncoding,
    max_duration_seconds: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpeechStreamStartResponse {
    session_id: String,
    recording_id: String,
    audio_encoding: SpeechStreamAudioEncoding,
    max_duration_seconds: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpeechStreamAudioResponse {
    accepted_through: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeechStreamStopRequest {
    last_audio_sequence: i64,
}

#[derive(Deserialize)]
struct SpeechStreamControlResponse {
    status: SpeechStreamControlStatus,
}

#[derive(Deserialize)]
struct SpeechStreamEventsWireResponse {
    events: Vec<SpeechStreamEvent>,
    #[serde(rename = "nextEventId")]
    next_event_id: u64,
}

#[derive(Deserialize)]
struct SpeechStreamHttpErrorBody {
    #[serde(rename = "type")]
    kind: String,
    code: SpeechStreamErrorCode,
    message: String,
}

#[derive(Debug, Deserialize)]
struct ApiErrorBody {
    error: ApiErrorDetail,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorDetail {
    code: String,
    message: String,
    #[serde(default)]
    retry_at: Option<u64>,
    #[serde(default)]
    fallback_configured: Option<bool>,
    /// The provider's display name, sent only with a rejected key.
    #[serde(default)]
    provider: Option<String>,
    /// The server's text epoch, sent only with `texts_forgotten`.
    #[serde(default)]
    text_epoch: Option<u64>,
}

#[derive(Debug, Clone, thiserror::Error)]
pub enum ApiError {
    /// The server answered with its own error code and learner-safe message.
    #[error("{message}")]
    Server { code: String, message: String },
    /// The writing provider is temporarily paused. The deadline is supplied
    /// by the server as a Unix timestamp in milliseconds, never provider text.
    #[error("provider paused")]
    ProviderPaused { retry_at_ms: u64, fallback_configured: Option<bool> },
    /// The server forgot the learner's texts (a newer text epoch). Ambient
    /// sends must stop until a fresh qualifying action authorizes an exact
    /// scope; the epoch itself travels here so the client learns it at once.
    #[error("texts forgotten")]
    TextsForgotten { epoch: u64 },
    #[error("network")]
    Network,
    #[error("bad response")]
    BadResponse,
    /// The server refused the session and no new one could be made.
    #[error("unauthorized")]
    Unauthorized,
    #[cfg(test)]
    #[error("invalid invite")]
    InvalidInvite,
}

impl ApiError {
    /// A short fixed label for log lines. The server's own code is kept when it
    /// is a plain lowercase word (at most 40 characters); the message and any
    /// other detail never reach the log.
    pub fn log_code(&self) -> String {
        match self {
            ApiError::Server { code, .. }
                if !code.is_empty()
                    && code.len() <= 40
                    && code.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_') =>
            {
                code.clone()
            }
            ApiError::Server { .. } => "server_error".into(),
            ApiError::ProviderPaused { .. } => "provider_paused".into(),
            ApiError::TextsForgotten { .. } => "texts_forgotten".into(),
            ApiError::Network => "network".into(),
            ApiError::BadResponse => "bad_response".into(),
            ApiError::Unauthorized => "unauthorized".into(),
            #[cfg(test)]
            ApiError::InvalidInvite => "invalid_invite".into(),
        }
    }

    pub fn is_unauthorized(&self) -> bool {
        matches!(self, ApiError::Server { code, .. } if code == "unauthorized")
    }

    /// A short sentence for the learner. Server messages are already written
    /// for learners; everything else gets a fixed sentence, never raw details.
    pub fn learner_message(&self, origin: &str) -> String {
        match self {
            ApiError::ProviderPaused { .. } => {
                "AI checks are paused for now. Spelling and grammar checks still work.".into()
            }
            ApiError::Server { code, .. } if code == "unauthorized" => {
                "Your workspace has ended. Try again to reconnect.".into()
            }
            ApiError::Server { code, .. } if matches!(code.as_str(), "quota_exceeded" | "budget_exhausted") => {
                "Today's free checks are used up. Try again tomorrow.".into()
            }
            ApiError::Server { code, .. } if code == "provider_key_missing" => {
                "Add the provider key in gloss Settings, Providers.".into()
            }
            ApiError::Server { code, .. } if code == "model_not_selected" => {
                "Choose a model in gloss Settings, Models.".into()
            }
            ApiError::Server { code, .. } if code == "provider_key_rejected" => {
                "Check the provider key in gloss Settings, Providers.".into()
            }
            ApiError::TextsForgotten { .. } => "Writing checks were cleared. Choose text to check again.".into(),
            ApiError::Server { message, .. } => message.clone(),
            ApiError::Network => format!("Can't reach gloss at {origin}. Check that the server is running."),
            ApiError::BadResponse => {
                "gloss sent an answer this app does not understand. Is the server up to date?".into()
            }
            ApiError::Unauthorized => {
                "gloss could not start a workspace. Check that the server is reachable and try again.".into()
            }
            #[cfg(test)]
            ApiError::InvalidInvite => "This invite link is not valid any more.".into(),
        }
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

/// Numeric accounting for one proofread dispatch, logged in full in
/// `proofread_request_with_pause` right before the HTTP send. The caller
/// counts; this struct carries no text.
#[derive(Debug, Clone, Copy)]
pub struct ProofreadMeta {
    /// Why this batch goes out: typing, focus, retry, resume, panel, manual.
    pub reason: &'static str,
    /// Sentences in this attempt.
    pub sentences: usize,
    /// Characters of the sent text.
    pub chars: usize,
    /// 1 when the caret sits in a sent sentence without its end mark.
    pub unfinished: u32,
    /// Sentences of the same text already answered in session memory.
    pub cache_hits: u32,
    /// The text epoch the client last synced through `/api/me`. The server
    /// compares it before any reservation or replay; a mismatch answers 409.
    pub known_epoch: u64,
    /// True only for a deliberate check (manual selection, panel scope,
    /// Check again): the one case that may re-authorize an exact scope.
    pub fresh: bool,
    /// True for a cache-only sentence lookup: no model, no budget, no
    /// provider pause or automatic-send throttle, and no `fresh` on the wire.
    pub memory_only: bool,
}

/// Where requests go and who makes them.
#[derive(Clone)]
pub struct Session {
    pub server: Url,
    pub token: String,
    /// The cookie name the server issued. Development servers include their
    /// port in the name so several local workspaces keep separate sessions.
    pub cookie_name: String,
    /// Created by this app from an invite (see `credentials::StoredSession`).
    pub owned: bool,
}

impl Session {
    fn url(&self, path: &str) -> ApiResult<Url> {
        self.server.join(path).map_err(|_| ApiError::BadResponse)
    }

    fn cookie(&self) -> ApiResult<String> {
        // Never place anything but a well-formed token in a header.
        if !looks_like_token(&self.token) || !is_session_cookie_name(&self.cookie_name) {
            return Err(ApiError::Server { code: "unauthorized".into(), message: String::new() });
        }
        Ok(format!("{}={}", self.cookie_name, self.token))
    }
}

#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    /// Whether the engine got any provider key; none before the first sync.
    provider_keys: std::sync::Arc<std::sync::Mutex<Option<bool>>>,
}

const USER_AGENT: &str = concat!("gloss-desktop/", env!("CARGO_PKG_VERSION"));
/// Identifies this app, its version and the platform to the gloss server with
/// every request: `desktop/0.1.0-alpha.1 (macos-arm64)`.
pub fn client_label() -> String {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    format!("desktop/{} ({}-{arch})", env!("CARGO_PKG_VERSION"), std::env::consts::OS)
}
// Model calls can take a while; the server bounds them itself.
const MODEL_TIMEOUT: Duration = Duration::from_secs(90);
const QUICK_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_POLL_TIMEOUT: Duration = Duration::from_secs(25);
const STREAM_RESPONSE_LIMIT: usize = 1024 * 1024;
const STREAM_AUDIO_FRAME_LIMIT: usize = 16 * 1024;
const STREAM_SEQUENCE_LIMIT: u64 = 100_000;
const STREAM_POLL_WAIT_MS: u64 = 20_000;
const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;
const MAX_STREAM_ERROR_MESSAGE_BYTES: usize = 256;

impl Client {
    pub fn new() -> Self {
        let label = HeaderValue::from_str(&client_label()).expect("the client label is plain ASCII");
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .default_headers(HeaderMap::from_iter([(HeaderName::from_static("x-gloss-client"), label)]))
            .connect_timeout(Duration::from_secs(10))
            // Redirects are read, not followed: the invite flow answers 303
            // and must not carry the session anywhere else.
            .redirect(redirect::Policy::none())
            .build()
            .expect("HTTP client configuration is static");
        Self { http, provider_keys: Default::default() }
    }

    /// Redeems an invite exactly like the invite page's Continue button and
    /// returns the cookie name and session token the server sets.
    #[cfg(test)]
    pub async fn redeem_invite(&self, server: &Url, invite_token: &str) -> ApiResult<(String, String)> {
        if !looks_like_token(invite_token) {
            return Err(ApiError::InvalidInvite);
        }
        let url = server.join(&format!("join/{invite_token}/continue")).map_err(|_| ApiError::InvalidInvite)?;
        let response = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body("")
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;

        let status = response.status();
        if status == StatusCode::SEE_OTHER {
            let location = response.headers().get("location").and_then(|v| v.to_str().ok()).unwrap_or("");
            if location.contains("invite=invalid") {
                return Err(ApiError::InvalidInvite);
            }
            return session_from_set_cookie(
                response.headers().get_all(SET_COOKIE).iter().filter_map(|v| v.to_str().ok()),
            )
            .ok_or(ApiError::BadResponse);
        }
        Err(error_from_response(response).await)
    }

    /// Creates this computer's stable local learner without guest enrollment.
    pub async fn create_local_session(&self, server: &Url, launch_secret: &str) -> ApiResult<(String, String)> {
        if server.scheme() != "http" || server.host_str() != Some("127.0.0.1") || server.port().is_none() {
            return Err(ApiError::BadResponse);
        }
        let url = server.join("api/access/local/desktop").map_err(|_| ApiError::BadResponse)?;
        let response = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .header("Origin", server.origin().ascii_serialization())
            .header("X-Gloss-Local-Secret", launch_secret)
            .body("{}")
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        if !response.status().is_success() {
            return Err(error_from_response(response).await);
        }
        session_from_set_cookie(response.headers().get_all(SET_COOKIE).iter().filter_map(|v| v.to_str().ok()))
            .ok_or(ApiError::BadResponse)
    }

    /// Mints a one-time code that signs the system browser in as this app's
    /// local learner and lands it on `target`. The code is short-lived and
    /// single-use; the browser never sees the app's session token.
    pub async fn create_browser_handoff(&self, server: &Url, launch_secret: &str, target: &str) -> ApiResult<String> {
        if !is_embedded_local_server(server) || !(16..=512).contains(&launch_secret.len()) {
            return Err(ApiError::BadResponse);
        }
        let url = server.join("api/access/local/desktop/handoff").map_err(|_| ApiError::BadResponse)?;
        let response = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .header("Origin", server.origin().ascii_serialization())
            .header("X-Gloss-Local-Secret", launch_secret)
            .body(serde_json::json!({ "to": target }).to_string())
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        if !response.status().is_success() {
            return Err(error_from_response(response).await);
        }
        #[derive(Deserialize)]
        struct Handoff {
            code: String,
        }
        let handoff: Handoff = response.json().await.map_err(|_| ApiError::BadResponse)?;
        if !looks_like_token(&handoff.code) {
            return Err(ApiError::BadResponse);
        }
        Ok(handoff.code)
    }

    /// Which server this is and which clients it works with. `None` from a
    /// server older than the route, or when it does not answer now: neither
    /// stops the app from connecting.
    pub async fn meta(&self, server: &Url) -> Option<crate::compat::ServerMeta> {
        let url = server.join("api/meta").ok()?;
        let response = self.http.get(url).timeout(QUICK_TIMEOUT).send().await.ok()?;
        parse(response).await.ok()
    }

    pub async fn me(&self, session: &Session) -> ApiResult<MeResponse> {
        let response = self
            .http
            .get(session.url("api/me")?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// "Forget my texts": erases the learner's texts on the server and bumps
    /// the text epoch. The caller clears the current cloud work first.
    pub async fn forget_texts(&self, session: &Session) -> ApiResult<ForgetTextsResult> {
        let response = self
            .http
            .post(session.url("api/privacy/forget-texts")?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// Polls one forget operation. Scoped by learner on the server: another
    /// learner's id answers `not_found`, never its status.
    pub async fn forget_status(&self, session: &Session, operation_id: u64) -> ApiResult<ForgetTextsResult> {
        let response = self
            .http
            .get(session.url(&format!("api/privacy/forget-texts/{operation_id}"))?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// `GET /api/check-memory/state` for the polling webview. Numbers and the
    /// settings revision label only; no text ever travels here.
    pub async fn check_memory_state(&self, session: &Session) -> ApiResult<CheckMemoryState> {
        let response = self
            .http
            .get(session.url("api/check-memory/state")?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// `GET /api/check-memory/dismissed?since=N`: keys dismissed since the
    /// caller's known decisions revision.
    pub async fn check_memory_dismissed(&self, session: &Session, since: u64) -> ApiResult<CheckMemoryDismissed> {
        let response = self
            .http
            .get(session.url(&format!("api/check-memory/dismissed?since={since}"))?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// `POST /api/check-memory/dismissed`: remember one dismissal server-side
    /// so it stays hidden in every client until "Forget my texts". The body
    /// carries only the epoch fence and the decision key, never text.
    pub async fn post_check_memory_dismissed(
        &self,
        session: &Session,
        known_epoch: u64,
        decision_key: &str,
    ) -> ApiResult<CheckMemoryState> {
        let body = serde_json::json!({ "knownEpoch": known_epoch, "decisionKey": decision_key });
        let response = self
            .http
            .post(session.url("api/check-memory/dismissed")?)
            .header(COOKIE, session.cookie()?)
            .json(&body)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// `POST /api/check-memory/applied`: tell the server that one normalized
    /// sentence was changed by applying fixes, so the derived answer is
    /// stored engine-side and no client re-checks it with the model. Called
    /// only after the write into the user's field succeeded. `before` is a
    /// single normalized sentence; edit ranges are relative to it.
    pub async fn post_check_memory_applied(
        &self,
        session: &Session,
        known_epoch: u64,
        settings_revision: Option<&str>,
        before: &str,
        edits: &[CheckMemoryAppliedEdit],
    ) -> ApiResult<bool> {
        let mut body = serde_json::json!({
            "knownEpoch": known_epoch,
            "before": before,
            "edits": edits,
        });
        if let Some(revision) = settings_revision {
            body["settingsRevision"] = serde_json::Value::String(revision.to_string());
        }
        let response = self
            .http
            .post(session.url("api/check-memory/applied")?)
            .header(COOKIE, session.cookie()?)
            .json(&body)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        let parsed: serde_json::Value = parse(response).await?;
        Ok(parsed.get("derived").and_then(serde_json::Value::as_bool).unwrap_or(false))
    }

    pub async fn export_learning_journal(&self, session: &Session) -> ApiResult<LearningJournalDownload> {
        let response = self
            .http
            .get(session.url("api/learning/journal")?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        if !response.status().is_success() {
            return Err(error_from_response(response).await);
        }
        let file_name = response
            .headers()
            .get(CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok())
            .and_then(learning_journal_file_name)
            .ok_or(ApiError::BadResponse)?;
        let contents = read_bounded_body(response, MAX_LEARNING_JOURNAL_BYTES).await?;
        Ok(LearningJournalDownload { file_name, contents })
    }

    pub async fn import_learning_journal(
        &self,
        session: &Session,
        contents: &[u8],
    ) -> ApiResult<LearningJournalImportResult> {
        if contents.len() > MAX_LEARNING_JOURNAL_BYTES {
            return Err(ApiError::BadResponse);
        }
        let response = self
            .http
            .post(session.url("api/learning/journal")?)
            .header(COOKIE, session.cookie()?)
            .header(CONTENT_TYPE, "application/json")
            .body(contents.to_vec())
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse(response).await
    }

    /// Returns the authenticated learner's own-word matching list. The
    /// desktop matcher keeps this list local and sends only matched word IDs.
    /// Typed words/today response: the UTC day plus the words with their
    /// used-today state. The menu and the island read this; nothing here
    /// creates a new endpoint. `own_words` keeps its matching-list contract
    /// and reads only that part of the same response.
    pub async fn words_today(&self, session: &Session) -> ApiResult<WordsTodayResponse> {
        let response = self
            .http
            .get(session.url("api/words/today")?)
            .header(COOKIE, session.cookie()?)
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse::<WordsTodayResponse>(response).await
    }

    pub async fn own_words(&self, session: &Session) -> ApiResult<Vec<OwnWord>> {
        self.words_today(session).await.map(|result| result.own_words)
    }

    /// Sends identity-only writing evidence. Field text and document names
    /// never cross this boundary. The answer names the events the server
    /// recorded, which the caller uses to refresh words only when a word was
    /// actually counted.
    pub async fn record_writing_events(
        &self,
        session: &Session,
        events: &[WritingEvent],
    ) -> ApiResult<WritingEventsResponse> {
        let response = self
            .http
            .post(session.url("api/expressions/writing")?)
            .header(COOKIE, session.cookie()?)
            .json(&serde_json::json!({ "events": events }))
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse::<WritingEventsResponse>(response).await
    }

    /// One request to the settings routes of the server. Only `/api/ai-settings`
    /// paths are sent, always to the app's own server, and the answer goes back
    /// to the page as text for the page to read.
    pub async fn ai_settings(
        &self,
        session: &Session,
        method: &str,
        path: &str,
        body: Option<String>,
        launch_secret: Option<&str>,
    ) -> ApiResult<String> {
        if !ai_settings_path_allowed(path) {
            return Err(ApiError::BadResponse);
        }
        let method = match method {
            "GET" => Method::GET,
            "PUT" => Method::PUT,
            "POST" => Method::POST,
            "DELETE" => Method::DELETE,
            _ => return Err(ApiError::BadResponse),
        };
        let url = session.url(path.trim_start_matches('/'))?;
        if url.origin() != session.server.origin() {
            return Err(ApiError::BadResponse);
        }
        let mut request = self.http.request(method, url).header(COOKIE, session.cookie()?).timeout(MODEL_TIMEOUT);
        if is_provider_key_path(path) && is_embedded_local_server(&session.server) {
            if let Some(secret) = launch_secret.filter(|secret| (16..=512).contains(&secret.len())) {
                request = request.header("X-Gloss-Local-Secret", secret);
            }
        }
        if let Some(body) = body {
            request = request.header(CONTENT_TYPE, "application/json").body(body);
        }
        let response = request.send().await.map_err(|_| ApiError::Network)?;
        if !response.status().is_success() {
            return Err(error_from_response(response).await);
        }
        let bytes = response.bytes().await.map_err(|_| ApiError::Network)?;
        // The longest answer is a full dictionary: 10,000 words.
        if bytes.len() > 2 * 1024 * 1024 {
            return Err(ApiError::BadResponse);
        }
        String::from_utf8(bytes.to_vec()).map_err(|_| ApiError::BadResponse)
    }

    pub async fn export_legacy_provider_keys(
        &self,
        session: &Session,
        launch_secret: &str,
    ) -> ApiResult<Vec<ProviderKeyCredential>> {
        let bytes = self
            .embedded_provider_key_request(
                session,
                launch_secret,
                Method::GET,
                "api/desktop/provider-keys/migration",
                None,
            )
            .await?;
        #[derive(Deserialize)]
        struct LegacyResponse {
            credentials: Vec<ProviderKeyCredential>,
        }
        serde_json::from_slice::<LegacyResponse>(&bytes)
            .map(|response| response.credentials)
            .map_err(|_| ApiError::BadResponse)
    }

    pub async fn complete_legacy_provider_key_migration(
        &self,
        session: &Session,
        launch_secret: &str,
        providers: &[String],
    ) -> ApiResult<()> {
        let body =
            serde_json::to_vec(&serde_json::json!({ "providers": providers })).map_err(|_| ApiError::BadResponse)?;
        self.embedded_provider_key_request(
            session,
            launch_secret,
            Method::PUT,
            "api/desktop/provider-keys/migration",
            Some(body),
        )
        .await
        .map(|_| ())
    }

    pub async fn replace_embedded_provider_keys(
        &self,
        session: &Session,
        launch_secret: &str,
        credentials: &[ProviderKeyCredential],
    ) -> ApiResult<()> {
        let body = serde_json::to_vec(&serde_json::json!({ "credentials": credentials }))
            .map_err(|_| ApiError::BadResponse)?;
        self.embedded_provider_key_request(
            session,
            launch_secret,
            Method::PUT,
            "api/desktop/provider-keys",
            Some(body),
        )
        .await?;
        *crate::state::lock(&self.provider_keys) = Some(!credentials.is_empty());
        Ok(())
    }

    /// True once it is certain that no provider is set up on this Mac.
    pub fn needs_provider_key(&self) -> bool {
        *crate::state::lock(&self.provider_keys) == Some(false)
    }

    async fn embedded_provider_key_request(
        &self,
        session: &Session,
        launch_secret: &str,
        method: Method,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> ApiResult<Vec<u8>> {
        if !is_embedded_local_server(&session.server) || !(16..=512).contains(&launch_secret.len()) {
            return Err(ApiError::BadResponse);
        }
        let mut request = self
            .http
            .request(method, session.url(path)?)
            .header(COOKIE, session.cookie()?)
            .header("X-Gloss-Local-Secret", launch_secret)
            .header("Cache-Control", "no-store")
            .timeout(QUICK_TIMEOUT);
        if let Some(body) = body {
            request = request.header(CONTENT_TYPE, "application/json").body(body);
        }
        let response = request.send().await.map_err(|_| ApiError::Network)?;
        if !response.status().is_success() {
            return Err(error_from_response(response).await);
        }
        let bytes = response.bytes().await.map_err(|_| ApiError::Network)?;
        if bytes.len() > 256 * 1024 {
            return Err(ApiError::BadResponse);
        }
        Ok(bytes.to_vec())
    }

    pub async fn proofread(&self, session: &Session, text: &str, meta: ProofreadMeta) -> ApiResult<ProofreadResponse> {
        self.proofread_request(session, text, None, meta).await
    }

    pub async fn proofread_sentences(
        &self,
        session: &Session,
        text: &str,
        sentences: &[String],
        meta: ProofreadMeta,
    ) -> ApiResult<ProofreadResponse> {
        self.proofread_request(session, text, Some(sentences), meta).await
    }

    async fn proofread_request(
        &self,
        session: &Session,
        text: &str,
        sentences: Option<&[String]>,
        meta: ProofreadMeta,
    ) -> ApiResult<ProofreadResponse> {
        self.proofread_request_with_pause(
            session,
            text,
            sentences,
            meta,
            crate::auto_check::runtime::provider_pause_retry_at_ms(),
        )
        .await
    }

    async fn proofread_request_with_pause(
        &self,
        session: &Session,
        text: &str,
        sentences: Option<&[String]>,
        meta: ProofreadMeta,
        provider_pause_until_ms: Option<u64>,
    ) -> ApiResult<ProofreadResponse> {
        // A memory-only lookup never reaches the model provider, so a model
        // pause must not stop it.
        if !meta.memory_only {
            if let Some(retry_at_ms) = provider_pause_until_ms {
                return Err(ApiError::ProviderPaused { retry_at_ms, fallback_configured: None });
            }
        }
        let memory_sentences = if meta.memory_only { Some(sentences.ok_or(ApiError::BadResponse)?) } else { None };
        // The id lets the server answer a retried request from its record.
        // `knownEpoch` travels on every proofread so the server can fence
        // forgotten texts before any reservation; `fresh` only on a
        // deliberate check (manual selection, panel scope, Check again).
        // A memory-only lookup carries its sentences, knownEpoch and flag,
        // and deliberately omits text.
        let mut body = if let Some(sentences) = memory_sentences {
            serde_json::json!({
                "requestId": uuid::Uuid::new_v4().to_string(),
                "memoryOnly": true,
                "sentences": sentences,
                "knownEpoch": meta.known_epoch,
            })
        } else {
            match sentences {
                Some(sentences) => serde_json::json!({
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "text": text,
                    "sentences": sentences,
                    "knownEpoch": meta.known_epoch,
                }),
                None => serde_json::json!({
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "text": text,
                    "knownEpoch": meta.known_epoch,
                }),
            }
        };
        if meta.fresh && !meta.memory_only {
            body["fresh"] = serde_json::json!(true);
        }
        let started = Instant::now();
        let request = self
            .http
            .post(session.url("api/proofread")?)
            .header(COOKIE, session.cookie()?)
            .json(&body)
            .timeout(MODEL_TIMEOUT);
        // One numeric line per real HTTP attempt, after the pause, session,
        // URL and cookie checks above and immediately before `.send()`.
        // Retries get their own line. Counts only, never text.
        if meta.memory_only {
            log::info!(
                "[gloss] memory lookup reason={} sentences={} chars={}",
                meta.reason,
                meta.sentences,
                meta.chars
            );
        } else {
            log::info!(
                "[gloss] model request reason={} sentences={} chars={} unfinished={}",
                meta.reason,
                meta.sentences,
                meta.chars,
                meta.unfinished
            );
            log::info!("[gloss] cache hits={} sent={}", meta.cache_hits, meta.sentences);
        }
        let response = request.send().await.map_err(|_| {
            log::info!("[gloss] proofread: HTTP status=unavailable elapsed_ms={}", started.elapsed().as_millis());
            ApiError::Network
        })?;
        let status = response.status().as_u16();
        let parsed = parse::<ProofreadResponse>(response).await;
        // A memory-only answer must carry `unknown` (possibly empty) with
        // every index inside the requested sentences.
        let result = match parsed {
            Ok(response)
                if meta.memory_only
                    && !response.unknown.as_ref().is_some_and(|unknown| {
                        unknown.iter().all(|&index| index < memory_sentences.map_or(0, |sentences| sentences.len()))
                    }) =>
            {
                Err(ApiError::BadResponse)
            }
            other => other,
        };
        log::info!("[gloss] proofread: HTTP status={status} elapsed_ms={}", started.elapsed().as_millis());
        if let Err(ApiError::ProviderPaused { retry_at_ms, fallback_configured }) = &result {
            crate::auto_check::runtime::note_provider_pause(*retry_at_ms, *fallback_configured);
        }
        result
    }

    /// Records that the learner accepted a suggestion; this is what turns an
    /// applied fix into assisted use on the server.
    pub async fn record_decision(
        &self,
        session: &Session,
        suggestion_id: &str,
        decision: &str,
        text_hash: &str,
    ) -> ApiResult<()> {
        let mut url = session.url("api/suggestions/")?;
        url.path_segments_mut().map_err(|_| ApiError::BadResponse)?.pop_if_empty().push(suggestion_id);
        let response = self
            .http
            .post(url)
            .header(COOKIE, session.cookie()?)
            .json(&serde_json::json!({ "decision": decision, "textHash": text_hash }))
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse::<serde_json::Value>(response).await.map(|_| ())
    }

    /// `wav` must be RIFF/WAVE mono 16-bit PCM at 16 kHz (see `wav.rs`).
    pub async fn dictate(&self, session: &Session, wav: Vec<u8>) -> ApiResult<DictationResponse> {
        let part = reqwest::multipart::Part::bytes(wav)
            .file_name("dictation.wav")
            .mime_str("audio/wav")
            .map_err(|_| ApiError::BadResponse)?;
        let form = reqwest::multipart::Form::new().part("audio", part);
        let response = self
            .http
            .post(session.url("api/speech/dictate")?)
            .header(COOKIE, session.cookie()?)
            .multipart(form)
            .timeout(MODEL_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        log::info!("[gloss] POST /api/speech/dictate {}", response.status().as_u16());
        parse(response).await
    }

    /// Opens one hosted realtime recording. The UUID is generated here and
    /// never derived from the local UI generation counter.
    pub async fn start_speech_stream(
        &self,
        session: &Session,
        generation: u64,
        max_duration_seconds: u32,
    ) -> ApiResult<SpeechStreamSession> {
        if !matches!(max_duration_seconds, 300 | 900 | 1800) {
            return Err(ApiError::BadResponse);
        }
        let recording_id = Uuid::new_v4();
        let recording_id_text = recording_id.hyphenated().to_string();
        let request = SpeechStreamStartRequest {
            recording_id: recording_id_text.clone(),
            audio_encoding: SpeechStreamAudioEncoding::Pcm16Khz,
            max_duration_seconds,
        };
        let url = speech_stream_url(session, None, None)?;
        let request = with_stream_headers(self.http.post(url), session)?.json(&request).timeout(QUICK_TIMEOUT);
        let response = request.send().await.map_err(|_| ApiError::Network)?;
        let response: SpeechStreamStartResponse = parse_speech_response(response, StatusCode::CREATED).await?;
        let session_id = Uuid::parse_str(&response.session_id).map_err(|_| ApiError::BadResponse)?;
        if session_id.hyphenated().to_string() != response.session_id.to_ascii_lowercase()
            || response.recording_id != recording_id_text
            || response.audio_encoding != SpeechStreamAudioEncoding::Pcm16Khz
            || response.max_duration_seconds == 0
            || response.max_duration_seconds > max_duration_seconds
        {
            return Err(ApiError::BadResponse);
        }
        Ok(SpeechStreamSession {
            generation,
            session_id,
            recording_id,
            max_duration_seconds: response.max_duration_seconds,
        })
    }

    /// Sends exactly one ordered PCM16LE frame. This method never retries a
    /// request: a lost acknowledgment fails the recording closed.
    pub async fn send_speech_audio(
        &self,
        session: &Session,
        stream: &SpeechStreamSession,
        sequence: u64,
        pcm16_le: &[u8],
    ) -> ApiResult<u64> {
        if sequence > STREAM_SEQUENCE_LIMIT
            || pcm16_le.is_empty()
            || pcm16_le.len() % 2 != 0
            || pcm16_le.len() > STREAM_AUDIO_FRAME_LIMIT
        {
            return Err(ApiError::BadResponse);
        }
        let url = speech_stream_url(session, Some(stream), Some("audio"))?;
        let request = with_stream_headers(self.http.post(url), session)?
            .header(CONTENT_TYPE, "application/octet-stream")
            .header(CONTENT_LENGTH, pcm16_le.len().to_string())
            .header("X-Audio-Sequence", sequence.to_string())
            .body(pcm16_le.to_vec())
            .timeout(QUICK_TIMEOUT);
        let response = request.send().await.map_err(|_| ApiError::Network)?;
        let response: SpeechStreamAudioResponse = parse_speech_response(response, StatusCode::ACCEPTED).await?;
        if response.accepted_through != sequence {
            return Err(ApiError::BadResponse);
        }
        Ok(response.accepted_through)
    }

    /// Polls one bounded event response. Partials are cumulative replacements;
    /// callers should replace their displayed text with the newest Partial.
    pub async fn poll_speech_events(
        &self,
        session: &Session,
        stream: &SpeechStreamSession,
        after: u64,
    ) -> ApiResult<SpeechStreamEventsResponse> {
        if after > MAX_SAFE_INTEGER {
            return Err(ApiError::BadResponse);
        }
        let mut url = speech_stream_url(session, Some(stream), Some("events"))?;
        url.query_pairs_mut()
            .append_pair("after", &after.to_string())
            .append_pair("waitMs", &STREAM_POLL_WAIT_MS.to_string());
        let request = with_stream_headers(self.http.get(url), session)?.timeout(STREAM_POLL_TIMEOUT);
        let response = request.send().await.map_err(|_| ApiError::Network)?;
        let wire: SpeechStreamEventsWireResponse = parse_speech_response(response, StatusCode::OK).await?;
        let mut previous = after;
        for event in &wire.events {
            let id = event.id();
            if id <= previous || id > MAX_SAFE_INTEGER {
                return Err(ApiError::BadResponse);
            }
            if let SpeechStreamEvent::Ready { recording_id, audio_encoding, max_duration_seconds, .. } = event
                && (recording_id != &stream.recording_id.hyphenated().to_string()
                    || *audio_encoding != SpeechStreamAudioEncoding::Pcm16Khz
                    || *max_duration_seconds != stream.max_duration_seconds)
            {
                return Err(ApiError::BadResponse);
            }
            if let SpeechStreamEvent::Final { duration_seconds, .. } = event
                && (!duration_seconds.is_finite() || *duration_seconds < 0.0)
            {
                return Err(ApiError::BadResponse);
            }
            if let SpeechStreamEvent::Error { message, .. } = event
                && (message.trim().is_empty() || message.len() > MAX_STREAM_ERROR_MESSAGE_BYTES)
            {
                return Err(ApiError::BadResponse);
            }
            previous = id;
        }
        if wire.next_event_id != previous || wire.next_event_id > MAX_SAFE_INTEGER {
            return Err(ApiError::BadResponse);
        }
        Ok(SpeechStreamEventsResponse { events: wire.events, next_event_id: wire.next_event_id })
    }

    /// Seals audio delivery after all acknowledged frames. `-1` means there
    /// were no audio frames. Poll for Final/Error after this returns.
    #[cfg(test)]
    pub async fn stop_speech_stream(
        &self,
        session: &Session,
        stream: &SpeechStreamSession,
        last_audio_sequence: i64,
    ) -> ApiResult<SpeechStreamControlStatus> {
        self.stop_speech_stream_with_status(session, stream, last_audio_sequence).await.1
    }

    /// The same stop request, also returning the HTTP status of the answer
    /// for the dictation log; `None` when no HTTP answer arrived (the request
    /// was refused before sending or the connection failed).
    pub async fn stop_speech_stream_with_status(
        &self,
        session: &Session,
        stream: &SpeechStreamSession,
        last_audio_sequence: i64,
    ) -> (Option<u16>, ApiResult<SpeechStreamControlStatus>) {
        if !(-1..=STREAM_SEQUENCE_LIMIT as i64).contains(&last_audio_sequence) {
            return (None, Err(ApiError::BadResponse));
        }
        let request = match speech_stream_url(session, Some(stream), Some("stop"))
            .and_then(|url| with_stream_headers(self.http.post(url), session))
        {
            Ok(request) => request,
            Err(error) => return (None, Err(error)),
        };
        let response =
            match request.json(&SpeechStreamStopRequest { last_audio_sequence }).timeout(QUICK_TIMEOUT).send().await {
                Ok(response) => response,
                Err(_) => return (None, Err(ApiError::Network)),
            };
        let status = response.status().as_u16();
        let result = match parse_speech_response::<SpeechStreamControlResponse>(response, StatusCode::ACCEPTED).await {
            Ok(response) if response.status == SpeechStreamControlStatus::Stopping => Ok(response.status),
            Ok(_) => Err(ApiError::BadResponse),
            Err(error) => Err(error),
        };
        (Some(status), result)
    }

    /// Cancels a stream in a separate request; callers can dispatch this while
    /// an audio send or event poll is still in flight.
    pub async fn cancel_speech_stream(
        &self,
        session: &Session,
        stream: &SpeechStreamSession,
    ) -> ApiResult<SpeechStreamControlStatus> {
        let url = speech_stream_url(session, Some(stream), Some("cancel"))?;
        let response = with_stream_headers(self.http.post(url), session)?
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        let response: SpeechStreamControlResponse = parse_speech_response(response, StatusCode::ACCEPTED).await?;
        if response.status != SpeechStreamControlStatus::Cancelled {
            return Err(ApiError::BadResponse);
        }
        Ok(response.status)
    }

    /// Ends the session on the server. The access routes accept only an empty
    /// JSON object.
    #[cfg(test)]
    pub async fn sign_out(&self, session: &Session) -> ApiResult<()> {
        let response = self
            .http
            .post(session.url("api/access/signout")?)
            .header(COOKIE, session.cookie()?)
            .json(&serde_json::json!({}))
            .timeout(QUICK_TIMEOUT)
            .send()
            .await
            .map_err(|_| ApiError::Network)?;
        parse::<serde_json::Value>(response).await.map(|_| ())
    }
}

fn speech_stream_url(session: &Session, stream: Option<&SpeechStreamSession>, suffix: Option<&str>) -> ApiResult<Url> {
    if !matches!(session.server.scheme(), "http" | "https") {
        return Err(ApiError::BadResponse);
    }
    let mut url =
        if stream.is_some() { session.url("api/speech/stream/")? } else { session.url("api/speech/stream")? };
    if let Some(stream) = stream {
        let id = stream.session_id.hyphenated().to_string();
        let mut segments = url.path_segments_mut().map_err(|_| ApiError::BadResponse)?;
        segments.pop_if_empty().push(&id);
        if let Some(suffix) = suffix {
            segments.push(suffix);
        }
    }
    if url.origin() != session.server.origin() {
        return Err(ApiError::BadResponse);
    }
    Ok(url)
}

fn with_stream_headers(request: RequestBuilder, session: &Session) -> ApiResult<RequestBuilder> {
    let cookie = session.cookie()?;
    if !matches!(session.server.scheme(), "http" | "https") {
        return Err(ApiError::BadResponse);
    }
    Ok(request.header(COOKIE, cookie).header("Origin", session.server.origin().ascii_serialization()))
}

async fn parse_speech_response<T: for<'de> Deserialize<'de>>(
    response: reqwest::Response,
    expected_status: StatusCode,
) -> ApiResult<T> {
    let status = response.status();
    let bytes = read_bounded_speech_body(response).await?;
    if status != expected_status {
        if status.is_success() {
            return Err(ApiError::BadResponse);
        }
        return Err(speech_error_from_body(status, &bytes));
    }
    serde_json::from_slice(&bytes).map_err(|_| ApiError::BadResponse)
}

async fn read_bounded_speech_body(mut response: reqwest::Response) -> ApiResult<Vec<u8>> {
    if response.content_length().is_some_and(|length| length > STREAM_RESPONSE_LIMIT as u64) {
        return Err(ApiError::BadResponse);
    }
    let capacity = response.content_length().unwrap_or(0).min(STREAM_RESPONSE_LIMIT as u64) as usize;
    let mut body = Vec::with_capacity(capacity);
    while let Some(chunk) = response.chunk().await.map_err(|_| ApiError::Network)? {
        if body.len().saturating_add(chunk.len()) > STREAM_RESPONSE_LIMIT {
            return Err(ApiError::BadResponse);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn speech_error_from_body(status: StatusCode, body: &[u8]) -> ApiError {
    if let Ok(parsed) = serde_json::from_slice::<SpeechStreamHttpErrorBody>(body)
        && parsed.kind == "Error"
        && !parsed.message.trim().is_empty()
        && parsed.message.len() <= MAX_STREAM_ERROR_MESSAGE_BYTES
    {
        return ApiError::Server { code: parsed.code.as_str().into(), message: parsed.message };
    }
    if let Ok(parsed) = serde_json::from_slice::<ApiErrorBody>(body)
        && !parsed.error.code.is_empty()
        && parsed.error.code.len() <= 64
        && !parsed.error.message.trim().is_empty()
        && parsed.error.message.len() <= MAX_STREAM_ERROR_MESSAGE_BYTES
    {
        return ApiError::Server { code: parsed.error.code, message: parsed.error.message };
    }
    if status == StatusCode::UNAUTHORIZED {
        ApiError::Server { code: "unauthorized".into(), message: String::new() }
    } else {
        ApiError::BadResponse
    }
}

/// The settings page may only reach the settings routes, by plain path segments.
pub fn ai_settings_path_allowed(path: &str) -> bool {
    (path == "/api/ai-settings" || path.starts_with("/api/ai-settings/"))
        && !path.contains("//")
        && !path.contains("..")
        && path.len() <= 128
        && path.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'/' | b'-' | b'_'))
}

fn is_provider_key_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/ai-settings/keys/") else { return false };
    let mut segments = rest.split('/');
    let provider = segments.next().unwrap_or_default();
    let suffix = segments.next();
    !provider.is_empty() && segments.next().is_none() && suffix.is_none_or(|part| part == "test")
}

pub fn is_embedded_local_server(server: &Url) -> bool {
    server.scheme() == "http"
        && server.port().is_some()
        && matches!(server.host_str(), Some("127.0.0.1" | "localhost"))
        && server.username().is_empty()
        && server.password().is_none()
}

async fn parse<T: for<'de> Deserialize<'de>>(response: reqwest::Response) -> ApiResult<T> {
    if !response.status().is_success() {
        return Err(error_from_response(response).await);
    }
    let bytes = response.bytes().await.map_err(|_| ApiError::Network)?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::BadResponse)
}

fn learning_journal_file_name(header: &str) -> Option<String> {
    let file_name = header.split(';').skip(1).find_map(|parameter| {
        let (key, value) = parameter.trim().split_once('=')?;
        key.trim().eq_ignore_ascii_case("filename").then(|| value.trim())
    })?;
    let file_name = file_name.strip_prefix('"').and_then(|value| value.strip_suffix('"')).unwrap_or(file_name);
    let date = file_name.strip_prefix("gloss-learning-")?.strip_suffix(".json")?;
    let bytes = date.as_bytes();
    (bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes.iter().enumerate().all(|(index, byte)| matches!(index, 4 | 7) || byte.is_ascii_digit()))
    .then(|| file_name.to_owned())
}

async fn read_bounded_body(mut response: reqwest::Response, maximum: usize) -> ApiResult<Vec<u8>> {
    let mut contents = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ApiError::Network)? {
        if contents.len().saturating_add(chunk.len()) > maximum {
            return Err(ApiError::BadResponse);
        }
        contents.extend_from_slice(&chunk);
    }
    Ok(contents)
}

async fn error_from_response(response: reqwest::Response) -> ApiError {
    let status = response.status();
    let body = response.bytes().await.ok();
    error_from_body(status, body.as_deref())
}

fn error_from_body(status: StatusCode, body: Option<&[u8]>) -> ApiError {
    match body.and_then(|b| serde_json::from_slice::<ApiErrorBody>(b).ok()) {
        Some(parsed)
            if status == StatusCode::TOO_MANY_REQUESTS
                && parsed.error.code == "rate_limited"
                && parsed.error.retry_at.is_some_and(|deadline| deadline > 0) =>
        {
            ApiError::ProviderPaused {
                retry_at_ms: parsed.error.retry_at.unwrap_or_default(),
                fallback_configured: parsed.error.fallback_configured,
            }
        }
        Some(parsed) => {
            // A rejected key also names its provider. The learner sentence
            // for this code is fixed, so the short name travels in `message`.
            if parsed.error.code == "texts_forgotten" {
                return ApiError::TextsForgotten { epoch: parsed.error.text_epoch.unwrap_or(0) };
            }
            let message = match parsed.error.provider {
                Some(name) if parsed.error.code == "provider_key_rejected" && !name.trim().is_empty() => name,
                _ => parsed.error.message,
            };
            ApiError::Server { code: parsed.error.code, message }
        }
        None if status == StatusCode::UNAUTHORIZED => {
            ApiError::Server { code: "unauthorized".into(), message: String::new() }
        }
        None => ApiError::BadResponse,
    }
}

/// Whether `name` is the session cookie name the server uses. Production
/// keeps `glossy_session`; a development server adds its port.
fn is_session_cookie_name(name: &str) -> bool {
    if name == SESSION_COOKIE {
        return true;
    }
    name.strip_prefix(SESSION_COOKIE)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
}

/// Finds a non-empty, well-formed session cookie among `Set-Cookie` headers
/// and keeps its name so later requests send it back unchanged.
fn session_from_set_cookie<'a>(headers: impl Iterator<Item = &'a str>) -> Option<(String, String)> {
    for header in headers {
        let pair = header.split(';').next().unwrap_or("").trim();
        if let Some((name, value)) = pair.split_once('=') {
            let name = name.trim();
            let value = value.trim();
            if is_session_cookie_name(name) && looks_like_token(value) {
                return Some((name.to_owned(), value.to_owned()));
            }
        }
    }
    None
}

/// Accepts a bare session token or a `name=value` pair copied from the
/// browser's cookie list. The session cookie name is preserved when present.
#[cfg(test)]
pub fn session_from_input(input: &str) -> Option<(String, String)> {
    let trimmed = input.trim();
    let (name, value) = match trimmed.split_once('=') {
        Some((name, value)) if is_session_cookie_name(name.trim()) => (name.trim(), value.trim()),
        _ => (SESSION_COOKIE, trimmed),
    };
    looks_like_token(value).then(|| (name.to_owned(), value.to_owned()))
}

/// Accepts an invite link (`https://host/join/<token>`) or the bare token.
/// A link for another server is refused so a session is never created on a
/// server the learner did not choose.
#[cfg(test)]
pub fn invite_token_from_input(input: &str, server: &Url) -> Result<String, String> {
    let trimmed = input.trim();
    if looks_like_token(trimmed) {
        return Ok(trimmed.to_owned());
    }
    let url = Url::parse(trimmed).map_err(|_| "Paste the whole invite link, starting with http.".to_string())?;
    if url.origin() != server.origin() {
        return Err(format!(
            "This invite is for {}. Change the server address to it first.",
            url.origin().ascii_serialization()
        ));
    }
    let mut segments = url.path_segments().into_iter().flatten().filter(|s| !s.is_empty());
    match (segments.next(), segments.next(), segments.next()) {
        (Some("join"), Some(token), None) if looks_like_token(token) => Ok(token.to_owned()),
        _ => Err("That is not an invite link. It should look like …/join/abc123….".into()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn log_code_names_the_error_kind_and_never_the_message() {
        let server = ApiError::Server { code: "writing_paused".into(), message: "private words in a message".into() };
        assert_eq!(server.log_code(), "writing_paused");
        let odd = ApiError::Server { code: "Bad Code: private words".into(), message: String::new() };
        assert_eq!(odd.log_code(), "server_error");
        let long = ApiError::Server { code: "a".repeat(41), message: String::new() };
        assert_eq!(long.log_code(), "server_error");
        assert_eq!(ApiError::Network.log_code(), "network");
        assert_eq!(
            ApiError::ProviderPaused { retry_at_ms: 5, fallback_configured: None }.log_code(),
            "provider_paused"
        );
        assert_eq!(ApiError::TextsForgotten { epoch: 2 }.log_code(), "texts_forgotten");
    }

    use super::*;

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q";

    struct StubRequest {
        line: String,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    fn read_stub_request(stream: &mut std::net::TcpStream) -> StubRequest {
        use std::io::Read;

        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 4096];
        let header_end = loop {
            let read = stream.read(&mut buffer).unwrap();
            assert!(read > 0, "client closed before sending a request");
            bytes.extend_from_slice(&buffer[..read]);
            assert!(bytes.len() <= 2 * 1024 * 1024, "request exceeded fixture bound");
            if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                break end;
            }
        };
        let header_text = std::str::from_utf8(&bytes[..header_end]).unwrap();
        let mut lines = header_text.split("\r\n");
        let line = lines.next().unwrap().to_owned();
        let headers: HashMap<String, String> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
            .collect();
        let content_length = headers.get("content-length").map_or(0, |value| value.parse::<usize>().unwrap());
        let body_start = header_end + 4;
        let expected_length = body_start + content_length;
        while bytes.len() < expected_length {
            let read = stream.read(&mut buffer).unwrap();
            assert!(read > 0, "client closed before completing the request body");
            bytes.extend_from_slice(&buffer[..read]);
            assert!(bytes.len() <= 2 * 1024 * 1024, "request exceeded fixture bound");
        }
        StubRequest { line, headers, body: bytes[body_start..expected_length].to_vec() }
    }

    fn write_stub_response(stream: &mut std::net::TcpStream, status: &str, body: &str) {
        use std::io::Write;

        write!(
            stream,
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    }

    fn test_session(server: Url) -> Session {
        Session { server, token: TOKEN.into(), cookie_name: SESSION_COOKIE.into(), owned: true }
    }

    #[test]
    fn reads_daily_words_with_the_current_session_cookie() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut stream);
            assert_eq!(request.line, "GET /api/words/today HTTP/1.1");
            assert_eq!(request.headers.get("cookie"), Some(&format!("{SESSION_COOKIE}={TOKEN}")));
            write_stub_response(
                &mut stream,
                "200 OK",
                r#"{
                "day":"2026-11-29",
                "words":[
                    {"id":"first","text":"delay","usedToday":false},
                    {"id":"second","text":"receive","usedToday":true},
                    {"id":"third","text":"hotel","usedToday":false}
                ],
                "ownWords":[{"id":"first","text":"delay"}]
            }"#,
            );
        });
        let result = tauri::async_runtime::block_on(Client::new().words_today(&test_session(server))).unwrap();
        worker.join().unwrap();
        assert_eq!(
            result.words.iter().map(|word| (word.text.as_str(), word.used_today)).collect::<Vec<_>>(),
            vec![("delay", false), ("receive", true), ("hotel", false)]
        );
        assert_eq!(result.own_words.len(), 1);
    }

    #[test]
    fn reads_recorded_writing_events_for_the_refresh_decision() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut stream);
            assert_eq!(request.line, "POST /api/expressions/writing HTTP/1.1");
            let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["events"][0]["wordId"], "delay-id");
            assert_eq!(body["events"][0]["kind"], "assisted_use");
            write_stub_response(
                &mut stream,
                "200 OK",
                r#"{
                "recorded":[
                    {"wordId":"delay-id","kind":"assisted_use","day":"2026-11-29",
                     "occurredAt":"2026-11-29T08:00:00.000Z","programKind":"documents"},
                    {"wordId":"receive-id","kind":"independent_writing","day":"2026-11-29",
                     "occurredAt":"2026-11-29T08:01:00.000Z","programKind":"mail"}
                ]
            }"#,
            );
        });
        let event = WritingEvent {
            word_id: "delay-id".into(),
            kind: WritingEventKind::AssistedUse,
            day: "2026-11-29".into(),
            occurred_at: "2026-11-29T08:00:00.000Z".into(),
            program_kind: ProgramKind::Documents,
        };
        let result =
            tauri::async_runtime::block_on(Client::new().record_writing_events(&test_session(server), &[event]))
                .unwrap();
        worker.join().unwrap();
        assert_eq!(result.recorded.len(), 2);
        assert!(result.counted_independent_use());
        assert!(result.counted_independent_use_on("2026-11-29"));
        assert!(!result.counted_independent_use_on("2026-11-28"));
        assert!(!WritingEventsResponse::default().counted_independent_use());
    }

    #[test]
    fn accepts_only_engine_learning_journal_export_names() {
        assert_eq!(
            learning_journal_file_name("attachment; filename=\"gloss-learning-2026-11-23.json\""),
            Some("gloss-learning-2026-11-23.json".into())
        );
        assert_eq!(learning_journal_file_name("attachment; filename=../journal.json"), None);
        assert_eq!(learning_journal_file_name("attachment; filename=gloss-learning-today.json"), None);
        assert_eq!(learning_journal_file_name("attachment; filename*=UTF-8''gloss-learning-2026-11-23.json"), None);
    }

    #[test]
    fn reads_the_session_cookie() {
        let headers = [
            "other=1; Path=/",
            "glossy_session=abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q; Path=/; HttpOnly; SameSite=lax",
        ];
        assert_eq!(session_from_set_cookie(headers.into_iter()), Some(("glossy_session".to_owned(), TOKEN.to_owned())));
        assert_eq!(session_from_set_cookie(["glossy_session=; Max-Age=0"].into_iter()), None);
    }

    #[test]
    fn reads_a_port_scoped_session_cookie() {
        let headers = ["glossy_session_3621=abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q; Path=/"];
        assert_eq!(
            session_from_set_cookie(headers.into_iter()),
            Some(("glossy_session_3621".to_owned(), TOKEN.to_owned()))
        );
    }

    #[test]
    fn rejects_cookie_names_that_only_look_like_sessions() {
        for name in ["glossy_session_", "glossy_session_abc", "glossy_session_12x", "session_3000"] {
            assert!(!is_session_cookie_name(name), "{name}");
        }
        assert!(is_session_cookie_name("glossy_session"));
        assert!(is_session_cookie_name("glossy_session_3000"));
    }

    #[test]
    fn reads_a_session_from_browser_input() {
        assert_eq!(session_from_input(TOKEN), Some((SESSION_COOKIE.to_owned(), TOKEN.to_owned())));
        assert_eq!(
            session_from_input(&format!("glossy_session_3000={TOKEN}")),
            Some(("glossy_session_3000".to_owned(), TOKEN.to_owned()))
        );
        assert_eq!(session_from_input("short"), None);
        assert_eq!(session_from_input("other=abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q"), None);
    }

    #[test]
    fn sends_the_cookie_back_under_the_name_it_was_issued_with() {
        let server = Url::parse("http://localhost:3000").unwrap();
        let session =
            Session { server, token: TOKEN.to_owned(), cookie_name: "glossy_session_3000".to_owned(), owned: true };
        assert_eq!(session.cookie().unwrap(), format!("glossy_session_3000={TOKEN}"));
    }

    #[test]
    fn parses_invite_links_for_the_chosen_server_only() {
        let server = Url::parse("http://localhost:3000").unwrap();
        assert_eq!(invite_token_from_input(&format!("http://localhost:3000/join/{TOKEN}"), &server).unwrap(), TOKEN);
        assert_eq!(invite_token_from_input(&format!("  {TOKEN} "), &server).unwrap(), TOKEN);
        assert!(invite_token_from_input(&format!("https://gloss.example/join/{TOKEN}"), &server).is_err());
        assert!(invite_token_from_input("http://localhost:3000/join/short", &server).is_err());
        assert!(invite_token_from_input(&format!("http://localhost:3000/x/join/{TOKEN}"), &server).is_err());
        assert!(invite_token_from_input("not a link", &server).is_err());
    }

    #[test]
    fn quota_messages_do_not_offer_unavailable_desktop_settings() {
        for code in ["quota_exceeded", "budget_exhausted"] {
            let error =
                ApiError::Server { code: code.into(), message: "Add your own OpenRouter key in Settings.".into() };
            assert!(!error.is_unauthorized(), "quota errors must preserve the stored session");
            assert_eq!(
                error.learner_message("https://gloss.li"),
                "Today's free checks are used up. Try again tomorrow."
            );
        }
    }

    #[test]
    fn model_setup_errors_use_the_shared_safe_guidance_for_the_island_and_check_popup() {
        let cases = [
            ("provider_key_missing", "Add the provider key in gloss Settings, Providers."),
            ("model_not_selected", "Choose a model in gloss Settings, Models."),
            ("provider_key_rejected", "Check the provider key in gloss Settings, Providers."),
        ];
        for (code, expected) in cases {
            let error = ApiError::Server {
                code: code.into(),
                message: "raw provider response with credential sk-secret".into(),
            };
            assert_eq!(error.learner_message("https://gloss.li"), expected);
            assert!(!error.learner_message("https://gloss.li").contains("sk-secret"));
            assert!(!error.learner_message("https://gloss.li").contains("Cloud checking is switched off"));
        }
    }

    #[test]
    fn parses_safe_provider_key_rejection_from_live_dictation_events() {
        let event: SpeechStreamEvent = serde_json::from_value(serde_json::json!({
            "id": 1,
            "type": "Error",
            "code": "provider_key_rejected",
            "message": "Check the provider key in gloss Settings, Providers."
        }))
        .unwrap();
        assert!(matches!(
            event,
            SpeechStreamEvent::Error {
                code: SpeechStreamErrorCode::ProviderKeyRejected,
                ref message,
                ..
            } if message == "Check the provider key in gloss Settings, Providers."
        ));
    }

    #[test]
    fn maps_server_errors_to_their_codes() {
        let body = br#"{"error":{"code":"quota_exceeded","message":"You have used today's allowance."}}"#;
        match error_from_body(StatusCode::TOO_MANY_REQUESTS, Some(body)) {
            ApiError::Server { code, message } => {
                assert_eq!(code, "quota_exceeded");
                assert_eq!(message, "You have used today's allowance.");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(error_from_body(StatusCode::UNAUTHORIZED, Some(b"<html>")).is_unauthorized());
        assert!(matches!(error_from_body(StatusCode::BAD_GATEWAY, None), ApiError::BadResponse));
    }

    #[test]
    fn maps_only_safe_rate_limit_deadlines_to_provider_pause() {
        let body =
            br#"{"error":{"code":"rate_limited","message":"Do not show provider text","retryAt":1796500000000}}"#;
        let error = error_from_body(StatusCode::TOO_MANY_REQUESTS, Some(body));
        assert!(matches!(error, ApiError::ProviderPaused { retry_at_ms: 1796500000000, fallback_configured: None }));
        assert_eq!(
            error.learner_message("https://gloss.li"),
            "AI checks are paused for now. Spelling and grammar checks still work."
        );

        for (configured, expected) in [(false, Some(false)), (true, Some(true))] {
            let body = format!(
                r#"{{"error":{{"code":"rate_limited","message":"Wait","retryAt":1796500000000,"fallbackConfigured":{configured}}}}}"#
            );
            assert!(matches!(
                error_from_body(StatusCode::TOO_MANY_REQUESTS, Some(body.as_bytes())),
                ApiError::ProviderPaused { fallback_configured, .. } if fallback_configured == expected
            ));
        }

        let other_code =
            br#"{"error":{"code":"provider_key_rejected","message":"Safe server message","retryAt":1796500000000}}"#;
        assert!(matches!(
            error_from_body(StatusCode::TOO_MANY_REQUESTS, Some(other_code)),
            ApiError::Server { code, .. } if code == "provider_key_rejected"
        ));
        let missing_deadline = br#"{"error":{"code":"rate_limited","message":"Wait","retryAt":0}}"#;
        assert!(matches!(
            error_from_body(StatusCode::TOO_MANY_REQUESTS, Some(missing_deadline)),
            ApiError::Server { code, .. } if code == "rate_limited"
        ));
    }

    #[test]
    fn does_not_send_proofread_during_a_provider_pause() {
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = probe.local_addr().unwrap();
        drop(probe);
        let session = Session {
            server: Url::parse(&format!("http://{address}")).unwrap(),
            token: TOKEN.into(),
            cookie_name: SESSION_COOKIE.into(),
            owned: true,
        };
        let result = tauri::async_runtime::block_on(Client::new().proofread_request_with_pause(
            &session,
            "private text",
            None,
            test_meta(),
            Some(1_796_500_000_000),
        ));
        let error = match result {
            Err(error) => error,
            Ok(_) => panic!("a remembered pause must stop before opening a connection"),
        };
        assert!(matches!(
            error,
            ApiError::ProviderPaused { retry_at_ms: 1_796_500_000_000, fallback_configured: None }
        ));
        assert_eq!(
            error.learner_message("http://127.0.0.1"),
            "AI checks are paused for now. Spelling and grammar checks still work."
        );
    }

    #[test]
    fn memory_lookup_is_safe_for_an_older_engine_and_bypasses_the_model_pause() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let sentences = vec!["She went home.".to_string(), "We might go.".to_string()];
        let expected = sentences.clone();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut stream);
            assert!(request.line.starts_with("POST /api/proofread "));
            let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
            assert_eq!(body["memoryOnly"], true);
            assert_eq!(body["knownEpoch"], 3);
            assert_eq!(body["sentences"], serde_json::json!(expected));
            assert!(body.get("text").is_none());
            assert!(body.get("fresh").is_none());
            write_stub_response(
                &mut stream,
                "200 OK",
                r#"{"textHash":"h","suggestions":[],"unknown":[1],"quota":{"used":0,"limit":20}}"#,
            );
        });
        let session = test_session(server);
        let meta = ProofreadMeta { memory_only: true, fresh: false, known_epoch: 3, ..test_meta() };
        let client = Client::new();
        let response = tauri::async_runtime::block_on(client.proofread_request_with_pause(
            &session,
            &sentences.join(" "),
            Some(&sentences),
            meta,
            Some(1_796_500_000_000),
        ))
        .unwrap();
        assert_eq!(response.unknown, Some(vec![1]));
        worker.join().unwrap();
    }

    fn test_meta() -> ProofreadMeta {
        ProofreadMeta {
            reason: "manual",
            sentences: 1,
            chars: 12,
            unfinished: 0,
            cache_hits: 0,
            known_epoch: 0,
            fresh: true,
            memory_only: false,
        }
    }

    #[test]
    fn proofread_logs_status_and_elapsed_without_text_or_tokens() {
        use std::io::{Read, Write};
        use std::sync::Mutex;

        struct ProofreadLog(Mutex<Vec<String>>);
        impl log::Log for ProofreadLog {
            fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
                true
            }
            fn log(&self, record: &log::Record<'_>) {
                let message = record.args().to_string();
                if message.starts_with("[gloss] proofread: HTTP status=") {
                    self.0.lock().unwrap().push(message);
                }
            }
            fn flush(&self) {}
        }
        static LOG: ProofreadLog = ProofreadLog(Mutex::new(Vec::new()));
        log::set_logger(&LOG).expect("test logger");
        log::set_max_level(log::LevelFilter::Info);

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            for status in ["200 OK", "400 Bad Request", "disconnect"] {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                let (header_end, content_length) = loop {
                    let read = stream.read(&mut buffer).unwrap();
                    assert!(read > 0, "request ended before its headers");
                    request.extend_from_slice(&buffer[..read]);
                    assert!(request.len() <= 8192, "request exceeded the fixture limit");
                    if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                        let headers = std::str::from_utf8(&request[..end]).unwrap();
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .expect("request content length");
                        break (end + 4, length);
                    }
                };
                assert!(header_end + content_length <= 8192, "body exceeded the fixture limit");
                while request.len() < header_end + content_length {
                    let read = stream.read(&mut buffer).unwrap();
                    assert!(read > 0, "request ended before its body");
                    request.extend_from_slice(&buffer[..read]);
                }
                if status == "disconnect" {
                    continue;
                }
                if status == "200 OK" {
                    let sent: serde_json::Value =
                        serde_json::from_slice(&request[header_end..header_end + content_length]).unwrap();
                    assert_eq!(sent["text"], "private-request-text");
                    assert_eq!(sent["sentences"], serde_json::json!(["private-request-text"]));
                }
                let body = if status == "200 OK" {
                    r#"{"textHash":"h","suggestions":[],"quota":{"used":1,"limit":20}}"#
                } else {
                    r#"{"error":{"code":"invalid_request","message":"private-response-detail"}}"#
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                ).unwrap();
            }
        });
        let session = Session { server, token: TOKEN.into(), cookie_name: SESSION_COOKIE.into(), owned: true };
        tauri::async_runtime::block_on(async {
            let client = Client::new();
            assert!(
                client
                    .proofread_sentences(
                        &session,
                        "private-request-text",
                        &["private-request-text".into()],
                        test_meta()
                    )
                    .await
                    .is_ok()
            );
            assert!(matches!(
                client.proofread(&session, "private-request-text", test_meta()).await,
                Err(ApiError::Server { .. })
            ));
            assert!(matches!(
                client.proofread(&session, "private-request-text", test_meta()).await,
                Err(ApiError::Network)
            ));
        });
        worker.join().unwrap();
        let entries = LOG.0.lock().unwrap();
        for status in ["200", "400", "unavailable"] {
            assert!(entries.iter().any(|line| line.contains(&format!("HTTP status={status} elapsed_ms="))));
        }
        for line in entries.iter() {
            assert!(line.rsplit_once("elapsed_ms=").unwrap().1.parse::<u128>().is_ok());
            assert!(!line.contains("private-request-text"));
            assert!(!line.contains("private-response-detail"));
            assert!(!line.contains(TOKEN));
        }
    }

    /// Talks to a running gloss server:
    /// `GLOSS_TEST_SERVER=http://localhost:3000 GLOSS_TEST_INVITE=<link> cargo test -- --ignored`
    /// The invite is spent. Cloud calls may answer `ai_disabled` on a server
    /// without model keys; the test then checks the error mapping instead.
    #[test]
    #[ignore = "needs a running gloss server and an invite link"]
    fn live_server_round_trip() {
        let server = Url::parse(&std::env::var("GLOSS_TEST_SERVER").expect("GLOSS_TEST_SERVER")).unwrap();
        let link = std::env::var("GLOSS_TEST_INVITE").expect("GLOSS_TEST_INVITE");
        let origin = server.origin().ascii_serialization();
        tauri::async_runtime::block_on(async {
            let client = Client::new();
            let session = if link == "guest" {
                // A cookie header (`name=token`) from a guest browser session
                // exercises the same client without an invite.
                let cookie = std::env::var("GLOSS_TEST_COOKIE").expect("GLOSS_TEST_COOKIE");
                let (cookie_name, token) = session_from_input(&cookie).expect("cookie");
                Session { server: server.clone(), token, cookie_name, owned: false }
            } else {
                let invite = invite_token_from_input(&link, &server).unwrap();
                let (cookie_name, token) = client.redeem_invite(&server, &invite).await.expect("redeem");
                let session = Session { server: server.clone(), token, cookie_name, owned: true };
                // A spent single-use invite reports the invalid-invite state.
                match client.redeem_invite(&server, &invite).await {
                    Err(ApiError::InvalidInvite) | Ok(_) => {}
                    Err(other) => panic!("unexpected {other:?}"),
                }
                session
            };

            let me = client.me(&session).await.expect("me");
            println!("signed in as {} ({}), AI enabled: {}", me.learner.display_name, me.access_mode, me.ai_enabled);

            match client.proofread(&session, "He go to school yesterday.", test_meta()).await {
                Ok(result) => {
                    println!("{} suggestion(s)", result.suggestions.len());
                    for s in &result.suggestions {
                        client.record_decision(&session, &s.id, "accepted", &result.text_hash).await.expect("decision");
                    }
                }
                Err(error) => println!("proofread: {}", error.learner_message(&origin)),
            }

            // A real recording when given: a WAV file in GLOSS_TEST_WAV.
            let audio = match std::env::var("GLOSS_TEST_WAV") {
                Ok(path) => std::fs::read(path).expect("read GLOSS_TEST_WAV"),
                Err(_) => crate::wav::encode_pcm16(&vec![0.0; 16_000], crate::wav::TARGET_RATE),
            };
            match client.dictate(&session, audio).await {
                Ok(result) => println!("dictation: {:?}", result.text),
                Err(error) => println!("dictate: {}", error.learner_message(&origin)),
            }

            if session.owned {
                client.sign_out(&session).await.expect("sign out");
                assert!(client.me(&session).await.unwrap_err().is_unauthorized());
            }
        });
    }

    /// Exercises the desktop local-session calls without opening a Tauri window.
    /// Run against the embedded server started by the desktop app.
    #[test]
    #[ignore = "needs a running local gloss server"]
    fn desktop_local_session_against_local_server() {
        let server = Url::parse(&std::env::var("GLOSS_TEST_SERVER").expect("GLOSS_TEST_SERVER")).unwrap();
        tauri::async_runtime::block_on(async {
            let client = Client::new();
            let secret = std::env::var(crate::engine::EMBEDDED_LOCAL_SECRET_ENV)
                .expect("the local server's launch secret is supplied to this test");
            let (cookie_name, token) =
                client.create_local_session(&server, &secret).await.expect("create local session");
            assert!(is_session_cookie_name(&cookie_name));
            let session = Session { server, token, cookie_name, owned: true };
            let me = client.me(&session).await.expect("authenticated learner");
            assert_eq!(me.access_mode, "hosted");
            assert!(!me.learner.display_name.trim().is_empty());

            client.sign_out(&session).await.expect("sign out local session");
            assert!(client.me(&session).await.unwrap_err().is_unauthorized());
        });
    }

    /// A server that answers 401 for a known cookie and, for a fresh local session
    /// request, sets a new cookie, like a production build after a restart.
    fn recovery_server() -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut buffer = [0u8; 8192];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let stale = request.contains(&format!("glossy_session=stale{}", "A".repeat(38)));
                let valid_local_secret =
                    request.lines().any(|line| line.eq_ignore_ascii_case("x-gloss-local-secret: test-launch-secret-v"));
                let (status, headers, body) = if request.starts_with("POST /api/access/local/desktop")
                    && valid_local_secret
                {
                    (
                        "200 OK",
                        "set-cookie: glossy_session=freshBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB; Path=/; HttpOnly",
                        "{}",
                    )
                } else if request.starts_with("POST /api/access/local/desktop") {
                    (
                        "403 Forbidden",
                        "content-type: application/json",
                        "{\"error\":{\"code\":\"invalid_request\",\"message\":\"nope\"}}",
                    )
                } else if stale {
                    (
                        "401 Unauthorized",
                        "content-type: application/json",
                        "{\"error\":{\"code\":\"unauthorized\",\"message\":\"nope\"}}",
                    )
                } else {
                    (
                        "200 OK",
                        "content-type: application/json",
                        "{\"learner\":{\"displayName\":\"You\"},\"accessMode\":\"hosted\",\"aiEnabled\":true,\"quotas\":{}}",
                    )
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\n{headers}\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        base
    }

    #[test]
    fn a_refused_session_is_replaced_by_a_fresh_local_session() {
        let base = recovery_server();
        let server = Url::parse(&base).unwrap();
        let client = Client::new();
        let stale = Session {
            server: server.clone(),
            token: format!("stale{}", "A".repeat(38)),
            cookie_name: "glossy_session_3000".into(),
            owned: true,
        };
        tauri::async_runtime::block_on(async {
            let refused = client.me(&stale).await.err();
            assert!(refused.as_ref().is_none_or(|error| error.is_unauthorized()), "stale session answered {refused:?}");
            // The same requests the app makes to recover.
            let created = client.create_local_session(&server, "test-launch-secret-v").await;
            assert!(created.is_ok(), "local session creation answered {created:?}");
            let (cookie_name, token) = created.unwrap();
            assert_eq!(cookie_name, "glossy_session");
            let fresh = Session { server, token, cookie_name, owned: true };
            let me = client.me(&fresh).await.unwrap();
            assert_eq!(me.learner.display_name, "You");
        });
    }

    #[test]
    fn never_sends_the_launch_secret_to_a_non_loopback_server() {
        let server = Url::parse("https://gloss.example").unwrap();
        let client = Client::new();
        tauri::async_runtime::block_on(async {
            assert!(client.create_local_session(&server, "test-launch-secret-v").await.is_err());
        });
    }

    #[test]
    fn parses_contract_shaped_responses() {
        let proofread = r#"{"checkRunId":"r1","textHash":"h","quota":{"used":1,"limit":20},
          "suggestions":[{"id":"s1","source":"ai","category":"error","start":3,"end":5,"original":"go",
          "replacement":"went","reason":"Past tense.","meaningChange":false,"meaning":null}]}"#;
        let parsed: ProofreadResponse = serde_json::from_str(proofread).unwrap();
        assert_eq!(parsed.suggestions[0].category, SuggestionCategory::Error);
        assert_eq!(parsed.suggestions[0].ipa, None);

        let me = r#"{"learner":{"id":"l1","displayName":"Judges 1"},"accessMode":"hosted","aiEnabled":true,
          "quotas":{"proofread":{"used":0,"limit":20},"asrSeconds":{"used":12.5,"limit":600}}}"#;
        let parsed: MeResponse = serde_json::from_str(me).unwrap();
        assert_eq!(parsed.learner.display_name, "Judges 1");
        assert_eq!(parsed.quotas["asrSeconds"].used, 12.5);
    }

    #[test]
    fn a_newer_server_answer_keeps_every_suggestion() {
        let newer = r#"{"checkRunId":"r1","textHash":"h","quota":{"used":1,"limit":20,"window":"day"},
          "serverNotes":{"level":"new"},
          "suggestions":[
            {"id":"s1","source":"ai","category":"error","start":3,"end":5,"original":"go",
             "replacement":"went","reason":"Past tense.","meaningChange":false,"meaning":null},
            {"id":"s2","source":"ai","category":"punctuation","start":6,"end":8,"original":"to",
             "replacement":"to,","reason":"A pause.","meaningChange":false,"meaning":null,
             "confidence":"unheard-of","evidence":[{"rule":7}]},
            {"id":"s3","source":"ai","category":"style","start":9,"end":11,"original":"so",
             "replacement":"very","reason":"Plainer.","meaningChange":false,"meaning":null}]}"#;
        let parsed: ProofreadResponse =
            serde_json::from_str(newer).expect("one unknown value must not lose the answer");
        let categories: Vec<_> = parsed.suggestions.iter().map(|suggestion| suggestion.category).collect();
        assert_eq!(categories, [SuggestionCategory::Error, SuggestionCategory::Style, SuggestionCategory::Style]);
        assert_eq!(parsed.suggestions[1].replacement, "to,");

        // The windows know only the three contract words, so that is what they get.
        let shown = serde_json::to_value(&parsed.suggestions).unwrap();
        assert_eq!(shown[1]["category"], "style");
        assert_eq!(serde_json::to_value(SuggestionCategory::Expression).unwrap(), "expression");
        assert_eq!(
            serde_json::from_str::<SuggestionCategory>(r#""expression""#).unwrap(),
            SuggestionCategory::Expression
        );
    }

    #[test]
    fn speech_stream_lifecycle_sends_same_origin_auth_sequences_and_contract_events() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server_origin = server.origin().ascii_serialization();
        let worker = std::thread::spawn(move || {
            let mut requests: Vec<StubRequest> = Vec::new();
            let stream_id = "e1c3df74-c8af-4ea4-9358-a3ab417729c0";
            for step in 0..6 {
                let (mut socket, _) = listener.accept().unwrap();
                let request = read_stub_request(&mut socket);
                let body = match step {
                    0 => {
                        assert_eq!(request.line, "POST /api/speech/stream HTTP/1.1");
                        let start: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
                        let recording = start["recordingId"].as_str().unwrap();
                        assert!(Uuid::parse_str(recording).is_ok());
                        assert_eq!(start["audioEncoding"], "PCM_16KHZ");
                        assert_eq!(start["maxDurationSeconds"], 900);
                        assert!(start.get("generation").is_none());
                        format!(
                            "{{\"sessionId\":\"{stream_id}\",\"recordingId\":\"{recording}\",\"audioEncoding\":\"PCM_16KHZ\",\"maxDurationSeconds\":300}}"
                        )
                    }
                    1 => {
                        assert!(request.line.starts_with(&format!("POST /api/speech/stream/{stream_id}/audio ")));
                        assert_eq!(request.headers.get("x-audio-sequence").map(String::as_str), Some("0"));
                        assert_eq!(
                            request.headers.get("content-type").map(String::as_str),
                            Some("application/octet-stream")
                        );
                        assert_eq!(
                            request.headers.get("content-length").unwrap().parse::<usize>().unwrap(),
                            request.body.len()
                        );
                        assert_eq!(
                            request.body,
                            [1i16, -2i16, 3i16, -4i16].into_iter().flat_map(i16::to_le_bytes).collect::<Vec<_>>()
                        );
                        r#"{"acceptedThrough":0}"#.into()
                    }
                    2 => {
                        assert!(request.line.starts_with(&format!("POST /api/speech/stream/{stream_id}/stop ")));
                        let stop: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
                        assert_eq!(stop["lastAudioSequence"], 0);
                        r#"{"status":"stopping"}"#.into()
                    }
                    3 => {
                        assert!(
                            request.line.starts_with(&format!(
                                "GET /api/speech/stream/{stream_id}/events?after=0&waitMs=20000 "
                            ))
                        );
                        let start_body: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
                        let recording = start_body["recordingId"].as_str().unwrap();
                        format!(
                            "{{\"events\":[{{\"id\":1,\"type\":\"Ready\",\"recordingId\":\"{recording}\",\"audioEncoding\":\"PCM_16KHZ\",\"maxDurationSeconds\":300}},{{\"id\":2,\"type\":\"Partial\",\"text\":\"hello\"}}],\"nextEventId\":2}}"
                        )
                    }
                    4 => {
                        assert!(
                            request.line.starts_with(&format!(
                                "GET /api/speech/stream/{stream_id}/events?after=2&waitMs=20000 "
                            ))
                        );
                        r#"{"events":[{"id":3,"type":"Partial","text":"hello world"},{"id":4,"type":"Final","text":"Hello, world.","rawText":"hello world","cleaned":true,"durationSeconds":1.2,"countedWords":[{"word":"thorough","useCount":1}]}],"nextEventId":4}"#.into()
                    }
                    _ => {
                        assert!(request.line.starts_with(&format!("POST /api/speech/stream/{stream_id}/cancel ")));
                        r#"{"status":"cancelled"}"#.into()
                    }
                };
                write_stub_response(
                    &mut socket,
                    if step == 0 {
                        "201 Created"
                    } else if step == 1 || step == 2 || step == 5 {
                        "202 Accepted"
                    } else {
                        "200 OK"
                    },
                    &body,
                );
                requests.push(request);
            }
            requests
        });

        let session = test_session(server.clone());
        let client = Client::new();
        let requests = tauri::async_runtime::block_on(async {
            let stream = client.start_speech_stream(&session, 42, 900).await.unwrap();
            assert_eq!(stream.generation(), 42);
            assert_eq!(stream.max_duration_seconds(), 300);
            assert_ne!(stream.recording_id().to_string(), "42");
            let bytes: Vec<u8> = [1i16, -2i16, 3i16, -4i16].into_iter().flat_map(i16::to_le_bytes).collect();
            assert_eq!(client.send_speech_audio(&session, &stream, 0, &bytes).await.unwrap(), 0);
            assert_eq!(
                client.stop_speech_stream(&session, &stream, 0).await.unwrap(),
                SpeechStreamControlStatus::Stopping
            );
            let first = client.poll_speech_events(&session, &stream, 0).await.unwrap();
            assert_eq!(first.next_event_id, 2);
            assert!(matches!(first.events[0], SpeechStreamEvent::Ready { id: 1, .. }));
            assert!(matches!(first.events[1], SpeechStreamEvent::Partial { id: 2, ref text } if text == "hello"));
            let second = client.poll_speech_events(&session, &stream, first.next_event_id).await.unwrap();
            assert_eq!(second.next_event_id, 4);
            assert!(
                matches!(second.events[0], SpeechStreamEvent::Partial { id: 3, ref text } if text == "hello world")
            );
            match &second.events[1] {
                SpeechStreamEvent::Final {
                    id: 4,
                    text,
                    raw_text,
                    cleaned,
                    unedited,
                    duration_seconds,
                    counted_words,
                } => {
                    assert_eq!(text, "Hello, world.");
                    assert_eq!(raw_text, "hello world");
                    assert!(*cleaned);
                    assert!(!*unedited);
                    assert_eq!(*duration_seconds, 1.2);
                    assert_eq!(counted_words, &[DictationWordUse { word: "thorough".into(), use_count: 1 }]);
                }
                other => panic!("unexpected final event {other:?}"),
            }
            assert_eq!(
                client.cancel_speech_stream(&session, &stream).await.unwrap(),
                SpeechStreamControlStatus::Cancelled
            );
            stream
        });
        assert_eq!(requests.generation(), 42);
        let requests = worker.join().unwrap();
        assert_eq!(requests.len(), 6);
        for request in &requests {
            assert_eq!(
                request.headers.get("cookie").map(String::as_str),
                Some(format!("{SESSION_COOKIE}={TOKEN}").as_str())
            );
            assert_eq!(request.headers.get("origin").map(String::as_str), Some(server_origin.as_str()));
            assert!(!request.headers.contains_key("authorization"));
            assert!(!request.headers.contains_key("x-api-key"));
        }
        assert!(requests[3].line.contains("waitMs=20000"));
    }

    #[test]
    fn speech_stream_rejects_redirects_without_forwarding_the_session_cookie() {
        use std::io::Write;
        use std::net::TcpListener;

        let redirect_target = TcpListener::bind("127.0.0.1:0").unwrap();
        redirect_target.set_nonblocking(true).unwrap();
        let target_origin = format!("http://{}", redirect_target.local_addr().unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut socket);
            assert!(request.headers.contains_key("cookie"));
            write!(
                socket,
                "HTTP/1.1 302 Found\r\nlocation: {target_origin}/sink\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            )
            .unwrap();
        });
        let client = Client::new();
        let session = test_session(server);
        let result = tauri::async_runtime::block_on(client.start_speech_stream(&session, 1, 300));
        assert!(matches!(result, Err(ApiError::BadResponse)));
        worker.join().unwrap();
        assert!(matches!(redirect_target.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock));
    }

    #[test]
    fn speech_stream_response_body_is_bounded_and_event_order_is_checked() {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut socket);
            assert_eq!(request.line, "POST /api/speech/stream HTTP/1.1");
            write!(
                socket,
                "HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n"
            )
            .unwrap();
            let body = vec![b'x'; STREAM_RESPONSE_LIMIT + 1];
            write!(socket, "{:x}\r\n", body.len()).unwrap();
            socket.write_all(&body).unwrap();
            socket.write_all(b"\r\n0\r\n\r\n").unwrap();
        });
        let client = Client::new();
        let session = test_session(server);
        assert!(matches!(
            tauri::async_runtime::block_on(client.start_speech_stream(&session, 8, 300)),
            Err(ApiError::BadResponse)
        ));
        worker.join().unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut socket);
            assert!(request.line.starts_with("GET /api/speech/stream/"));
            write_stub_response(
                &mut socket,
                "200 OK",
                r#"{"events":[{"id":2,"type":"Partial","text":"new"},{"id":1,"type":"Partial","text":"old"}],"nextEventId":1}"#,
            );
        });
        let session = test_session(server);
        let stream = SpeechStreamSession {
            generation: 8,
            session_id: Uuid::parse_str("e1c3df74-c8af-4ea4-9358-a3ab417729c0").unwrap(),
            recording_id: Uuid::parse_str("4b0aa3bf-7b78-43f4-b555-33e5b3de1d2c").unwrap(),
            max_duration_seconds: 300,
        };
        assert!(matches!(
            tauri::async_runtime::block_on(client.poll_speech_events(&session, &stream, 0)),
            Err(ApiError::BadResponse)
        ));
        worker.join().unwrap();
    }

    #[test]
    fn speech_stream_stop_returns_the_http_status_or_none_without_an_answer() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            for answer in ["202 Accepted", "401 Unauthorized", "disconnect"] {
                let (mut socket, _) = listener.accept().unwrap();
                let request = read_stub_request(&mut socket);
                assert!(request.line.starts_with("POST /api/speech/stream/e1c3df74-c8af-4ea4-9358-a3ab417729c0/stop "));
                match answer {
                    "202 Accepted" => write_stub_response(&mut socket, answer, r#"{"status":"stopping"}"#),
                    "401 Unauthorized" => write_stub_response(
                        &mut socket,
                        answer,
                        r#"{"error":{"code":"unauthorized","message":"Sign in again."}}"#,
                    ),
                    _ => drop(socket),
                }
            }
        });
        let session = test_session(server);
        let stream = SpeechStreamSession {
            generation: 9,
            session_id: Uuid::parse_str("e1c3df74-c8af-4ea4-9358-a3ab417729c0").unwrap(),
            recording_id: Uuid::parse_str("4b0aa3bf-7b78-43f4-b555-33e5b3de1d2c").unwrap(),
            max_duration_seconds: 300,
        };
        let client = Client::new();
        tauri::async_runtime::block_on(async {
            let (status, result) = client.stop_speech_stream_with_status(&session, &stream, 3).await;
            assert_eq!(status, Some(202));
            assert_eq!(result.unwrap(), SpeechStreamControlStatus::Stopping);

            let (status, result) = client.stop_speech_stream_with_status(&session, &stream, 3).await;
            assert_eq!(status, Some(401));
            assert!(matches!(result, Err(ApiError::Server { ref code, .. }) if code == "unauthorized"));

            let (status, result) = client.stop_speech_stream_with_status(&session, &stream, 3).await;
            assert_eq!(status, None);
            assert!(matches!(result, Err(ApiError::Network)));

            // Refused before sending: no HTTP answer either.
            let (status, result) = client.stop_speech_stream_with_status(&session, &stream, -2).await;
            assert_eq!(status, None);
            assert!(matches!(result, Err(ApiError::BadResponse)));
        });
        worker.join().unwrap();
    }

    #[test]
    fn client_requests_identify_the_desktop_client() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_stub_request(&mut stream);
            assert_eq!(
                request.headers.get("x-gloss-client").map(String::as_str),
                Some(client_label().as_str()),
                "proofread must carry X-Gloss-Client"
            );
            let body = r#"{"textHash":"h","suggestions":[],"quota":{"used":1,"limit":20}}"#;
            use std::io::Write;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let session = test_session(server);
        let client = Client::new();
        tauri::async_runtime::block_on(async {
            client.proofread(&session, "She go home.", test_meta()).await.expect("proofread");
        });
        worker.join().unwrap();
        assert!(client_label().starts_with(concat!("desktop/", env!("CARGO_PKG_VERSION"), " (")));
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert!(client_label().ends_with(" (macos-arm64)"));
    }

    #[test]
    fn reads_the_server_version_and_accepts_a_server_without_the_route() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            use std::io::Write;
            for (status, body) in [
                (
                    "200 OK",
                    r#"{"server":"0.3.0","api":1,"minClient":{"desktop":"0.1.0-alpha.1","extension":"0.1.0"},"later":true}"#,
                ),
                ("404 Not Found", "<!doctype html>"),
                ("200 OK", r#"{"ok":true}"#),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                read_stub_request(&mut stream);
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let client = Client::new();
        tauri::async_runtime::block_on(async {
            let meta = client.meta(&server).await.expect("a server with the route");
            assert_eq!((meta.server.as_str(), meta.api), ("0.3.0", 1));
            assert!(client.meta(&server).await.is_none());
            assert!(client.meta(&server).await.is_none());
        });
        worker.join().unwrap();
        assert!(tauri::async_runtime::block_on(client.meta(&server)).is_none(), "nothing answers any more");
    }

    #[test]
    fn the_settings_page_reaches_only_settings_routes() {
        assert!(ai_settings_path_allowed("/api/ai-settings"));
        assert!(ai_settings_path_allowed("/api/ai-settings/keys/groq/test"));
        assert!(ai_settings_path_allowed("/api/ai-settings/models/openrouter/writing/100"));
        for bad in [
            "/api/me",
            "/api/ai-settings/../me",
            "/api/ai-settings//x",
            "/api/ai-settingsx",
            "api/ai-settings",
            "/api/ai-settings?x=1",
            "/api/ai-settings/models/openrouter/writing?offset=100",
        ] {
            assert!(!ai_settings_path_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn embedded_key_sync_refuses_missing_secret_or_non_loopback_server_before_network_access() {
        let client = Client::new();
        let local = test_session(Url::parse("http://127.0.0.1:43180").unwrap());
        assert!(matches!(
            tauri::async_runtime::block_on(client.replace_embedded_provider_keys(&local, "", &[])),
            Err(ApiError::BadResponse),
        ));
        // Nothing was synced, so nobody may be told that a key is missing.
        assert!(!client.needs_provider_key());
        let hosted = test_session(Url::parse("https://gloss.example").unwrap());
        assert!(matches!(
            tauri::async_runtime::block_on(client.replace_embedded_provider_keys(
                &hosted,
                "test-only-launch-secret",
                &[],
            )),
            Err(ApiError::BadResponse),
        ));
    }
}
