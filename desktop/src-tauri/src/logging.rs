//! The gloss log and crash reporting.
//!
//! Two promises live here:
//! - a panic is written to the log once, with the thread name and the source
//!   place, and never with the panic message (a slicing panic quotes the text
//!   the person was writing);
//! - the log keeps at least a day of normal use, in a handful of rotated files
//!   of bounded size.
//!
//! The release profile unwinds (see `Cargo.toml`), so a panic on a background
//! thread ends that thread or, where the thread wraps its work in [`guarded`],
//! only the event being handled.

use std::collections::HashMap;
use std::fmt;
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri_plugin_log::RotationStrategy;

use crate::state::lock;

/// Size at which the active log file is archived.
pub const LOG_FILE_BYTES: u128 = 1_000_000;
/// Files kept on disk: the active one plus the archived ones.
pub const LOG_FILES_KEPT: usize = 5;
/// Generous upper bound of one log line, used to size the log.
pub const LOG_LINE_BYTES: u128 = 160;
/// Busy upper bound of lines per hour, measured from real logs: every focus
/// change, every typing pause that runs a local check and every model call
/// writes a line, so a busy hour of typing writes about 1,500 to 2,000 lines.
#[cfg(test)]
pub const LOG_LINES_PER_HOUR: u128 = 2000;
/// Hours of a day that may be that busy; the rest of the day is far quieter.
#[cfg(test)]
pub const LOG_BUSY_HOURS_PER_DAY: u128 = 8;
const ENGINE_LOG_NAME: &str = "engine.log";
const ENGINE_LOG_MAX_INPUT_LINE_BYTES: usize = 4_096;
const ENGINE_LOG_REDACTED_LINE: &str = "[gloss] engine output omitted";
/// Message-byte cap for a fully validated `model request` line. Unknown
/// lines keep the global [`LOG_LINE_BYTES`] cap.
const MAX_MODEL_REQUEST_MESSAGE_BYTES: usize = 400;

fn valid_engine_role(role: &str) -> bool {
    matches!(role, "proofread" | "detect" | "learning")
}

fn valid_engine_client(client: &str) -> bool {
    matches!(client, "desktop" | "extension" | "web" | "unknown")
}

/// The event and available field identity at the point a surface was hidden.
/// Copy it into the main-thread task so the next reader event cannot change it.
#[derive(Clone, Copy, Default)]
pub(crate) struct HideContext {
    pub trigger: Option<&'static str>,
    pub same_element: Option<bool>,
}

impl HideContext {
    pub fn at(trigger: &'static str) -> Self {
        Self { trigger: Some(trigger), same_element: None }
    }

    pub fn reason(self, reason: &'static str) -> HideReason {
        HideReason { reason, context: self }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct HideReason {
    reason: &'static str,
    context: HideContext,
}

impl From<&'static str> for HideReason {
    fn from(reason: &'static str) -> Self {
        HideContext::default().reason(reason)
    }
}

impl fmt::Display for HideReason {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let trigger = self.context.trigger.unwrap_or(self.reason);
        let same_element = match self.context.same_element {
            Some(true) => "true",
            Some(false) => "false",
            None => "unknown",
        };
        write!(formatter, "{} trigger={trigger} same_element={same_element}", self.reason)
    }
}

/// The log plugin with gloss's size and rotation: old files are archived with
/// a date, and only the oldest is dropped once [`LOG_FILES_KEPT`] is reached.
pub fn plugin_builder() -> tauri_plugin_log::Builder {
    tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Info)
        .max_file_size(LOG_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(LOG_FILES_KEPT))
}

/// Captures only approved diagnostic fields from the embedded server. The
/// actual process output can contain request bodies, learner text or keys, so
/// unknown lines are represented by one fixed marker instead of being copied.
#[derive(Clone)]
pub(crate) struct EngineOutputLog {
    state: Arc<Mutex<EngineLogState>>,
}

struct EngineLogState {
    path: PathBuf,
    size: u64,
    max_bytes: u64,
    files_kept: usize,
}

impl EngineOutputLog {
    pub(crate) fn for_app_data(app_data_dir: &Path) -> io::Result<Self> {
        Self::new_at(engine_log_directory(app_data_dir), LOG_FILE_BYTES as u64, LOG_FILES_KEPT)
    }

    fn new_at(directory: PathBuf, max_bytes: u64, files_kept: usize) -> io::Result<Self> {
        if max_bytes == 0 || files_kept == 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid engine log limits"));
        }
        fs::create_dir_all(&directory)?;
        #[cfg(unix)]
        fs::set_permissions(&directory, Permissions::from_mode(0o700))?;

