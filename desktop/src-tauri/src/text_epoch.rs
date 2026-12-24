//! The server's text epoch as the Mac client sees it.
//!
//! "Forget my texts" bumps the epoch on the server and erases the stored
//! sentences. From that moment ambient sends must stop until a fresh
//! qualifying action authorizes an exact scope: either an explicit check of
//! that scope, or a verified human edit that produced those exact sentences
//! in the live field. The epoch is synced through `/api/me` (one HTTP call
//! per session); a `409 texts_forgotten` carries the new epoch in
//! `error.textEpoch` and also advances this store. A later response never
//! rolls the epoch back, and nothing here survives a session, learner or
//! origin change: every entry is bound to the stored session's origin and
//! token plus the learner id `/api/me` reported, and any mismatch resets to
//! unknown. Unknown means hold: ambient sends wait for a successful sync,
//! while an explicit check still goes out (the server fences it).
//!
//! Authorizations are occurrence-scoped, not text-scoped: an entry names the
//! field, the exact normalized sentence and which occurrence of that
//! sentence in the field it is, so an approval never releases an equal
//! sentence in another field or an unapproved twin in the same one.

use std::collections::{HashMap, HashSet};

use crate::api::Session;
use crate::state::{AppState, lock};

/// An explicit scope without a tracked field (clipboard selection): stored,
/// so deliberate checks keep working, but never matched by a field request.
pub const NO_FIELD: u64 = u64::MAX;
/// Sentences carried per settings event: the webview never holds more.
const MAX_AUTHORIZED_PER_REQUEST: usize = 64;

#[derive(serde::Deserialize, serde::Serialize)]
struct StoredEpoch {
    origin: String,
    learner_id: String,
    epoch: u64,
}

fn stored_epoch(state: &AppState, origin: &str, learner_id: &str) -> Option<u64> {
    let path = state.store.directory().join("writing-epoch.json");
    #[cfg(test)]
    crate::settings::assert_test_store_isolated(&path);
    let saved: StoredEpoch = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (saved.origin == origin && saved.learner_id == learner_id).then_some(saved.epoch)
}