        let path = directory.join(ENGINE_LOG_NAME);
        let existing_size = match fs::metadata(&path) {
            Ok(metadata) => metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
            Err(error) => return Err(error),
        };
        if existing_size >= max_bytes {
            rotate_engine_files(&path, files_kept)?;
        }
        let file = open_private_append(&path)?;
        let size = file.metadata()?.len();
        drop(file);
        Ok(Self { state: Arc::new(Mutex::new(EngineLogState { path, size, max_bytes, files_kept })) })
    }

    fn write_output(&self, stream: &str, raw: &[u8], truncated: bool) -> io::Result<()> {
        // Pair the validated text with its kind: only a line that fully
        // passed the strict model-request validation may use the longer cap.
        // A validated request over the message cap is rejected wholesale,
        // never truncated into a partial-looking line.
        let (message, is_model_request) = if truncated {
            (ENGINE_LOG_REDACTED_LINE.to_owned(), false)
        } else {
            let line = String::from_utf8_lossy(raw);
            let line = line.trim();
            let is_model_request = line.starts_with("[gloss] model request ");
            safe_engine_line(line)
                .filter(|message| !is_model_request || message.len() <= MAX_MODEL_REQUEST_MESSAGE_BYTES)
                .map_or_else(|| (ENGINE_LOG_REDACTED_LINE.to_owned(), false), |message| (message, is_model_request))
        };
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        let mut record = format!("{timestamp} {stream}: {message}\n").into_bytes();
        if !is_model_request && record.len() > LOG_LINE_BYTES as usize {
            record.truncate(LOG_LINE_BYTES as usize - 1);
            record.push(b'\n');
        }

        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if record.len() as u64 > state.max_bytes {
            record.truncate(state.max_bytes as usize);
            if let Some(last) = record.last_mut() {
                *last = b'\n';
            }
        }
        if state.size + record.len() as u64 > state.max_bytes {
            rotate_engine_files(&state.path, state.files_kept)?;
            state.size = 0;
        }
        let mut file = open_private_append(&state.path)?;
        file.write_all(&record)?;
        file.flush()?;
        state.size += record.len() as u64;
        Ok(())
    }
}

/// Reads a child stream in bounded chunks; a long unbroken line is discarded
/// as a whole so its tail cannot smuggle sensitive content past the filter.
pub(crate) fn capture_engine_output<R: Read + Send + 'static>(
    mut reader: R,
    output: EngineOutputLog,
    stream: &'static str,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut buffer = [0u8; 2_048];
        let mut line = Vec::with_capacity(512);
        let mut truncated = false;
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    if !line.is_empty() || truncated {
                        let _ = output.write_output(stream, &line, truncated);
                    }
                    return;
                }
                Ok(count) => {
                    for byte in &buffer[..count] {
                        if *byte == b'\n' {
                            let _ = output.write_output(stream, &line, truncated);
                            line.clear();
                            truncated = false;
                        } else if line.len() < ENGINE_LOG_MAX_INPUT_LINE_BYTES {
                            line.push(*byte);
                        } else {
                            truncated = true;
                        }
                    }
                }
                Err(_) => {
                    let _ = output.write_output(stream, b"engine output read failed", false);
                    return;
                }
            }
        }
    })
}

#[expect(clippy::needless_return, reason = "cfg blocks each return for their platform")]
fn engine_log_directory(app_data_dir: &Path) -> PathBuf {
    #[cfg(test)]
    {
        return app_data_dir.join("logs");
    }

    #[cfg(all(not(test), target_os = "macos"))]
    {
        return macos_engine_log_directory(app_data_dir);
    }

    #[cfg(all(not(test), target_os = "windows"))]
    {
        let app_id = app_data_dir.file_name().unwrap_or_else(|| std::ffi::OsStr::new("gloss.desktop"));
        return std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|base| base.join(app_id).join("logs"))
            .unwrap_or_else(|| app_data_dir.join("logs"));
    }

    #[cfg(all(not(test), not(any(target_os = "macos", target_os = "windows"))))]
    {
        app_data_dir.join("logs")
    }
}

fn macos_engine_log_directory(app_data_dir: &Path) -> PathBuf {
    let app_id = app_data_dir.file_name().unwrap_or_else(|| std::ffi::OsStr::new("gloss.desktop"));
    let library_dir = app_data_dir
        .parent()
        .and_then(Path::parent)
        .filter(|path| path.file_name().and_then(|name| name.to_str()) == Some("Library"));
    library_dir.map(|library| library.join("Logs").join(app_id)).unwrap_or_else(|| app_data_dir.join("logs"))
}

/// Strict full form of a counted model request, the only accepted shape:
/// `[gloss] model request role=<role> client=<client> sentences=<n>
/// provider=<provider> model=<model> fallback=<0|1> input_tokens=<n>
/// cached_tokens=<n> output_tokens=<n> status=<status> retry_after_s=<n|->`.
/// Roles are bounded lowercase/digits/underscore, clients are a fixed set,
/// providers are bounded ASCII with `-`, models are `[A-Za-z0-9@._:/-]{1,160}`,
/// counts are exact digits (no `+`, no spaces) and retry is a count or `-`.
/// Parsed by sequential field prefixes: separated junk, doubled spaces,
/// newlines and trailing tails all fail. No prefixes, no text.
fn safe_model_request_line(raw: &str) -> Option<String> {
    // Sequential field prefixes: any doubled space, missing field,
    // reordered field, newline or trailing tail fails the parse.
    if raw.bytes().any(|byte| byte == b'\n' || byte == b'\r') {
        return None;
    }
    let (role, rest) = take_request_field(raw, "role=")?;
    if role.is_empty()
        || role.len() > 32
        || !role.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return None;
    }
    let (client, rest) = take_request_field(rest, " client=")?;
    if !matches!(client, "desktop" | "extension" | "web" | "unknown") {
        return None;
    }
    let (sentences, rest) = take_request_field(rest, " sentences=")?;
    exact_request_digits(sentences)?;
    let (provider, rest) = take_request_field(rest, " provider=")?;
    if provider.is_empty()
        || provider.len() > 32
        || !provider.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return None;
    }
    let (model, rest) = take_request_field(rest, " model=")?;
    if model.is_empty()
        || model.len() > 160
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'@' | b'.' | b'_' | b':' | b'/' | b'-'))
    {
        return None;
    }
    let (fallback, rest) = take_request_field(rest, " fallback=")?;
    if !matches!(fallback, "0" | "1") {
        return None;
    }
    let (input_tokens, rest) = take_request_field(rest, " input_tokens=")?;
    exact_request_digits(input_tokens)?;
    let (cached_tokens, rest) = take_request_field(rest, " cached_tokens=")?;
    exact_request_digits(cached_tokens)?;
    let (output_tokens, rest) = take_request_field(rest, " output_tokens=")?;
    exact_request_digits(output_tokens)?;
    let (status, rest) = take_request_field(rest, " status=")?;
    if !matches!(status, "ok" | "provider_limit" | "local_limit" | "error") {
        return None;
    }
    let retry = rest.strip_prefix(" retry_after_s=")?;
    if retry != "-" {
        exact_request_digits(retry)?;
    }
    Some(format!(
        "[gloss] model request role={role} client={client} sentences={sentences} provider={provider} model={model} fallback={fallback} input_tokens={input_tokens} cached_tokens={cached_tokens} output_tokens={output_tokens} status={status} retry_after_s={retry}"
    ))
}

/// Splits one `prefix<value>` head off `rest`, returning the value and the
/// remainder starting at its terminating space. A value must be non-empty
/// and single-spaced: doubled spaces, missing fields and trailing tails
/// fail here.
fn take_request_field<'a>(rest: &'a str, prefix: &str) -> Option<(&'a str, &'a str)> {
    let after = rest.strip_prefix(prefix)?;
    let end = after.find(' ')?;
    let (value, tail) = after.split_at(end);
    if value.is_empty() {
        return None;
    }
    Some((value, tail))
}

/// Exact unsigned digits: no sign, no spaces, at least one digit.
fn exact_request_digits(value: &str) -> Option<()> {
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) { Some(()) } else { None }
}

/// `[gloss] sentence memory migrated=<n> role=<role> client=<client>`:
/// finite labels and exact digits only, no tail.
fn safe_sentence_memory_migrated_line(line: &str) -> Option<String> {
    let raw = line.strip_prefix("[gloss] sentence memory migrated=")?;
    let (count, rest) = take_request_field(raw, "")?;
    let (role, rest) = take_request_field(rest, " role=")?;
    let client = rest.strip_prefix(" client=")?;
    if !valid_engine_role(role) || !valid_engine_client(client) {
        return None;
    }
    exact_request_digits(count)?;
    Some(format!("[gloss] sentence memory migrated={count} role={role} client={client}"))
}

fn safe_engine_line(line: &str) -> Option<String> {
    if let Some(raw) = line.strip_prefix("[gloss] model request ") {
        return safe_model_request_line(raw);
    }
    if let Some(minutes) = line.strip_prefix("[gloss] text erase pending minutes=") {
        exact_request_digits(minutes)?;
        return Some(line.to_owned());
    }
    if let Some(raw) = line.strip_prefix("[gloss] sentence reuse ") {
        let (role, rest) = take_request_field(raw, "role=")?;
        let (client, rest) = take_request_field(rest, " client=")?;
        let (cached, rest) = take_request_field(rest, " cached=")?;
        let sent = rest.strip_prefix(" sent=")?;
        if !valid_engine_role(role) || !valid_engine_client(client) {
            return None;
        }
        exact_request_digits(cached)?;
        exact_request_digits(sent)?;
        return Some(line.to_owned());
    }
    if line.starts_with("[gloss] sentence memory migrated=") {
        return safe_sentence_memory_migrated_line(line);
    }
    if line == "[gloss] unexpected server error" {
        return Some(line.to_owned());
    }
    if let Some(raw) = line.strip_prefix("[gloss] model provider status: ") {
        if raw.bytes().all(|byte| byte.is_ascii_digit()) {
            if let Ok(status) = raw.parse::<u16>() {
                if (100..=599).contains(&status) {
                    return Some(format!("[gloss] model provider status: {status}"));
                }
            }
        }
        return None;
    }
    if let Some(raw) = line.strip_prefix("[gloss] model fallback ") {
        let fields: Vec<&str> = raw.split_whitespace().collect();
        if fields.len() == 3 {
            let task = fields[0].strip_prefix("task=")?;
            let provider = fields[1].strip_prefix("provider=")?;
            let reason = fields[2].strip_prefix("reason=")?;
            if ["writing", "practice", "dictation"].contains(&task)
                && safe_component(provider, 32)
                && safe_component(reason, 32)
            {
                return Some(format!("[gloss] model fallback task={task} provider={provider} reason={reason}"));
            }
        }
        return None;
    }
    if let Some(raw) = line.strip_prefix("[gloss] model failed ") {
        return safe_model_failed_line(raw);
    }
    if let Some(raw) = line.strip_prefix("[gloss] model request incomplete: ") {
        let fields: Vec<&str> = raw.split_whitespace().collect();
        if fields.len() == 2 && safe_component(fields[0], 32) && fields[1].bytes().all(|byte| byte.is_ascii_digit()) {
            return Some(format!("[gloss] model request incomplete: {} {}", fields[0], fields[1]));
        }
        return None;
    }
    if let Some(reason) = line.strip_prefix("[gloss] model output rejected: ") {
        if ["truncated", "empty_content", "envelope_not_json", "invalid_output"].contains(&reason) {
            return Some(line.to_owned());
        }
        return None;
    }
    if let Some(kind) = line.strip_prefix("[gloss] unexpected non-error thrown: ") {
        if ["object", "string", "number", "boolean", "undefined", "symbol", "function", "bigint"].contains(&kind) {
            return Some(line.to_owned());
        }
        return None;
    }
    if let Some(name) = line.strip_prefix("[gloss] health check failed: ") {
        if safe_component(name, 32) {
            return Some(line.to_owned());
        }
    }
    None
}