fn persist_epoch(state: &AppState, gate: &EpochGate) {
    let (Some(epoch), Some(learner_id)) = (gate.epoch, &gate.learner_id) else {
        return;
    };
    if epoch == 0 || stored_epoch(state, &gate.origin, learner_id).is_some_and(|saved| saved >= epoch) {
        return;
    }
    let path = state.store.directory().join("writing-epoch.json");
    let temporary = path.with_extension("tmp");
    let saved = StoredEpoch { origin: gate.origin.clone(), learner_id: learner_id.clone(), epoch };
    let Ok(bytes) = serde_json::to_vec(&saved) else { return };
    if std::fs::create_dir_all(state.store.directory()).is_ok() && std::fs::write(&temporary, bytes).is_ok() {
        let _ = std::fs::rename(temporary, path);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AuthOcc {
    pub token: u64,
    pub sentence: String,
    pub occurrence: u32,
}

/// One sentence Rust authorizes for a field, as the settings event carries.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedSentence {
    pub sentence: String,
    pub occurrence: u32,
}

#[derive(Debug, Default)]
pub struct EpochGate {
    origin: String,
    session_token: String,
    learner_id: Option<String>,
    epoch: Option<u64>,
    revision: u64,
    forgetting: bool,
    authorized: HashSet<AuthOcc>,
}

fn origin_of(session: &Session) -> String {
    super::settings::origin_string(&session.server)
}

/// True when this state belongs to `session`: same origin and same stored
/// token. Anything else (rotation, sign-out, another server) is a stranger.
fn bound(gate: &EpochGate, session: &Session) -> bool {
    gate.origin == origin_of(session) && gate.session_token == session.token && !session.token.is_empty()
}

/// Drops the state when `session` is a stranger, so no epoch or approval
/// ever attaches to another session, learner or server.
fn ensure_bound(state: &AppState, session: &Session) {
    let mut gate = lock(&state.text_epoch);
    if !bound(&gate, session) {
        let revision = gate.revision.wrapping_add(1);
        *gate = EpochGate {
            origin: origin_of(session),
            session_token: session.token.clone(),
            learner_id: None,
            epoch: None,
            revision,
            forgetting: false,
            authorized: HashSet::new(),
        };
    }
}

/// The epoch the next proofread reports as `knownEpoch`. Unknown (never
/// synced, reset by forget, or a stranger session) reports zero: the server
/// accepts that only while its own epoch is zero, otherwise it answers 409
/// and the client learns the epoch from the conflict.
#[cfg(test)]
pub fn known_epoch(state: &AppState, session: &Session) -> u64 {
    let gate = lock(&state.text_epoch);
    if !bound(&gate, session) {
        return 0;
    }
    gate.epoch.unwrap_or(0)
}

/// True when ambient sends wait because the server has not answered yet, not
/// because the person asked to forget their texts.
pub fn unreachable(state: &AppState, session: &Session) -> bool {
    let gate = lock(&state.text_epoch);
    bound(&gate, session) && gate.epoch.is_none() && !gate.forgetting
}

/// Sync the epoch for this session through `/api/me`, at most one HTTP call
/// per session: the token or origin change resets first, so a new learner
/// always re-syncs and re-binds. Returns the synced epoch, or `None` when
/// identity is unresolved. A changed learner id under the same token is
/// treated as a stranger: unknown, hold ambient.
pub async fn sync_epoch(state: &AppState, session: &Session) -> Option<u64> {
    ensure_bound(state, session);
    let revision = {
        let gate = lock(&state.text_epoch);
        if gate.forgetting {
            return None;
        }
        if gate.epoch.is_some() {
            return gate.epoch;
        }
        gate.revision
    };
    let synced = match state.client.me(session).await {
        // Older servers omit the field: they have no forget epoch, so the
        // normal automatic path applies instead of holding every send.
        Ok(me) => Some((me.text_epoch.unwrap_or(0), nonempty(me.learner.id))),
        Err(_) => {
            log::info!("[gloss] text epoch stays unknown");
            None
        }
    };
    if let Some((epoch, learner)) = synced {
        let mut gate = lock(&state.text_epoch);
        if !bound(&gate, session) || gate.forgetting || gate.revision != revision {
            return None;
        }
        match (gate.learner_id.clone(), learner.clone()) {
            (Some(known), Some(fresh)) if known != fresh => {
                // The same token now names another learner: treat it as a
                // stranger instead of attaching either epoch to it.
                gate.learner_id = None;
                gate.epoch = None;
                gate.authorized.clear();
                return None;
            }
            _ => {}
        }
        let previous = learner.as_deref().and_then(|id| stored_epoch(state, &gate.origin, id)).unwrap_or(0);
        if learner.is_some() {
            gate.learner_id = learner;
        }
        let next = gate.epoch.unwrap_or(0).max(epoch).max(previous);
        gate.epoch = Some(next);
        persist_epoch(state, &gate);
        return Some(next);
    }
    None
}

fn nonempty(value: String) -> Option<String> {
    if value.is_empty() { None } else { Some(value) }
}

/// Learn a newer epoch from a `409 texts_forgotten` for the session that
/// sent the request. A stranger session learns nothing: the conflict is
/// dropped. Only advances, never rolls back; new-epoch authorizations start
/// empty, so every ambient send waits for a fresh qualifying action.
pub fn note_forgotten(state: &AppState, session: &Session, epoch: u64) {
    let mut gate = lock(&state.text_epoch);
    if !bound(&gate, session) || gate.forgetting {
        return;
    }
    let next = gate.epoch.unwrap_or(0).max(epoch);
    if gate.epoch != Some(next) {
        gate.epoch = Some(next);
        gate.authorized.clear();
        persist_epoch(state, &gate);
    }
}

/// Freeze reconciliation until the current erase request returns.
pub fn begin_forget(state: &AppState, session: &Session) -> bool {
    ensure_bound(state, session);
    let mut gate = lock(&state.text_epoch);
    if gate.forgetting || !bound(&gate, session) {
        return false;
    }
    gate.revision = gate.revision.wrapping_add(1);
    gate.forgetting = true;
    gate.authorized.clear();
    true
}

pub fn finish_forget(state: &AppState, session: &Session, epoch: Option<u64>) {
    let mut gate = lock(&state.text_epoch);
    if bound(&gate, session) && gate.forgetting {
        gate.epoch = epoch.map(|reported| gate.epoch.unwrap_or(0).max(reported));
        gate.forgetting = false;
        persist_epoch(state, &gate);
    }
}

pub fn session_is_current(state: &AppState, session: &Session) -> bool {
    state.session().is_some_and(|live| {
        live.token == session.token && live.server == session.server && live.cookie_name == session.cookie_name
    })
}

/// Forget the synced epoch (local forget, sign-out, origin change): the next
/// ambient send re-syncs through `/api/me`, explicit checks keep going with
/// the server as the fence. The binding stays: a stranger still resets.
#[cfg(test)]
pub fn reset_unknown(state: &AppState, origin: &str) {
    let mut gate = lock(&state.text_epoch);
    if gate.origin == origin {
        gate.revision = gate.revision.wrapping_add(1);
        gate.epoch = None;
        gate.authorized.clear();
    }
}

pub fn clear_authorizations(state: &AppState) {
    lock(&state.text_epoch).authorized.clear();
}

/// Authorize exact occurrences for a field: the scope of a deliberate check,
/// or sentences a verified human edit produced in the live field. Entries
/// name the field, the sentence and which twin it is; a different field,
/// session or epoch never matches them.
pub fn authorize_occurrences(state: &AppState, session: &Session, token: u64, items: &[(String, u32)]) {
    ensure_bound(state, session);
    let mut gate = lock(&state.text_epoch);
    if !bound(&gate, session) || gate.forgetting {
        return;
    }
    // Bounded: a fresh scope replaces a stale overflow instead of growing
    // without limit across long-forgotten epochs.
    if gate.authorized.len() > 4096 {
        gate.authorized.clear();
    }
    gate.authorized.extend(items.iter().map(|(sentence, occurrence)| AuthOcc {
        token,
        sentence: crate::text::normalize(sentence),
        occurrence: *occurrence,
    }));
}

/// What a local check request carries for its field: the synced epoch, and
/// the authorized occurrences of that field. Bounded, so the settings event
/// stays small; the reader enforces the same rule again before any HTTP
/// attempt. A stranger session or an unknown epoch travels as zero with no
/// authorizations.
pub fn request_view(state: &AppState, session: &Session, field_token: u64) -> (u64, Vec<AuthorizedSentence>) {
    let gate = lock(&state.text_epoch);
    if !bound(&gate, session) || gate.forgetting {
        return (0, Vec::new());
    }
    let epoch = gate.epoch.unwrap_or(0);
    if epoch == 0 {
        return (epoch, Vec::new());
    }
    let authorized = gate
        .authorized
        .iter()
        .filter(|entry| entry.token == field_token)
        .take(MAX_AUTHORIZED_PER_REQUEST)
        .map(|entry| AuthorizedSentence { sentence: entry.sentence.clone(), occurrence: entry.occurrence })
        .collect();
    (epoch, authorized)
}

/// The bound privacy view for one field: `(epoch, authorized, revision)`, or
/// `None` when the gate is unbound, forgetting, or the epoch is unknown.
/// Check-memory posts capture this at the action that proved the write and
/// re-verify epoch+revision inside their thread, so a forget (which bumps
/// the revision and clears grants) or a learner/session switch can never
/// receive text or keys captured before it.
pub fn bound_view(
    state: &AppState,
    session: &Session,
    field_token: u64,
) -> Option<(u64, Vec<AuthorizedSentence>, u64)> {
    let gate = lock(&state.text_epoch);
    if !bound(&gate, session) || gate.forgetting {
        return None;
    }
    let epoch = gate.epoch?;
    let authorized = if epoch == 0 {
        Vec::new()
    } else {
        gate.authorized
            .iter()
            .filter(|entry| entry.token == field_token)
            .take(MAX_AUTHORIZED_PER_REQUEST)
            .map(|entry| AuthorizedSentence { sentence: entry.sentence.clone(), occurrence: entry.occurrence })
            .collect()
    };
    Some((epoch, authorized, gate.revision))
}

/// Whether this exact batch may go out on an ambient trigger: the epoch is
/// zero (nothing forgotten), or every occurrence of every batch sentence in
/// the field is authorized for this session and epoch. Unknown epoch, a
/// stranger session, an unmapped batch and partial coverage all hold.
pub fn ambient_batch_allowed(
    state: &AppState,
    session: &Session,
    field_token: u64,
    full_text_norm: &str,
    batch: &[String],
) -> bool {
    let gate = lock(&state.text_epoch);
    if !bound(&gate, session) || gate.forgetting {
        return false;
    }
    match gate.epoch {
        None => false,
        Some(0) => true,
        Some(_) => match occurrence_indices(full_text_norm, batch) {
            None => false,
            Some(indexed) => indexed.iter().all(|(sentence, occurrence)| {
                gate.authorized.contains(&AuthOcc {
                    token: field_token,
                    sentence: sentence.clone(),
                    occurrence: *occurrence,
                })
            }),
        },
    }
}

/// Each batch sentence mapped to its occurrence index in the full field
/// text, in batch order. None when a batch sentence is absent: the batch no
/// longer describes this field, so nothing about it may go out.
pub fn occurrence_indices(full_text_norm: &str, batch: &[String]) -> Option<Vec<(String, u32)>> {
    let mut counts: HashMap<String, u32> = HashMap::new();
    let mut indexed = Vec::with_capacity(batch.len());
    let mut at = 0;
    for sentence in crate::auto_check::ai_schedule::split_sentences(full_text_norm) {
        let text = sentence.text;
        let occurrence = counts.get(&text).copied().unwrap_or(0);
        if at < batch.len() && batch[at] == text {
            indexed.push((text.clone(), occurrence));
            at += 1;
        }
        counts.insert(text, occurrence + 1);
    }
    if at == batch.len() { Some(indexed) } else { None }
}