/// `[gloss] model failed task=<task> route=<primary|fallback> provider=<id>
/// status=<http|-> code=<code> retry_after_s=<n|-> suppressed=<n>`: one line
/// per failed model call. Fixed labels and numbers only, never text or keys.
fn safe_model_failed_line(raw: &str) -> Option<String> {
    let fields: Vec<&str> = raw.split(' ').collect();
    if fields.len() != 7 {
        return None;
    }
    let task = fields[0].strip_prefix("task=")?;
    let route = fields[1].strip_prefix("route=")?;
    let provider = fields[2].strip_prefix("provider=")?;
    let status = fields[3].strip_prefix("status=")?;
    let code = fields[4].strip_prefix("code=")?;
    let retry = fields[5].strip_prefix("retry_after_s=")?;
    let suppressed = fields[6].strip_prefix("suppressed=")?;
    if !["writing", "practice", "dictation"].contains(&task)
        || !["primary", "fallback"].contains(&route)
        || !(provider == "-" || safe_component(provider, 32))
        || !safe_component(code, 40)
    {
        return None;
    }
    if status != "-" {
        exact_request_digits(status)?;
        if !(100..=599).contains(&status.parse::<u16>().ok()?) {
            return None;
        }
    }
    if retry != "-" {
        exact_request_digits(retry)?;
        retry.parse::<u32>().ok()?;
    }
    exact_request_digits(suppressed)?;
    suppressed.parse::<u32>().ok()?;
    Some(format!(
        "[gloss] model failed task={task} route={route} provider={provider} status={status} code={code} retry_after_s={retry} suppressed={suppressed}"
    ))
}

fn safe_component(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn rotate_engine_files(path: &Path, files_kept: usize) -> io::Result<()> {
    if files_kept <= 1 {
        if path.exists() {
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    let oldest = rotated_path(path, files_kept - 1);
    if oldest.exists() {
        fs::remove_file(oldest)?;
    }
    for index in (1..files_kept - 1).rev() {
        let source = rotated_path(path, index);
        if source.exists() {
            fs::rename(source, rotated_path(path, index + 1))?;
        }
    }
    if path.exists() {
        fs::rename(path, rotated_path(path, 1))?;
    }
    Ok(())
}

fn rotated_path(path: &Path, index: usize) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{index}"));
    path.with_file_name(name)
}

fn open_private_append(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(path)?;
    #[cfg(unix)]
    file.set_permissions(Permissions::from_mode(0o600))?;
    Ok(file)
}

/// How many panics at one source place are written in full before the log
/// only notes every hundredth, so a loop of panics cannot push the history
/// out of the rotated files.
const FULL_REPORTS_PER_SITE: u32 = 3;
const REPEAT_REPORT_EVERY: u32 = 1000;

/// Whether the `seen`-th repeat of the same event is written: the first few
/// in full, then only every [`REPEAT_REPORT_EVERY`]th.
fn repeat_is_logged(seen: u32) -> bool {
    seen <= FULL_REPORTS_PER_SITE || seen % REPEAT_REPORT_EVERY == 0
}

/// How long a panicking thread waits for its report to be written. The report
/// runs on a helper thread: if the panic happened while this thread held the
/// logger's own lock, writing from here would wait on itself forever.
const PANIC_REPORT_WAIT: Duration = Duration::from_millis(500);

/// Lets one report run at a time; a panic inside a report, or a second panic
/// while one is being written, is skipped instead of looping.
struct ReportGate(AtomicBool);

impl ReportGate {
    const fn new() -> Self {
        Self(AtomicBool::new(false))
    }
}

fn report_without_blocking(
    gate: &ReportGate,
    report: &Arc<dyn Fn(String) + Send + Sync>,
    line: String,
    wait: Duration,
) {
    if gate.0.swap(true, Ordering::AcqRel) {
        return;
    }
    let (done, finished) = mpsc::channel();
    let report = Arc::clone(report);
    let spawned = thread::Builder::new().name("gloss-panic-report".into()).spawn(move || {
        report(line);
        let _ = done.send(());
    });
    if spawned.is_ok() {
        let _ = finished.recv_timeout(wait);
    }
    gate.0.store(false, Ordering::Release);
}

/// One log line for a panic. The panic message is deliberately not an
/// argument: it can quote the person's text.
pub fn panic_line(thread: Option<&str>, file: Option<&str>, line: Option<u32>, seen: u32) -> String {
    let thread = thread.unwrap_or("unnamed");
    let place = match (file, line) {
        (Some(file), Some(line)) => format!("{}:{line}", short_path(file)),
        (Some(file), None) => short_path(file),
        _ => "unknown place".to_owned(),
    };
    if seen > 1 {
        format!("[gloss] panic in thread \"{thread}\" at {place} (occurrence {seen})")
    } else {
        format!("[gloss] panic in thread \"{thread}\" at {place}")
    }
}

/// The last two path components, so a log never carries a build machine's
/// home folder.
fn short_path(file: &str) -> String {
    let parts: Vec<&str> = file.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
    let keep = parts.len().min(if parts.contains(&"src") && parts.len() > 2 { 3 } else { 2 });
    parts[parts.len() - keep..].join("/")
}

/// Replaces the default panic hook, which prints the message, with one that
/// reports through `report`. Installed once; later calls are ignored.
pub fn install_panic_hook_with(report: impl Fn(String) + Send + Sync + 'static) {
    static INSTALLED: Once = Once::new();
    static GATE: ReportGate = ReportGate::new();
    INSTALLED.call_once(|| {
        let report: Arc<dyn Fn(String) + Send + Sync> = Arc::new(report);
        let sites: Mutex<HashMap<(String, u32), u32>> = Mutex::new(HashMap::new());
        // Test builds keep the previous hook, so an assertion message of any
        // other test still reaches the test output. Release builds never do:
        // the default hook prints the message, which can quote the text.
        #[cfg(test)]
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            #[cfg(test)]
            previous(info);
            let location = info.location();
            let file = location.map(|place| place.file());
            let line = location.map(|place| place.line());
            let seen = {
                let mut sites = lock(&sites);
                let count = sites.entry((file.unwrap_or_default().to_owned(), line.unwrap_or_default())).or_insert(0);
                *count += 1;
                *count
            };
            if !repeat_is_logged(seen) {
                return;
            }
            let thread = std::thread::current();
            report_without_blocking(&GATE, &report, panic_line(thread.name(), file, line, seen), PANIC_REPORT_WAIT);
        }));
    });
}

/// The production hook: the line goes to the gloss log and is flushed at once,
/// because the next thing to happen may be the process ending.
pub fn install_panic_hook() {
    install_panic_hook_with(|line| {
        log::error!("{line}");
        log::logger().flush();
    });
}

/// Runs one unit of background work so that a panic in it costs only that unit.
/// Returns `None` after a panic. The panic itself is reported by the hook; the
/// payload is dropped unread because it can hold the person's text.
pub fn guarded<R>(what: &'static str, work: impl FnOnce() -> R) -> Option<R> {
    match panic::catch_unwind(AssertUnwindSafe(work)) {
        Ok(value) => Some(value),
        Err(_) => {
            // A field that panics on every read must not fill the log: the
            // first few recoveries are written, then only every thousandth.
            let seen = note_recovery(what);
            if repeat_is_logged(seen) {
                log::warn!("[gloss] {what}: recovered after a panic (occurrence {seen})");
            }
            None
        }
    }
}

/// Counts one more recovery of this kind of work and returns how many so far.
fn note_recovery(what: &'static str) -> u32 {
    let mut counts = lock(&RECOVERIES);
    let count = counts.entry(what).or_insert(0);
    *count = count.saturating_add(1);
    *count
}

static RECOVERIES: std::sync::LazyLock<Mutex<HashMap<&'static str, u32>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// One step of a background loop: runs `work` on `state`, and when it panics
/// runs `recover` so the loop can go on with the next event. Returns whether
/// the step finished without a panic.
pub fn guarded_step<S>(
    state: &mut S,
    what: &'static str,
    work: impl FnOnce(&mut S),
    recover: impl FnOnce(&mut S),
) -> bool {
    if guarded(what, || work(state)).is_some() {
        return true;
    }
    if guarded(what, || recover(state)).is_none() {
        log::warn!("[gloss] {what}: recovery failed too");
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Cursor;
    use std::sync::{Arc, Mutex};

    #[test]
    fn panic_line_names_thread_and_place_but_takes_no_message() {
        let line = panic_line(Some("gloss-field-reader"), Some("src/auto_check/ai_schedule.rs"), Some(141), 1);
        assert_eq!(line, "[gloss] panic in thread \"gloss-field-reader\" at src/auto_check/ai_schedule.rs:141");
    }

    #[test]
    fn panic_line_drops_a_build_machine_folder() {
        let home = ["", "builder", "work", "gloss", "desktop", "src-tauri", "src", "text.rs"].join("/");
        let line = panic_line(None, Some(&home), Some(7), 1);
        assert_eq!(line, "[gloss] panic in thread \"unnamed\" at src-tauri/src/text.rs:7");
        assert!(!line.contains("builder"));
    }

    #[test]
    fn repeated_panics_say_how_often() {
        let line = panic_line(Some("t"), Some("src/a.rs"), Some(1), 100);
        assert!(line.ends_with("(occurrence 100)"), "{line}");
    }

    #[test]
    fn the_hook_reports_the_place_and_never_the_message() {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&lines);
        install_panic_hook_with(move |line| sink.lock().unwrap().push(line));

        // Other tests may panic on purpose; only this thread's lines count.
        // The hook writes one report at a time and skips a panic that lands
        // while another test's report is being written, so a probe can be
        // skipped. The first few panics of a place are all reported: retry.
        let mut attempts = 0;
        let mine_count = || lines.lock().unwrap().iter().filter(|line| line.contains("hook-probe-thread")).count();
        while mine_count() == 0 && attempts < FULL_REPORTS_PER_SITE {
            attempts += 1;
            let handle = std::thread::Builder::new()
                .name("hook-probe-thread".into())
                .spawn(|| {
                    let secret = "private\u{a0}sentence \u{1F600} \u{41f}\u{440}\u{438}\u{432}\u{435}\u{442}";
                    let _ = guarded("probe", || -> () { panic!("quoted text: {secret}") });
                })
                .unwrap();
            handle.join().unwrap();
            // The report runs on a helper thread the panicking thread waits
            // for only briefly; on a loaded machine the line can land after
            // the join. A skipped probe never lands, so waiting costs only
            // time. Poll before deciding to retry, or a late line would be
            // followed by a second probe and count twice.
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while mine_count() == 0 && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        let lines = lines.lock().unwrap();
        let mine: Vec<&String> = lines.iter().filter(|line| line.contains("hook-probe-thread")).collect();
        assert_eq!(mine.len(), 1, "one reported panic, one line: {mine:?}");
        assert!(mine[0].contains("logging.rs:"), "the source place is named: {}", mine[0]);
        assert!(!mine[0].contains("private") && !mine[0].contains("quoted"), "no message: {}", mine[0]);
    }

    #[test]
    fn guarded_work_survives_a_panic_and_the_next_unit_runs() {
        assert_eq!(guarded("first", || -> u8 { panic!("boom") }), None);
        assert_eq!(guarded("second", || 7u8), Some(7));
    }

    #[test]
    fn a_loop_goes_on_with_the_next_event_after_a_panic() {
        #[derive(Default)]
        struct Reader {
            handled: Vec<u32>,
            recovered: u32,
        }
        let mut reader = Reader::default();
        for event in [1u32, 2, 3] {
            guarded_step(
                &mut reader,
                "probe loop",
                |reader| {
                    if event == 2 {
                        panic!("event two broke");
                    }
                    reader.handled.push(event);
                },
                |reader| reader.recovered += 1,
            );
        }
        assert_eq!(reader.handled, [1, 3], "the loop kept watching after the panic");
        assert_eq!(reader.recovered, 1, "recovery ran once, for the failed event");
    }

    #[test]
    fn the_log_keeps_a_day_and_stays_small() {
        let kept_bytes = LOG_FILE_BYTES * LOG_FILES_KEPT as u128;
        let quiet_hours = 24 - LOG_BUSY_HOURS_PER_DAY;
        // Quiet hours write about a tenth of a busy hour.
        let day_lines = LOG_LINES_PER_HOUR * LOG_BUSY_HOURS_PER_DAY + LOG_LINES_PER_HOUR / 10 * quiet_hours;
        let day_bytes = day_lines * LOG_LINE_BYTES;
        assert!(kept_bytes >= day_bytes, "{kept_bytes} bytes kept, {day_bytes} needed for a busy day");
        assert!(kept_bytes <= 8_000_000, "the log stays within a few megabytes: {kept_bytes}");
        const { assert!(LOG_FILES_KEPT >= 3, "old files are rotated, not dropped at the first limit") }
    }

    #[test]
    fn a_failure_that_repeats_all_day_cannot_fill_the_log() {
        // One event per 50 ms for a whole day, from either the hook or a recovery.
        let repeats: u32 = 20 * 60 * 60 * 24;
        let written = (1..=repeats).filter(|seen| repeat_is_logged(*seen)).count() as u128;
        assert!(written * LOG_LINE_BYTES < LOG_FILE_BYTES / 2, "{written} lines in a day is too many");
        assert!(repeat_is_logged(1) && repeat_is_logged(FULL_REPORTS_PER_SITE));
        assert!(!repeat_is_logged(FULL_REPORTS_PER_SITE + 1));
    }

    #[test]
    fn recovered_lines_are_throttled_for_one_repeating_failure() {
        let mut written = 0;
        for _ in 0..4000 {
            assert_eq!(guarded("throttle probe", || -> u8 { panic!("boom") }), None);
        }
        assert_eq!(note_recovery("throttle probe"), 4001, "every recovery is counted");
        for seen in 1..=4000 {
            if repeat_is_logged(seen) {
                written += 1;
            }
        }
        assert_eq!(written, 3 + 4);
    }

    #[test]
    fn a_report_that_cannot_finish_does_not_hold_the_panicking_thread() {
        let gate = ReportGate::new();
        let (release, blocked) = mpsc::channel::<()>();
        let blocked = Mutex::new(blocked);
        let report: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |_| {
            let _ = lock(&blocked).recv_timeout(Duration::from_secs(5));
        });
        let started = std::time::Instant::now();
        report_without_blocking(&gate, &report, "line".into(), Duration::from_millis(100));
        assert!(started.elapsed() < Duration::from_secs(2), "the thread waited for a stuck logger");
        let _ = release.send(());
    }

    #[test]
    fn a_report_that_panics_or_re_enters_is_skipped_not_repeated() {
        let gate = Arc::new(ReportGate::new());
        let calls = Arc::new(Mutex::new(0u32));
        let inner_gate = Arc::clone(&gate);
        let inner_calls = Arc::clone(&calls);
        type ReportFn = Arc<dyn Fn(String) + Send + Sync>;
        let holder: Arc<Mutex<Option<ReportFn>>> = Arc::new(Mutex::new(None));
        let inner_holder = Arc::clone(&holder);
        let report: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |line| {
            *lock(&inner_calls) += 1;
            let again = lock(&inner_holder).clone().expect("report stored");
            report_without_blocking(&inner_gate, &again, line, Duration::from_millis(50));
        });
        *lock(&holder) = Some(Arc::clone(&report));
        report_without_blocking(&gate, &report, "line".into(), Duration::from_secs(2));
        assert_eq!(*lock(&calls), 1, "a report written inside a report is skipped");
        // The gate opens again afterwards.
        report_without_blocking(&gate, &report, "line".into(), Duration::from_secs(2));
        assert_eq!(*lock(&calls), 2);
    }

    #[test]
    fn a_normal_report_is_written_before_the_panic_continues() {
        let gate = ReportGate::new();
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&lines);
        let report: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |line| lock(&sink).push(line));
        report_without_blocking(&gate, &report, "written".into(), PANIC_REPORT_WAIT);
        assert_eq!(*lock(&lines), vec!["written".to_owned()]);
    }

    #[test]
    fn mac_engine_log_sits_beside_the_gloss_log_directory() {
        let app_data = Path::new("test-home/Library/Application Support/gloss.desktop");
        assert_eq!(macos_engine_log_directory(app_data), PathBuf::from("test-home/Library/Logs/gloss.desktop"),);
    }

    #[test]
    fn engine_output_keeps_safe_provider_errors_and_redacts_keys_and_text() {
        let directory = test_log_directory("redaction");
        let output = EngineOutputLog::new_at(directory.clone(), 4_096, 3).expect("open private engine log");
        let key = ["sk", "or", "v1", "fixture", "private", "0123456789"].join("-");
        let unsafe_line = format!(
            "[gloss] model provider status: 401 authorization=Bearer {key} request_body=private text=written words"
        );
        let input = format!(
            "[gloss] model provider status: 401\n{unsafe_line}\n[gloss] model fallback task=writing provider=openrouter reason=http_503\n"
        );
        capture_engine_output(Cursor::new(input.into_bytes()), output.clone(), "stderr")
            .join()
            .expect("finish reading the child output");
        drop(output);

        let contents = fs::read_to_string(directory.join(ENGINE_LOG_NAME)).expect("read engine log");
        assert!(contents.contains("[gloss] model provider status: 401"), "{contents}");
        assert!(contents.contains("[gloss] engine output omitted"), "{contents}");
        assert!(
            contents.contains("[gloss] model fallback task=writing provider=openrouter reason=http_503"),
            "{contents}"
        );
        assert!(!contents.contains(&key), "provider key reached the log: {contents}");
        assert!(!contents.contains("request_body"), "request body reached the log: {contents}");
        assert!(!contents.contains("written words"), "written text reached the log: {contents}");
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn engine_output_keeps_only_well_formed_model_failure_lines() {
        let good = "[gloss] model failed task=writing route=fallback provider=openrouter status=429 code=http_429 retry_after_s=60 suppressed=3";
        assert_eq!(safe_engine_line(good).as_deref(), Some(good));
        let dash = "[gloss] model failed task=writing route=primary provider=groq status=- code=timeout retry_after_s=- suppressed=0";
        assert_eq!(safe_engine_line(dash).as_deref(), Some(dash));
        for bad in [
            "[gloss] model failed task=writing route=primary provider=groq status=429 code=http_429 retry_after_s=60",
            "[gloss] model failed task=writing route=primary provider=groq status=429 code=http_429 retry_after_s=60 suppressed=0 extra words",
            "[gloss] model failed task=essay route=primary provider=groq status=429 code=http_429 retry_after_s=60 suppressed=0",
            "[gloss] model failed task=writing route=other provider=groq status=429 code=http_429 retry_after_s=60 suppressed=0",
            "[gloss] model failed task=writing route=primary provider=groq status=999 code=http_429 retry_after_s=60 suppressed=0",
            "[gloss] model failed task=writing route=primary provider=groq status=429 code=bad code retry_after_s=60 suppressed=0",
            "[gloss] model failed task=writing route=primary provider=groq status=429 code=http_429 retry_after_s=soon suppressed=0",
            "[gloss] model failed task=writing route=primary provider=groq status=429 code=http_429 retry_after_s=60 suppressed=-1",
        ] {
            assert_eq!(safe_engine_line(bad), None, "{bad}");
        }
    }

    #[test]
    fn engine_log_rotates_at_its_size_limit_and_keeps_only_the_configured_files() {
        let directory = test_log_directory("rotation");
        let output = EngineOutputLog::new_at(directory.clone(), 128, 3).expect("open private engine log");
        for status in 500..520 {
            output
                .write_output("stderr", format!("[gloss] model provider status: {status}").as_bytes(), false)
                .expect("append safe provider status");
        }
        drop(output);

        let files: Vec<_> = fs::read_dir(&directory)
            .expect("read engine log directory")
            .map(|entry| entry.expect("read log entry").path())
            .filter(|path| {
                path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with(ENGINE_LOG_NAME))
            })
            .collect();
        assert_eq!(files.len(), 3, "the active log and two archives are kept");
        for path in files {
            assert!(fs::metadata(path).expect("read log size").len() <= 128);
        }
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn engine_log_uses_one_megabyte_files_and_keeps_five_total() {
        assert_eq!(ENGINE_LOG_NAME, "engine.log");
        assert_eq!(LOG_FILE_BYTES, 1_000_000);
        assert_eq!(LOG_FILES_KEPT, 5);
    }

    fn test_log_directory(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock after epoch").as_nanos();
        std::env::temp_dir().join(format!("gloss-engine-log-{label}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn sentence_reuse_and_erase_logs_accept_only_bounded_labels_and_counts() {
        for line in [
            "[gloss] sentence reuse role=proofread client=desktop cached=2 sent=1",
            "[gloss] sentence reuse role=detect client=extension cached=0 sent=3",
            "[gloss] text erase pending minutes=61",
        ] {
            assert_eq!(safe_engine_line(line).as_deref(), Some(line));
            assert_eq!(safe_engine_line(&format!("{line} private text")), None);
        }
        for bad in [
            "[gloss] sentence reuse role=unknown client=desktop cached=2 sent=1",
            "[gloss] sentence reuse role=proofread client=evil cached=2 sent=1",
            "[gloss] sentence reuse role=proofread cached=2 sent=1",
            "[gloss] sentence reuse role=proofread client=desktop cached=+2 sent=1",
            "[gloss] sentence reuse role=proofread client=desktop cached=2 sent=-1",
            "[gloss] sentence reuse role=proofread  client=desktop cached=2 sent=1",
            "[gloss] sentence reuse role=proofread client=desktop cached=2 sent=1\nleak",
            "[gloss] sentence reuse role=proofread client=desktop cached=2 sent=1 extra=word",
        ] {
            assert_eq!(safe_engine_line(bad), None, "{bad}");
        }
    }

    #[test]
    fn sentence_memory_migrated_accepts_only_the_strict_form() {
        let good = "[gloss] sentence memory migrated=3 role=proofread client=web";
        assert_eq!(safe_engine_line(good).as_deref(), Some(good));
        for bad in [
            "[gloss] sentence memory migrated=3 role=proofread",
            "[gloss] sentence memory migrated=3 client=web role=proofread",
            "[gloss] sentence memory migrated=-1 role=proofread client=web",
            "[gloss] sentence memory migrated=3 role=unknown client=web",
            "[gloss] sentence memory migrated=3 role=proofread client=evil",
            "[gloss] sentence memory migrated=3 role=proofread client=web private",
            "[gloss] sentence memory migrated= role=proofread client=web",
            "[gloss] sentence memory migrated=3  role=proofread client=web",
        ] {
            assert_eq!(safe_engine_line(bad), None, "{bad}");
        }
    }

    fn long_valid_model_request(bytes: usize) -> String {
        let template = "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=m fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=-";
        let count = "1".repeat(1 + bytes - template.len());
        let line = template.replacen("input_tokens=0", &format!("input_tokens={count}"), 1);
        assert_eq!(line.len(), bytes);
        assert_eq!(safe_engine_line(&line).as_deref(), Some(line.as_str()));
        line
    }

    #[test]
    fn engine_log_disk_round_trip_keeps_validated_lines_and_redacts_unknown_long_lines() {
        let directory = test_log_directory("disk-round-trip");
        let output = EngineOutputLog::new_at(directory.clone(), 1_000_000, 3).expect("open private engine log");
        let valid260 = long_valid_model_request(260);
        let unknown300 = "x".repeat(300);
        assert_eq!(unknown300.len(), 300);
        let reuse = "[gloss] sentence reuse role=proofread client=desktop cached=2 sent=1";
        let migrated = "[gloss] sentence memory migrated=3 role=detect client=extension";
        let valid_max = long_valid_model_request(MAX_MODEL_REQUEST_MESSAGE_BYTES);
        let over_limit = long_valid_model_request(401);
        for raw in [valid260.as_str(), unknown300.as_str(), reuse, migrated, valid_max.as_str(), over_limit.as_str()] {
            output.write_output("stderr", raw.as_bytes(), false).expect("append line");
        }
        drop(output);
        let contents = fs::read_to_string(directory.join(ENGINE_LOG_NAME)).expect("read engine log");
        assert!(contents.contains(&valid260), "valid 260-byte request kept intact: {contents}");
        assert!(contents.contains(reuse), "{contents}");
        assert!(contents.contains(migrated), "{contents}");
        assert!(contents.contains(&valid_max), "{contents}");
        assert!(!contents.contains(&unknown300), "unknown long line leaked: {contents}");
        assert!(!contents.contains(&over_limit), "over-limit request must be rejected: {contents}");
        assert_eq!(contents.matches(ENGINE_LOG_REDACTED_LINE).count(), 2, "{contents}");
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn model_request_line_accepts_only_the_strict_full_form() {
        let good = "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=openai/gpt-oss-120b fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=provider_limit retry_after_s=20";
        assert_eq!(safe_engine_line(good), Some(good.to_owned()));
        // Negative markers: trailing junk, missing fields, bad enums, text.
        for bad in [
            format!("{good} extra"),
            "[gloss] model request role=proofread client=desktop sentences=1".to_owned(),
            good.replace("client=desktop", "client=evil-app"),
            good.replace("role=proofread", "role=Proofread!"),
            good.replace("provider=groq", "provider=groq inc"),
            good.replace("model=openai/gpt-oss-120b", "model="),
            good.replace("status=provider_limit", "status=paused"),
            good.replace("retry_after_s=20", "retry_after_s=soon"),
            good.replace("sentences=1", "sentences=-1"),
            good.replace("fallback=0", "fallback=2"),
            "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=m fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=- private words here".to_owned(),
        ] {
            assert_eq!(safe_engine_line(&bad), None, "must reject: {bad}");
        }
        // Model names with spaces or quotes never pass; keys and text stay out.
        assert_eq!(
            safe_engine_line(
                "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=\"evil model\" fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=-"
            ),
            None
        );
        // Separated junk between fields, plus signs, newlines and a
        // fabricated marker that mimics the prefix with learner text.
        for bad in [
            good.replace("role=proofread client=", "role=proofread  client="),
            good.replace("sentences=1", "sentences=+1"),
            good.replace("sentences=1", "sentences= 1"),
            good.replace("input_tokens=0", "input_tokens=0\ncached_tokens=0"),
            "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=m fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=- [gloss] model request role=proofread client=desktop".to_owned(),
            "[gloss] model request role=proofread client=desktop sentences=1 provider=groq model=m fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=- leaked sentence text".to_owned(),
            " [gloss] model request role=proofread client=desktop sentences=1 provider=groq model=m fallback=0 input_tokens=0 cached_tokens=0 output_tokens=0 status=ok retry_after_s=-".to_owned(),
        ] {
            assert_eq!(safe_engine_line(&bad), None, "must reject: {bad:?}");
        }
    }

    #[test]
    fn release_builds_unwind_so_a_panic_cannot_quit_the_app() {
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("panic = \"abort\""), "panic = abort quits the app on any panic");
    }
}
