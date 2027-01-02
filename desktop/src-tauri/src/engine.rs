//! Supervisor for the embedded gloss engine.
//!
//! The desktop app resolves its runtime paths (the bundled Node executable,
//! the Next standalone entry, the server working directory and the platform's
//! application-data directory) and injects them here. This module contains no
//! Tauri calls, so the same supervisor can run on every desktop target and,
//! later, move into a portable core.

use crate::logging::{self, EngineOutputLog};
#[cfg(target_os = "macos")]
use crate::memory_pressure;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ring::hmac;
use std::ffi::OsString;
use std::fmt;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

/// The loopback address the engine binds to.
pub const LOOPBACK_HOST: &str = "127.0.0.1";

/// The server's private, loopback-only mode: one learner per computer, with no
/// public sign-in flow and no bot check.
pub const EMBEDDED_LOCAL_MODE_ENV: &str = "GLOSSY_EMBEDDED_LOCAL_MODE";
pub const EMBEDDED_LOCAL_SECRET_ENV: &str = "GLOSSY_EMBEDDED_LOCAL_SECRET";
pub const BUILTIN_LLAMA_SERVER_ENV: &str = "GLOSSY_BUILTIN_LLAMA_SERVER";

/// The initial launch plus at most this many automatic restarts before a
/// failed database backup stops being retried. Other failed launches keep
/// being tried with the growing delays of `retry_delay`.
pub const MAX_AUTOMATIC_RESTARTS: u32 = 2;
/// The longest pause before the next automatic launch attempt.
const RETRY_MAX_DELAY_SECS: u64 = 60;
pub const ENGINE_UNAVAILABLE_NOTICE: &str =
    "The local gloss engine could not start. Restart gloss; if it still will not start, reinstall the app.";

const ENGINE_RETRY_NOTICE: &str = "gloss couldn't start its engine. It'll try again automatically.";

/// Shown where the settings pages wait for the server.
pub const STARTING_NOTICE: &str = "gloss is starting.";

/// The database was changed by a newer gloss. Reinstalling the same version
/// cannot help, so the sentence names the one thing that does.
pub const NEWER_DATABASE_NOTICE: &str =
    "A newer version of gloss created your saved data. Install the latest gloss to open it. Nothing was changed.";
pub const BACKUP_FAILED_NOTICE: &str =
    "gloss could not back up your data before an update. Free up some disk space, then restart gloss.";

// How the server says why it stopped before it was ready (src/server/start.ts).
const NEWER_DATABASE_EXIT_CODE: i32 = 78;
const BACKUP_FAILED_EXIT_CODE: i32 = 74;

/// The app quits within three seconds: this grace, then a kill.
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// A killed process is gone at once; this only bounds the wait for it.
const KILL_WAIT: Duration = Duration::from_millis(500);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(20);

const HEALTH_PATH: &str = "/api/health";
const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(75);
const HEALTH_REQUEST_TIMEOUT: Duration = Duration::from_millis(500);
const DATABASE_FILE: &str = "glossy.db";

/// Paths and extra process settings supplied by the app. The app resolves
/// them from the bundle and the platform's application-data directory; this
/// module never guesses them from the environment.
#[derive(Debug, Clone)]
pub struct EnginePaths {
    /// The Node-compatible runtime that runs the standalone server.
    pub runtime: PathBuf,
    /// Optional runtime flags, passed before `server_entry`.
    pub runtime_args: Vec<OsString>,
    /// The standalone server entry (normally `.../server.js`).
    pub server_entry: PathBuf,
    /// The standalone directory, also the server process working directory.
    pub server_dir: PathBuf,
    /// Platform application data. The SQLite database lives directly in it.
    pub app_data_dir: PathBuf,
    /// Extra environment variables. Required engine values are applied after
    /// these and cannot be overridden.
    pub environment: Vec<(OsString, OsString)>,
}

/// How a silent but living server is noticed, and when its past crashes stop
/// counting against it.
#[derive(Debug, Clone)]
pub struct HealthPolicy {
    /// Between two pings while the server answers. After a missed ping the
    /// supervisor asks again on its next round.
    pub interval: Duration,
    pub timeout: Duration,
    /// This many misses in a row mean the server hangs. One long database
    /// step or a wake from sleep misses one or two.
    pub misses: u32,
    /// A run this long clears the used restarts.
    pub stable_after: Duration,
}

impl Default for HealthPolicy {
    fn default() -> Self {
        Self {
            interval: Duration::from_secs(10),
            timeout: Duration::from_secs(3),
            misses: 4,
            stable_after: Duration::from_secs(10 * 60),
        }
    }
}

/// Supervisor timing and port choices. A preferred port of zero lets the
/// operating system choose a free port.
#[derive(Debug, Clone)]
pub struct EngineOptions {
    pub preferred_port: u16,
    pub startup_timeout: Duration,
    /// How long the server may take to finish after it was asked to, before
    /// it is killed. Quitting the app waits this long at most.
    pub shutdown_grace: Duration,
    pub health: HealthPolicy,
}

impl Default for EngineOptions {
    fn default() -> Self {
        Self {
            preferred_port: 0,
            startup_timeout: Duration::from_secs(30),
            shutdown_grace: SHUTDOWN_GRACE,
            health: HealthPolicy::default(),
        }
    }
}

/// A startup or lifecycle failure. These messages stay short and are meant for
/// the app's own diagnostics, not for learner-facing copy.
#[derive(Debug)]
pub enum EngineError {
    AppData(io::Error),
    Log(io::Error),
    Spawn(io::Error),
    Exited(ExitStatus),
    Timeout(Duration),
    Port(io::Error),
    /// The database belongs to a newer version; the server left it alone.
    NewerDatabase,
    /// The server could not copy the database, so it did not update it.
    BackupFailed,
    RestartLimit,
    /// The app is quitting, so nothing is started any more.
    Closing,
}

impl fmt::Display for EngineError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AppData(error) => write!(formatter, "could not prepare the app data folder: {error}"),
            Self::Log(_) => formatter.write_str("could not prepare the embedded server log"),
            Self::Spawn(error) => write!(formatter, "could not start the embedded server: {error}"),
            Self::Exited(status) => write!(formatter, "the embedded server exited before it was ready ({status})"),
            Self::Timeout(timeout) => {
                write!(formatter, "the embedded server did not become ready within {} seconds", timeout.as_secs())
            }
            Self::Port(error) => write!(formatter, "could not choose a loopback port: {error}"),
            Self::NewerDatabase => formatter.write_str("the database was created by a newer version"),
            Self::BackupFailed => formatter.write_str("the database could not be copied before an update"),
            Self::RestartLimit => formatter.write_str("the embedded server reached its automatic restart limit"),
            Self::Closing => formatter.write_str("the app is quitting"),
        }
    }
}

impl EngineError {
    fn from_exit(status: ExitStatus) -> Self {
        match status.code() {
            Some(NEWER_DATABASE_EXIT_CODE) => Self::NewerDatabase,
            Some(BACKUP_FAILED_EXIT_CODE) => Self::BackupFailed,
            _ => Self::Exited(status),
        }
    }

    /// The sentence for a failure the person can fix, if this is one.
    fn data_notice(&self) -> Option<&'static str> {
        match self {
            Self::NewerDatabase => Some(NEWER_DATABASE_NOTICE),
            Self::BackupFailed => Some(BACKUP_FAILED_NOTICE),
            _ => None,
        }
    }
}

impl std::error::Error for EngineError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::AppData(error) | Self::Log(error) | Self::Spawn(error) | Self::Port(error) => Some(error),
            Self::Exited(_)
            | Self::Timeout(_)
            | Self::NewerDatabase
            | Self::BackupFailed
            | Self::RestartLimit
            | Self::Closing => None,
        }
    }
}

/// The server process itself, shared by the supervisor thread and the quit
/// path. The lock is only ever held for a moment, never while something waits
/// for the server, so the app can quit in the middle of a start or a restart.
#[derive(Default)]
pub struct EngineProcess {
    slot: Mutex<ProcessSlot>,
}

#[derive(Default)]
struct ProcessSlot {
    child: Option<Child>,
    closing: bool,
}

enum ProcessState {
    Running,
    Exited(ExitStatus),
    Gone,
}

impl EngineProcess {
    fn slot(&self) -> MutexGuard<'_, ProcessSlot> {
        self.slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// True once the app is quitting.
    pub fn is_closing(&self) -> bool {
        self.slot().closing
    }

    /// The one exit path of the app: no server starts after this call, and the
    /// running one is asked to finish, then killed after `grace`.
    pub fn shut_down(&self, grace: Duration) {
        self.slot().closing = true;
        self.stop(grace);
    }

    /// Asks the server to finish, so it closes its database, and kills it only
    /// when it does not within `grace`. The child stays in the slot until it is
    /// gone: quitting while the supervisor stops a hanging server waits for
    /// that server too, instead of leaving it behind.
    fn stop(&self, grace: Duration) {
        let asked = match self.slot().child.as_ref() {
            Some(child) => request_exit(child),
            None => return,
        };
        if asked && self.wait_until_gone(grace) {
            return;
        }
        if let Some(child) = self.slot().child.as_mut() {
            let _ = child.kill();
        }
        self.wait_until_gone(KILL_WAIT);
    }

    fn wait_until_gone(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while matches!(self.state(), ProcessState::Running) {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(EXIT_POLL_INTERVAL);
        }
        true
    }

    /// Reads the process and reaps it when it has exited.
    fn state(&self) -> ProcessState {
        let mut slot = self.slot();
        let Some(child) = slot.child.as_mut() else { return ProcessState::Gone };
        #[cfg(target_os = "macos")]
        let child_id = child.id();
        match child.try_wait() {
            Ok(None) => ProcessState::Running,
            Ok(Some(status)) => {
                #[cfg(target_os = "macos")]
                memory_pressure::detach_stdin(child_id);
                slot.child = None;
                ProcessState::Exited(status)
            }
            Err(_) => {
                #[cfg(target_os = "macos")]
                memory_pressure::detach_stdin(child_id);
                slot.child = None;
                ProcessState::Gone
            }
        }
    }
}

/// Sends SIGTERM. False when the system has no such request (Windows).
#[cfg(unix)]
fn request_exit(child: &Child) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    const SIGTERM: i32 = 15;
    let Ok(pid) = i32::try_from(child.id()) else { return false };
    // SAFETY: a plain system call without pointers. The child is not reaped
    // yet, so its process id cannot belong to another process.
    unsafe { kill(pid, SIGTERM) == 0 }
}

#[cfg(not(unix))]
fn request_exit(_child: &Child) -> bool {
    false
}

/// Keeps one standalone server process alive. The app injects paths once, calls
/// `start` at launch and `monitor_once` every few seconds from the same
/// background thread; the quit path stops the shared [`EngineProcess`].
pub struct EmbeddedEngine {
    paths: EnginePaths,
    options: EngineOptions,
    process: Arc<EngineProcess>,
    ready_since: Option<Instant>,
    last_ping: Option<Instant>,
    missed_pings: u32,
    origin: Option<String>,
    restarts_used: u32,
    /// Launches that failed in a row; a successful launch resets this to
    /// zero, so a crash of a healthy server restarts at once.
    consecutive_failed_launches: u32,
    launch_attempts: u32,
    local_secret: String,
    output_log: Option<EngineOutputLog>,
    /// Why the last launch could not use the saved data.
    data_notice: Option<&'static str>,
}

impl EmbeddedEngine {
    pub fn new(paths: EnginePaths, options: EngineOptions, process: Arc<EngineProcess>, local_secret: String) -> Self {
        Self {
            paths,
            options,
            process,
            ready_since: None,
            last_ping: None,
            missed_pings: 0,
            origin: None,
            restarts_used: 0,
            consecutive_failed_launches: 0,
            launch_attempts: 0,
            local_secret,
            output_log: None,
            data_notice: None,
        }
    }

    /// Performs the initial launch and returns the loopback origin after the
    /// health endpoint proves a fresh challenge with this launch's secret.
    /// `ensure_running` owns retries after a failed attempt.
    pub fn start(&mut self) -> Result<String, EngineError> {
        self.stop();
        self.launch()
    }

    /// Starts the engine again after it exited or stopped answering. A crash
    /// of a healthy server restarts at once; after failed launches the next
    /// attempt waits `retry_delay`, and attempts keep coming until one
    /// succeeds or the app quits. A newer database is never retried, and a
    /// failed backup keeps its own bound of [`MAX_AUTOMATIC_RESTARTS`].
    pub fn ensure_running(&mut self) -> Result<(), EngineError> {
        if self.answers() {
            return Ok(());
        }
        // A server that hangs still holds the port and the database.
        self.stop();
        if self.process.is_closing() {
            return Err(EngineError::Closing);
        }
        // A newer database stays newer: another launch would only repeat it.
        if self.data_notice == Some(NEWER_DATABASE_NOTICE) {
            return Err(EngineError::NewerDatabase);
        }
        let backup_failed = self.data_notice == Some(BACKUP_FAILED_NOTICE);
        if backup_failed && self.restarts_used >= MAX_AUTOMATIC_RESTARTS {
            return Err(EngineError::RestartLimit);
        }
        let unsuccessful_attempts = self.consecutive_failed_launches.max(self.restarts_used);
        if !backup_failed && unsuccessful_attempts > 0 {
            wait_for_retry_slot(&self.process, retry_delay(unsuccessful_attempts))?;
        }
        self.restarts_used = self.restarts_used.saturating_add(1);
        self.launch().map(|_| ())
    }

    /// What to tell the person while the engine is down. It stays plain and
    /// never includes a path or a process error.
    pub fn notice(&self) -> &'static str {
        self.data_notice.unwrap_or(ENGINE_RETRY_NOTICE)
    }

    /// The part of [`Self::notice`] that is about the saved data.
    pub fn data_notice(&self) -> Option<&'static str> {
        self.data_notice
    }

    /// The folder of the server copy this engine runs.
    pub fn server_dir(&self) -> &Path {
        &self.paths.server_dir
    }

    /// The actual `http://127.0.0.1:<port>` the server was last ready on.
    pub fn origin(&self) -> Option<&str> {
        self.origin.as_deref()
    }

    /// Whether the child process is still running. This reaps an exited child.
    pub fn is_running(&mut self) -> bool {
        if matches!(self.process.state(), ProcessState::Running) {
            return true;
        }
        self.origin = None;
        false
    }

    /// Whether the process runs and still answers. Asks its health endpoint at
    /// most once per [`HealthPolicy::interval`]; only [`HealthPolicy::misses`]
    /// silent answers in a row count as a hang.
    pub fn answers(&mut self) -> bool {
        if !self.is_running() {
            return false;
        }
        let Some(origin) = self.origin.clone() else { return false };
        let due =
            self.missed_pings > 0 || self.last_ping.is_none_or(|last| last.elapsed() >= self.options.health.interval);
        if due && self.missed_pings < self.options.health.misses {
            self.last_ping = Some(Instant::now());
            if ping(&origin, &self.local_secret, self.options.health.timeout) {
                self.missed_pings = 0;
            } else {
                self.missed_pings += 1;
                log::warn!("embedded engine missed health check {}", self.missed_pings);
            }
        }
        if self.missed_pings >= self.options.health.misses {
            return false;
        }
        if self.missed_pings == 0
            && self.ready_since.is_some_and(|since| since.elapsed() >= self.options.health.stable_after)
        {
            self.restarts_used = 0;
        }
        true
    }

    /// Stops the child: asks it first, kills it after the grace.
    pub fn stop(&mut self) {
        self.origin = None;
        self.process.stop(self.options.shutdown_grace);
    }

    /// Automatic restarts already used, for the app's status view.
    #[cfg(test)]
    pub fn restarts_used(&self) -> u32 {
        self.restarts_used
    }

    /// All process launch attempts, including the initial one.
    #[cfg(test)]
    pub fn launch_attempts(&self) -> u32 {
        self.launch_attempts
    }

    fn launch(&mut self) -> Result<String, EngineError> {
        match self.launch_inner() {
            Ok(origin) => {
                self.consecutive_failed_launches = 0;
                Ok(origin)
            }
            Err(error) => {
                self.consecutive_failed_launches = self.consecutive_failed_launches.saturating_add(1);
                Err(error)
            }
        }
    }

    fn launch_inner(&mut self) -> Result<String, EngineError> {
        self.launch_attempts += 1;
        let port = select_port(self.options.preferred_port)?;
        let database = self.prepare_database()?;
        let process = Arc::clone(&self.process);
        {
            // Under the lock, so quitting either sees this child or stops it
            // from being born.
            let mut slot = process.slot();
            if slot.closing {
                return Err(EngineError::Closing);
            }
            slot.child = Some(self.spawn(port, &database)?);
        }
        let origin = loopback_origin(port);
        if let Err(error) = wait_until_healthy(&process, &origin, &self.local_secret, self.options.startup_timeout) {
            process.stop(self.options.shutdown_grace);
            self.data_notice = error.data_notice();
            return Err(error);
        }
        self.data_notice = None;
        self.missed_pings = 0;
        self.ready_since = Some(Instant::now());
        self.last_ping = self.ready_since;
        self.origin = Some(origin.clone());
        Ok(origin)
    }

    fn prepare_database(&self) -> Result<PathBuf, EngineError> {
        let data_dir = if self.paths.app_data_dir.is_absolute() {
            self.paths.app_data_dir.clone()
        } else {
            std::env::current_dir().map_err(EngineError::AppData)?.join(&self.paths.app_data_dir)
        };
        std::fs::create_dir_all(&data_dir).map_err(EngineError::AppData)?;
        // The standalone server changes its working directory; the absolute
        // path above keeps the database in the app's data folder.
        Ok(data_dir.join(DATABASE_FILE))
    }

    fn spawn(&mut self, port: u16, database: &Path) -> Result<Child, EngineError> {
        let origin = loopback_origin(port);
        let mut command = Command::new(&self.paths.runtime);
        let owns_model_runtime = self.paths.environment.iter().any(|(name, _)| name == BUILTIN_LLAMA_SERVER_ENV);
        command.env_clear();
        command.args(&self.paths.runtime_args);
        command.arg(&self.paths.server_entry);
        command.current_dir(&self.paths.server_dir);
        for (key, value) in &self.paths.environment {
            command.env(key, value);
        }
        command
            .env("NODE_ENV", "production")
            .env("NEXT_TELEMETRY_DISABLED", "1")
            .env("HOSTNAME", LOOPBACK_HOST)
            .env("PORT", port.to_string())
            .env("GLOSSY_PUBLIC_URL", &origin)
            .env("GLOSSY_DATABASE_PATH", database)
            .env(EMBEDDED_LOCAL_MODE_ENV, "true")
            .env(EMBEDDED_LOCAL_SECRET_ENV, &self.local_secret)
            .stdin(if owns_model_runtime { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if owns_model_runtime {
            command.env("GLOSSY_EMBEDDED_PARENT_PIPE", "1");
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        if self.output_log.is_none() {
            self.output_log = Some(EngineOutputLog::for_app_data(&self.paths.app_data_dir).map_err(EngineError::Log)?);
        }
        let output_log = self
            .output_log
            .as_ref()
            .cloned()
            .ok_or_else(|| EngineError::Log(io::Error::other("engine output log was not initialized")))?;
        let mut child = command.spawn().map_err(EngineError::Spawn)?;
        if owns_model_runtime {
            #[cfg(target_os = "macos")]
            {
                if memory_pressure::initialize() {
                    if let Some(stdin) = child.stdin.as_ref() {
                        if let Err(error) = memory_pressure::attach_stdin(child.id(), stdin) {
                            log::warn!("[gloss] memory pressure channel unavailable: {error}");
                        }
                    }
                } else {
                    log::warn!("[gloss] memory pressure source unavailable");
                }
            }
        }
        if let Some(stdout) = child.stdout.take() {
            let _ = logging::capture_engine_output(stdout, output_log.clone(), "stdout");
        }
        if let Some(stderr) = child.stderr.take() {
            let _ = logging::capture_engine_output(stderr, output_log, "stderr");
        }
        Ok(child)
    }
}

impl Drop for EmbeddedEngine {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn loopback_origin(port: u16) -> String {
    format!("http://{LOOPBACK_HOST}:{port}")
}

/// Per-app-launch credential shared only with the standalone engine.
pub fn new_local_secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Reuses the last successful loopback address when it is still available.
pub fn preferred_port_from_origin(saved_origin: Option<&str>, fallback: u16) -> u16 {
    let Some(origin) = saved_origin.and_then(|value| Url::parse(value.trim()).ok()) else { return fallback };
    if origin.scheme() != "http"
        || origin.host_str() != Some(LOOPBACK_HOST)
        || !origin.username().is_empty()
        || origin.password().is_some()
        || origin.path() != "/"
        || origin.query().is_some()
        || origin.fragment().is_some()
    {
        return fallback;
    }
    origin.port().unwrap_or(fallback)
}

pub fn preferred_port_from_address_file(address_file: &Path, fallback: u16) -> u16 {
    let saved_origin = std::fs::read_to_string(address_file).ok();
    preferred_port_from_origin(saved_origin.as_deref(), fallback)
}

/// Uses the preferred port when it is free, otherwise asks the operating
/// system for a free loopback port. The returned port is not reserved; the
/// server is expected to bind it immediately.
fn select_port(preferred: u16) -> Result<u16, EngineError> {
    match TcpListener::bind((Ipv4Addr::LOCALHOST, preferred)) {
        Ok(listener) => Ok(listener.local_addr().map_err(EngineError::Port)?.port()),
        Err(_) => {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(EngineError::Port)?;
            Ok(listener.local_addr().map_err(EngineError::Port)?.port())
        }
    }
}

/// One health request: the server answers a fresh challenge with this launch's
/// secret, so another program on the port never counts.
fn ping(origin: &str, secret: &str, timeout: Duration) -> bool {
    let challenge = new_local_secret();
    http_request(origin, "GET", &format!("{HEALTH_PATH}?challenge={challenge}"), None, timeout)
        .is_ok_and(|response| response.status == 200 && health_proof_matches(&response.body, &challenge, secret))
}

fn wait_until_healthy(
    process: &EngineProcess,
    origin: &str,
    secret: &str,
    timeout: Duration,
) -> Result<(), EngineError> {
    let deadline = Instant::now() + timeout;
    loop {
        match process.state() {
            ProcessState::Running => {}
            // Only the quit path stops the child during a start.
            _ if process.is_closing() => return Err(EngineError::Closing),
            ProcessState::Exited(status) => return Err(EngineError::from_exit(status)),
            ProcessState::Gone => return Err(EngineError::Closing),
        }
        if ping(origin, secret, HEALTH_REQUEST_TIMEOUT) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(EngineError::Timeout(timeout));
        }
        thread::sleep(HEALTH_POLL_INTERVAL);
    }
}

/// Pause before the next launch after this many failed launches in a row:
/// 1, 2, 4, 8, ... seconds, never more than [`RETRY_MAX_DELAY_SECS`].
fn retry_delay(consecutive_failed_launches: u32) -> Duration {
    let shift = consecutive_failed_launches.saturating_sub(1).min(6);
    Duration::from_secs((1u64 << shift).min(RETRY_MAX_DELAY_SECS))
}

/// Waits out one retry pause on a monotonic deadline, checking every
/// [`EXIT_POLL_INTERVAL`] whether the app is quitting, so leaving gloss is
/// never held up by a long pause and no launch starts after it.
fn wait_for_retry_slot(process: &EngineProcess, delay: Duration) -> Result<(), EngineError> {
    let deadline = Instant::now() + delay;
    loop {
        if process.is_closing() {
            return Err(EngineError::Closing);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(());
        }
        thread::sleep(remaining.min(EXIT_POLL_INTERVAL));
    }
}

fn health_proof_matches(body: &[u8], challenge: &str, secret: &str) -> bool {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else { return false };
    if value.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return false;
    }
    let Some(proof) = value.get("proof").and_then(serde_json::Value::as_str) else { return false };
    let Ok(tag) = STANDARD.decode(proof) else { return false };
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::verify(&key, challenge.as_bytes(), &tag).is_ok()
}

struct HttpResponse {
    status: u16,
    /// Consumed by the round-trip tests and available for diagnostics.
    #[cfg_attr(not(test), allow(dead_code))]
    body: Vec<u8>,
}

/// Small HTTP/1.1 client for the loopback engine. `reqwest`'s blocking client
/// is not enabled in this crate, and a plain socket keeps the supervisor free
/// of new dependencies.
fn http_request(
    origin: &str,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    timeout: Duration,
) -> io::Result<HttpResponse> {
    let rest = origin.strip_prefix("http://").ok_or_else(|| invalid_input("engine origin is not http"))?;
    let (_, port) = rest.rsplit_once(':').ok_or_else(|| invalid_input("engine origin has no port"))?;
    let port: u16 = port.parse().map_err(|_| invalid_input("engine origin has an invalid port"))?;
    let mut stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), timeout)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;

    let payload = body.unwrap_or_default();
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {LOOPBACK_HOST}:{port}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if body.is_some() {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes())?;
    if !payload.is_empty() {
        stream.write_all(payload)?;
    }

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> io::Result<HttpResponse> {
    let head_end = raw
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .ok_or_else(|| invalid_input("HTTP response has no headers"))?;
    let head =
        std::str::from_utf8(&raw[..head_end]).map_err(|_| invalid_input("HTTP response headers are not text"))?;
    let status_line = head.split("\r\n").next().ok_or_else(|| invalid_input("HTTP response has no status line"))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| invalid_input("HTTP response has an invalid status code"))?;
    let headers = head.split("\r\n").skip(1);
    let is_chunked = headers.filter_map(|line| line.split_once(':')).any(|(name, value)| {
        name.eq_ignore_ascii_case("transfer-encoding")
            && value.split(',').any(|coding| coding.trim().eq_ignore_ascii_case("chunked"))
    });
    let encoded_body = &raw[head_end + 4..];
    let body = if is_chunked { decode_chunked_body(encoded_body)? } else { encoded_body.to_vec() };
    Ok(HttpResponse { status, body })
}

fn decode_chunked_body(mut encoded: &[u8]) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let line_end = encoded
            .windows(2)
            .position(|part| part == b"\r\n")
            .ok_or_else(|| invalid_input("chunked response has an incomplete size line"))?;
        let size_line = std::str::from_utf8(&encoded[..line_end])
            .map_err(|_| invalid_input("chunked response size is not text"))?;
        let size = size_line
            .split(';')
            .next()
            .and_then(|value| usize::from_str_radix(value.trim(), 16).ok())
            .ok_or_else(|| invalid_input("chunked response has an invalid size"))?;
        encoded = &encoded[line_end + 2..];
        if size == 0 {
            if encoded.starts_with(b"\r\n") || encoded.windows(4).any(|part| part == b"\r\n\r\n") {
                return Ok(body);
            }
            return Err(invalid_input("chunked response has incomplete trailers"));
        }
        let framed_size = size.checked_add(2).ok_or_else(|| invalid_input("chunked response is too large"))?;
        if encoded.len() < framed_size || &encoded[size..framed_size] != b"\r\n" {
            return Err(invalid_input("chunked response has an incomplete chunk"));
        }
        body.extend_from_slice(&encoded[..size]);
        encoded = &encoded[framed_size..];
    }
}

fn invalid_input(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// What one monitor iteration observed. The app's monitor loop and the
/// regression tests share this function, so the tested path is the shipped one.
pub enum MonitorOutcome {
    /// The server still answers; nothing had to be done.
    Running,
    /// The engine was restarted; the value is the new loopback origin.
    Recovered(String),
    /// The engine stayed down and the plain learner notice was delivered
    /// through the app's notice sink.
    NoticeDelivered,
    /// The app is quitting; the monitor ends.
    Closing,
}

/// One iteration of the production monitor: restart a dead or hanging engine
/// and deliver a plain notice through `notify` if it still cannot start. The app's background loop calls this every few seconds; `offline`
/// runs before a restart, while the server does not answer.
pub fn monitor_once(
    engine: &mut EmbeddedEngine,
    offline: &mut dyn FnMut(),
    notify: &mut dyn FnMut(&str),
) -> MonitorOutcome {
    if engine.process.is_closing() {
        return MonitorOutcome::Closing;
    }
    if engine.answers() {
        return MonitorOutcome::Running;
    }
    offline();
    match engine.ensure_running() {
        Ok(()) => MonitorOutcome::Recovered(engine.origin().unwrap_or_default().to_owned()),
        Err(_) if engine.process.is_closing() => MonitorOutcome::Closing,
        Err(_) => {
            notify(engine.notice());
            MonitorOutcome::NoticeDelivered
        }
    }
}

/// The shared production exit path: stop the child and reap it. Called from
/// the app's exit handler and exercised by the regression tests.
pub fn shutdown_for_exit(process: &EngineProcess) {
    process.shut_down(SHUTDOWN_GRACE);
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::process;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    const STUB_ENV: &str = "GLOSS_ENGINE_TEST_STUB";
    const FAIL_ENV: &str = "GLOSS_ENGINE_TEST_FAIL";
    const NO_PROOF_ENV: &str = "GLOSS_ENGINE_TEST_NO_PROOF";
    /// The stub stops answering for good once a file named "hang" appears in
    /// its working folder.
    const HANG_ENV: &str = "GLOSS_ENGINE_TEST_HANG";
    /// The stub ignores SIGTERM.
    const DEAF_ENV: &str = "GLOSS_ENGINE_TEST_DEAF";

    #[test]
    fn health_readiness_exposes_the_loopback_origin() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("the stub server should become ready");
        assert_eq!(engine.origin(), Some(origin.as_str()));
        assert!(origin.starts_with(&format!("http://{LOOPBACK_HOST}:")));
        let health = http_request(&origin, "GET", HEALTH_PATH, None, Duration::from_secs(2)).expect("health request");
        assert_eq!(health.status, 200);
        assert!(String::from_utf8_lossy(&health.body).contains("\"ok\":true"));
        engine.stop();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn decodes_chunked_health_responses_before_verifying_the_proof() {
        let response = parse_http_response(
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n4\r\nWiki\r\n5;part=2\r\npedia\r\n0\r\nX-Trace: test\r\n\r\n",
        )
        .expect("valid chunked response");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"Wikipedia");
        assert!(parse_http_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc").is_err());
    }

    #[test]
    fn refuses_a_server_that_answers_health_without_the_launch_secret_proof() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1"), (NO_PROOF_ENV, "1")], 0);
        engine.options.startup_timeout = Duration::from_millis(350);
        assert!(matches!(engine.start(), Err(EngineError::Timeout(_))));
        assert!(engine.origin().is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reuses_the_previous_engine_port_when_it_is_free() {
        let (mut first, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let previous_origin = first.start().expect("initial engine start");
        let previous_port: u16 = previous_origin.rsplit_once(':').unwrap().1.parse().unwrap();
        first.stop();

        let preferred = preferred_port_from_origin(Some(&previous_origin), 43180);
        assert_eq!(preferred, previous_port);
        let mut second = new_engine(
            first.paths.clone(),
            EngineOptions {
                preferred_port: preferred,
                startup_timeout: Duration::from_secs(5),
                ..EngineOptions::default()
            },
        );
        let next_origin = second.start().expect("restart on the remembered free port");
        assert_eq!(next_origin, previous_origin);
        second.stop();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn ignores_saved_origins_that_do_not_name_the_engine_loopback_address() {
        assert_eq!(preferred_port_from_origin(Some("http://127.0.0.1:43180"), 43200), 43180);
        assert_eq!(preferred_port_from_origin(Some("http://localhost:43180"), 43200), 43200);
        assert_eq!(preferred_port_from_origin(Some("http://127.0.0.1:43180/path"), 43200), 43200);
        assert_eq!(preferred_port_from_origin(Some("http://evil.example:43180"), 43200), 43200);
    }

    #[test]
    fn reads_the_previous_port_from_the_persisted_engine_address() {
        let file = unique_temp_dir("saved-address").join("engine-origin.txt");
        fs::create_dir_all(file.parent().unwrap()).expect("create test data directory");
        fs::write(&file, "http://127.0.0.1:43180\n").expect("save previous engine address");
        assert_eq!(preferred_port_from_address_file(&file, 43200), 43180);
        let _ = fs::remove_dir_all(file.parent().unwrap());
    }

    #[test]
    fn lesson_get_and_answer_post_reach_the_engine() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("start");
        let lesson = http_request(&origin, "GET", "/api/words/today", None, Duration::from_secs(2)).expect("lesson");
        assert_eq!(lesson.status, 200);
        assert!(String::from_utf8_lossy(&lesson.body).contains("hello"));
        let answer =
            http_request(&origin, "POST", "/api/learning", Some(br#"{"answer":"yes"}"#), Duration::from_secs(2))
                .expect("answer");
        assert_eq!(answer.status, 200);
        let body = String::from_utf8_lossy(&answer.body);
        assert!(body.contains("\"answered\":true"));
        assert!(body.contains("\"answer\":\"yes\""));
        engine.stop();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn start_uses_loopback_app_data_and_an_isolated_local_environment() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("start");
        let config =
            http_request(&origin, "GET", "/__engine_config", None, Duration::from_secs(2)).expect("engine config");
        assert_eq!(config.status, 200);
        let body: serde_json::Value = serde_json::from_slice(&config.body).expect("JSON config");
        assert_eq!(body["host"], LOOPBACK_HOST);
        assert_eq!(body["port"], origin.rsplit_once(':').unwrap().1);
        assert_eq!(body["publicUrl"], origin);
        assert_eq!(body["localMode"], "true");
        assert_eq!(body["databasePath"], root.join("data").join(DATABASE_FILE).to_string_lossy().as_ref());
        assert_eq!(body["databaseAbsolute"], true);
        assert_eq!(body["providerKeyInherited"], false);
        engine.stop();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn shutdown_kills_the_server_process() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("start");
        let port: u16 = origin.rsplit_once(':').expect("origin port").1.parse().expect("numeric port");
        assert!(engine.is_running());
        engine.stop();
        assert!(!engine.is_running());
        assert!(engine.origin().is_none());
        thread::sleep(Duration::from_millis(100));
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        assert!(TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_err(), "the listener must be gone");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn startup_failures_keep_trying_with_growing_delays() {
        assert_eq!(retry_delay(1), Duration::from_secs(1));
        assert_eq!(retry_delay(2), Duration::from_secs(2));
        assert_eq!(retry_delay(3), Duration::from_secs(4));
        assert_eq!(retry_delay(4), Duration::from_secs(8));
        assert_eq!(retry_delay(6), Duration::from_secs(32));
        assert_eq!(retry_delay(7), Duration::from_secs(RETRY_MAX_DELAY_SECS));
        assert_eq!(retry_delay(100), Duration::from_secs(RETRY_MAX_DELAY_SECS));
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "1")], 0);
        assert!(engine.start().is_err());
        for _ in 0..MAX_AUTOMATIC_RESTARTS {
            assert!(engine.ensure_running().is_err());
        }
        assert_eq!(engine.launch_attempts(), 1 + MAX_AUTOMATIC_RESTARTS);
        // Past the old bound launching continues instead of stopping for good.
        assert!(engine.ensure_running().is_err());
        assert_eq!(engine.launch_attempts(), 2 + MAX_AUTOMATIC_RESTARTS);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn an_occupied_preferred_port_falls_back_to_a_free_port() {
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("occupy a port");
        let taken = occupied.local_addr().expect("occupied address").port();
        let selected = select_port(taken).expect("fallback port");
        assert_ne!(selected, taken);
    }

    #[test]
    fn monitor_restart_recovers_a_crashed_stub_without_a_notice() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("the stub server should become ready");
        let port: u16 = origin.rsplit_once(':').expect("origin port").1.parse().expect("numeric port");
        if let Some(child) = engine.process.slot().child.as_mut() {
            let _ = child.kill();
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let down = !engine.is_running()
                && TcpStream::connect_timeout(
                    &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                    Duration::from_millis(200),
                )
                .is_err();
            if down {
                break;
            }
            assert!(Instant::now() < deadline, "the killed stub and its listener go away");
            thread::sleep(Duration::from_millis(100));
        }
        let mut notices: Vec<String> = Vec::new();
        match monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned())) {
            MonitorOutcome::Recovered(_) => {}
            _ => panic!("the shared monitor entry point restarts the crashed stub"),
        }
        assert!(notices.is_empty(), "no notice while a restart succeeds");
        assert!(engine.is_running(), "the restarted stub is alive");
        shutdown_for_exit(&engine.process);
        assert!(!engine.is_running(), "the shared exit path reaps the child");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn monitor_delivers_the_plain_notice_when_a_launch_fails_past_the_bound() {
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "1")], 0);
        assert!(engine.start().is_err());
        for _ in 0..MAX_AUTOMATIC_RESTARTS {
            assert!(engine.ensure_running().is_err());
        }
        let mut notices: Vec<String> = Vec::new();
        match monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned())) {
            MonitorOutcome::NoticeDelivered => {}
            _ => panic!("the shared monitor entry point delivers the notice after the restart bound"),
        }
        assert_eq!(notices, vec![ENGINE_RETRY_NOTICE.to_owned()]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn engine_keeps_trying_after_the_restart_bound_with_growing_delays() {
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "1")], 0);
        assert!(engine.start().is_err(), "the failing stub does not become ready");
        // The first automatic retry waits about a second, the next about two:
        // both launch, and the gaps between launches grow instead of spinning.
        let first_retry = Instant::now();
        assert!(engine.ensure_running().is_err());
        let first_gap = first_retry.elapsed();
        let second_retry = Instant::now();
        assert!(engine.ensure_running().is_err());
        let second_gap = second_retry.elapsed();
        assert_eq!(engine.launch_attempts(), 1 + MAX_AUTOMATIC_RESTARTS);
        // Past the old bound the engine must try again (about four seconds
        // later), not stop for good, and the failed launch is reported.
        let third_retry = Instant::now();
        let mut notices: Vec<String> = Vec::new();
        match monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned())) {
            MonitorOutcome::NoticeDelivered => {}
            _ => panic!("the monitor keeps trying and reports the failed launch"),
        }
        let third_gap = third_retry.elapsed();
        assert_eq!(engine.launch_attempts(), 2 + MAX_AUTOMATIC_RESTARTS, "one more launch past the old restart bound");
        assert_eq!(notices, vec![ENGINE_RETRY_NOTICE.to_owned()]);
        assert!(first_gap >= Duration::from_millis(800), "first retry waits: {first_gap:?}");
        assert!(second_gap > first_gap + Duration::from_millis(500), "delays grow: {first_gap:?} then {second_gap:?}");
        assert!(
            third_gap > second_gap + Duration::from_secs(1),
            "delays keep growing: {second_gap:?} then {third_gap:?}"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn quitting_during_the_retry_wait_starts_no_new_launch() {
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "1")], 0);
        assert!(engine.start().is_err());
        for _ in 0..MAX_AUTOMATIC_RESTARTS {
            assert!(engine.ensure_running().is_err());
        }
        assert_eq!(engine.launch_attempts(), 1 + MAX_AUTOMATIC_RESTARTS);
        let process = Arc::clone(&engine.process);
        let waiting = thread::spawn(move || {
            let outcome = monitor_once(&mut engine, &mut || {}, &mut |_| {});
            (matches!(outcome, MonitorOutcome::Closing), engine.launch_attempts())
        });
        thread::sleep(Duration::from_millis(300));
        let quitting = Instant::now();
        shutdown_for_exit(&process);
        let (closing, attempts) = waiting.join().expect("the waiting monitor ends");
        assert!(closing, "quitting ends the retry wait as Closing");
        assert!(quitting.elapsed() < Duration::from_secs(2), "quit is not held by the wait: {:?}", quitting.elapsed());
        assert_eq!(attempts, 1 + MAX_AUTOMATIC_RESTARTS, "no launch starts after quit");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn exit_shutdown_reaps_the_stub_child_and_its_listener() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        let origin = engine.start().expect("the stub server should become ready");
        let port: u16 = origin.rsplit_once(':').expect("origin port").1.parse().expect("numeric port");
        shutdown_for_exit(&engine.process);
        assert!(!engine.is_running(), "the shared exit path reaps the child");
        assert!(engine.origin().is_none());
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let refused =
                TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), Duration::from_millis(200))
                    .is_err();
            if refused {
                break;
            }
            assert!(Instant::now() < deadline, "the stub listener is gone after exit shutdown");
            thread::sleep(Duration::from_millis(100));
        }
        let _ = fs::remove_dir_all(root);
    }

    /// Guards the production wiring in `lib.rs` that headless tests cannot
    /// execute: setup builds the menu bar icon and only then hands the server
    /// to its own thread, that thread starts and watches it, a spent retry
    /// bound stores and publishes the notice, and the exact
    /// `ExitRequested { code: Some(_) } | Exit` arm stops the server. Removing
    /// any of those call sites fails this test. The checks match semantic call
    /// sites in whitespace-stripped source, not formatting.
    fn assert_production_wiring_connected(source: &str) {
        fn body<'a>(lib: &'a str, start: &str, end: &str) -> &'a str {
            let tail = lib.split(start).nth(1).unwrap_or_else(|| panic!("lib.rs has {start}"));
            tail.split(end).next().unwrap_or_else(|| panic!("{start} ends at {end}"))
        }
        let lib: String = source.chars().filter(|c| !c.is_whitespace()).collect();
        let setup = body(&lib, ".setup(move|app|", ".on_window_event");
        let icon = setup.find("tray::build(").expect("setup builds the menu bar icon");
        let start = setup.find("start_engine(handle.clone()").expect("setup starts the engine thread");
        assert!(icon < start, "the icon comes before the server");
        for blocking in ["engine_paths(", "engine.start()", "thread::sleep"] {
            assert!(!setup.contains(blocking), "setup never waits for {blocking}");
        }
        let thread = body(&lib, "fnstart_engine(", "fnengine_started(");
        for site in ["thread::spawn", "engine.start()", "engine_started(&app", "monitor_engine(&app"] {
            assert!(thread.contains(site), "the engine thread wires {site}");
        }
        let prune = "engine_cleanup::prune_in_background(";
        let started = body(thread, "matchengine.start(){", "Err(EngineError::Closing)");
        assert!(started.contains(prune), "old copies go after the new server answered");
        assert_eq!(thread.matches(prune).count(), 1, "and never after a failed start");
        let paths = body(&lib, "fnengine_paths(", "fnplatform_engine_environment(");
        assert!(paths.contains("engine_orphans::stop_orphans_and_log("), "a left server is stopped first");
        assert!(!paths.contains("engine_cleanup::"), "nothing is removed before the new server runs");
        let monitor = body(&lib, "fnmonitor_engine(", "fnstop_engine(");
        let once = body(monitor, "monitor_once(engine", "matchoutcome");
        assert!(once.contains("mark_engine_offline(app)"), "checks stop asking a server that is down");
        assert!(once.contains("account.notice=Some(notice.into())"), "the callback stores its notice");
        let delivered = monitor.split("MonitorOutcome::NoticeDelivered=>").nth(1).expect("the spent retry bound");
        assert!(delivered.contains("state::publish(app)"), "the stored notice is published to the app state");
        let exit = body(&lib, "ExitRequested{code:Some(_),..}|RunEvent::Exit=>", "RunEvent::Opened");
        assert!(exit.contains("stop_engine("), "the exit arm stops the engine");
    }

    #[test]
    fn production_wiring_call_sites_stay_connected() {
        assert_production_wiring_connected(include_str!("lib.rs"));
    }

    #[test]
    fn production_wiring_guard_rejects_disconnected_call_sites() {
        let source = include_str!("lib.rs");
        let delivered = source.find("MonitorOutcome::NoticeDelivered =>").expect("the spent retry bound");
        let mut without_publish = source.to_owned();
        let publish = delivered + source[delivered..].find("state::publish(app)").expect("the published notice");
        without_publish.replace_range(publish..publish + "state::publish(app)".len(), "state::publish_removed(app)");
        let swap = |from: &str, to: &str| {
            assert!(source.contains(from), "lib.rs has {from}");
            source.replacen(from, to, 1)
        };
        let in_monitor = {
            let monitor = source.find("fn monitor_engine(").expect("the monitor");
            let (head, tail) = source.split_at(monitor);
            format!("{head}{}", tail.replacen("account.notice = Some(notice.into())", "account.notice = None", 1))
        };
        for (connection, mutated) in [
            ("engine thread", swap("start_engine(handle.clone()", "start_engine_removed(handle.clone()")),
            ("engine start", swap("engine.start()", "engine.start_removed()")),
            ("monitor", swap("monitor_engine(&app", "monitor_engine_removed(&app")),
            ("app exit", swap("stop_engine(app)", "stop_engine_removed(app)")),
            ("a waiting setup", swap("tray::build(&handle)?;", "thread::sleep(WAIT); tray::build(&handle)?;")),
            ("monitor callback notice", in_monitor),
            ("notice publication", without_publish),
        ] {
            assert!(
                std::panic::catch_unwind(|| assert_production_wiring_connected(&mutated)).is_err(),
                "the wiring guard rejects a missing {connection} connection"
            );
        }
    }

    #[test]
    fn startup_failures_have_plain_recovery_guidance() {
        let notice = ENGINE_UNAVAILABLE_NOTICE;
        assert!(notice.starts_with("The local gloss engine could not start."));
        assert!(notice.contains("Restart gloss"));
        assert!(notice.contains("reinstall the app"));
        assert!(!notice.contains("localhost:"));
        assert_eq!(MAX_AUTOMATIC_RESTARTS, 2);
    }

    #[test]
    fn a_newer_database_is_explained_at_once_and_never_retried() {
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "78")], 0);
        let started = Instant::now();
        assert!(matches!(engine.start(), Err(EngineError::NewerDatabase)));
        assert!(started.elapsed() < engine.options.startup_timeout, "no waiting for the startup timeout");
        assert_eq!(engine.notice(), NEWER_DATABASE_NOTICE);
        let mut notices: Vec<String> = Vec::new();
        for _ in 0..3 {
            assert!(matches!(
                monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned())),
                MonitorOutcome::NoticeDelivered
            ));
        }
        assert_eq!(notices, vec![NEWER_DATABASE_NOTICE.to_owned(); 3]);
        assert_eq!(engine.launch_attempts(), 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_failed_backup_keeps_its_own_notice_after_the_retries() {
        let (mut engine, root) = test_engine("failing_server_stub", &[(FAIL_ENV, "74")], 0);
        assert!(matches!(engine.start(), Err(EngineError::BackupFailed)));
        let mut notices: Vec<String> = Vec::new();
        for _ in 0..=MAX_AUTOMATIC_RESTARTS {
            monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned()));
        }
        assert_eq!(notices.last().map(String::as_str), Some(BACKUP_FAILED_NOTICE));
        assert_eq!(engine.launch_attempts(), 1 + MAX_AUTOMATIC_RESTARTS);
        let _ = fs::remove_dir_all(root);
    }

    /// The quit path runs on another thread than the start, as in the app.
    fn quit_during_start(environment: &[(&str, &str)]) -> (Duration, Result<String, EngineError>) {
        let (mut engine, root) = test_engine("embedded_server_stub", environment, 0);
        engine.options.startup_timeout = Duration::from_secs(30);
        let process = Arc::clone(&engine.process);
        let start = thread::spawn(move || {
            let result = engine.start();
            (result, engine.launch_attempts(), engine.ensure_running())
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while process.slot().child.is_none() {
            assert!(Instant::now() < deadline, "the server process starts");
            thread::sleep(Duration::from_millis(5));
        }
        thread::sleep(Duration::from_millis(300));
        let quitting = Instant::now();
        shutdown_for_exit(&process);
        let took = quitting.elapsed();
        let (result, attempts, again) = start.join().expect("the start thread ends");
        assert_eq!(attempts, 1);
        assert!(matches!(again, Err(EngineError::Closing)), "nothing starts once the app is quitting");
        assert!(process.slot().child.is_none());
        let _ = fs::remove_dir_all(root);
        (took, result)
    }

    #[test]
    fn quitting_during_a_start_does_not_wait_for_the_server() {
        let (took, result) = quit_during_start(&[(STUB_ENV, "1"), (NO_PROOF_ENV, "1")]);
        assert!(matches!(result, Err(EngineError::Closing)));
        assert!(took < Duration::from_secs(3), "quit took {took:?}");
    }

    #[cfg(unix)]
    #[test]
    fn quitting_kills_a_server_that_ignores_the_request_within_three_seconds() {
        let (took, result) = quit_during_start(&[(STUB_ENV, "1"), (NO_PROOF_ENV, "1"), (DEAF_ENV, "1")]);
        assert!(matches!(result, Err(EngineError::Closing)));
        assert!(took >= SHUTDOWN_GRACE, "it was asked first: {took:?}");
        assert!(took < Duration::from_secs(3), "quit took {took:?}");
    }

    #[cfg(unix)]
    #[test]
    fn stopping_asks_the_server_before_killing_it() {
        use std::os::unix::process::ExitStatusExt;
        let mut child = Command::new("/bin/sleep").arg("30").spawn().expect("start a process");
        assert!(request_exit(&child));
        let status = child.wait().expect("the exit status");
        assert_eq!(status.signal(), Some(15), "SIGTERM ended it, not SIGKILL");
    }

    #[cfg(unix)]
    #[test]
    fn quitting_while_a_hanging_server_is_stopped_leaves_no_process_behind() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1"), (DEAF_ENV, "1")], 0);
        engine.start().expect("the stub server becomes ready");
        let process = Arc::clone(&engine.process);
        let supervisor = thread::spawn(move || engine.stop());
        thread::sleep(Duration::from_millis(200));
        assert!(process.slot().child.is_some(), "the supervisor still waits for the server");
        let quitting = Instant::now();
        shutdown_for_exit(&process);
        assert!(process.slot().child.is_none(), "the app ends only after the server is gone");
        assert!(quitting.elapsed() < Duration::from_secs(3));
        supervisor.join().expect("the supervisor ends");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_hanging_server_is_noticed_and_restarted() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1"), (HANG_ENV, "1")], 0);
        engine.options.health = HealthPolicy {
            interval: Duration::ZERO,
            timeout: Duration::from_millis(200),
            misses: 3,
            stable_after: Duration::from_secs(600),
        };
        engine.start().expect("the stub server becomes ready");
        let hung = root.join("server").join("hang");
        assert!(matches!(monitor_once(&mut engine, &mut || {}, &mut |_| {}), MonitorOutcome::Running));
        fs::write(&hung, "").expect("make the server hang");

        let mut offline = 0;
        for _ in 0..2 {
            assert!(
                matches!(monitor_once(&mut engine, &mut || offline += 1, &mut |_| {}), MonitorOutcome::Running),
                "one slow answer is not a hang"
            );
        }
        assert_eq!(offline, 0);
        assert!(engine.is_running(), "the process itself is alive");
        fs::remove_file(&hung).expect("the next server answers");
        // The hung stub keeps its silence; only a new process reads the file.
        let outcome = monitor_once(&mut engine, &mut || offline += 1, &mut |_| {});
        assert!(matches!(outcome, MonitorOutcome::Recovered(_)));
        assert_eq!(offline, 1);
        assert_eq!(engine.restarts_used(), 1);
        assert!(matches!(monitor_once(&mut engine, &mut || {}, &mut |_| {}), MonitorOutcome::Running));
        engine.stop();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_stable_run_clears_the_used_restarts() {
        let (mut engine, root) = test_engine("embedded_server_stub", &[(STUB_ENV, "1")], 0);
        engine.options.health.stable_after = Duration::from_secs(600);
        engine.start().expect("the stub server becomes ready");
        engine.restarts_used = MAX_AUTOMATIC_RESTARTS;
        assert!(engine.answers());
        assert_eq!(engine.restarts_used(), MAX_AUTOMATIC_RESTARTS, "a young server keeps the count");
        engine.options.health.stable_after = Duration::ZERO;
        assert!(engine.answers());
        assert_eq!(engine.restarts_used(), 0);
        assert_eq!(HealthPolicy::default().stable_after, Duration::from_secs(600));
        engine.stop();
        let _ = fs::remove_dir_all(root);
    }

    /// Serves the endpoints the supervisor and the app exercise. It runs only
    /// when a test spawns this same test binary with `STUB_ENV` set.
    #[test]
    fn embedded_server_stub() {
        if env::var_os(STUB_ENV).is_none() {
            return;
        }
        serve_stub();
    }

    /// Exits immediately with the code in `FAIL_ENV`, so the supervisor sees a
    /// failed launch. It runs only when a test spawns this binary with it set.
    #[test]
    fn failing_server_stub() {
        if let Ok(code) = env::var(FAIL_ENV) {
            process::exit(code.parse().expect("a numeric exit code"));
        }
    }

    fn serve_stub() -> ! {
        #[cfg(unix)]
        if env::var_os(DEAF_ENV).is_some() {
            unsafe extern "C" {
                fn signal(signal: i32, handler: usize) -> usize;
            }
            // SAFETY: 1 is SIG_IGN; no handler code runs.
            unsafe { signal(15, 1) };
        }
        let port: u16 = env::var("PORT").expect("the supervisor sets PORT").parse().expect("numeric PORT");
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("bind the stub server");
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            if env::var_os(HANG_ENV).is_some() && Path::new("hang").exists() {
                thread::sleep(Duration::from_secs(60));
            }
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut raw = Vec::new();
            let mut buffer = [0u8; 1024];
            while !raw.windows(4).any(|part| part == b"\r\n\r\n") && raw.len() < 65_536 {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => raw.extend_from_slice(&buffer[..read]),
                }
            }
            if raw.is_empty() {
                continue;
            }
            let head_end = raw.windows(4).position(|part| part == b"\r\n\r\n").unwrap_or(raw.len());
            let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
            let mut lines = head.split("\r\n");
            let request_line = lines.next().unwrap_or("");
            let mut parts = request_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let request_target = parts.next().unwrap_or("");
            let (path, query) = request_target.split_once('?').unwrap_or((request_target, ""));
            let content_length = lines
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .map(|value| value.trim().parse::<usize>().unwrap_or(0))
                })
                .unwrap_or(0);
            let mut body = raw.get(head_end + 4..).unwrap_or_default().to_vec();
            while body.len() < content_length {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => body.extend_from_slice(&buffer[..read]),
                }
            }

            let (status, response_body) = match (method, path) {
                ("GET", HEALTH_PATH) => {
                    if env::var_os(NO_PROOF_ENV).is_some() {
                        (200, br#"{"ok":true}"#.to_vec())
                    } else {
                        let challenge = query.strip_prefix("challenge=").unwrap_or_default();
                        let secret = env::var(EMBEDDED_LOCAL_SECRET_ENV).expect("the engine injects its secret");
                        let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
                        let proof = STANDARD.encode(hmac::sign(&key, challenge.as_bytes()).as_ref());
                        (200, serde_json::json!({ "ok": true, "proof": proof }).to_string().into_bytes())
                    }
                }
                ("GET", "/api/words/today") => (200, br#"{"words":[{"id":"w1","text":"hello"}]}"#.to_vec()),
                ("POST", "/api/learning") => {
                    let received = String::from_utf8_lossy(&body);
                    (200, format!("{{\"answered\":true,\"received\":{received}}}").into_bytes())
                }
                ("GET", "/__engine_config") => {
                    let database = env::var("GLOSSY_DATABASE_PATH").unwrap_or_default();
                    let config = serde_json::json!({
                        "host": env::var("HOSTNAME").unwrap_or_default(),
                        "port": env::var("PORT").unwrap_or_default(),
                        "publicUrl": env::var("GLOSSY_PUBLIC_URL").unwrap_or_default(),
                        "localMode": env::var(EMBEDDED_LOCAL_MODE_ENV).unwrap_or_default(),
                        "databasePath": database,
                        "databaseAbsolute": Path::new(&database).is_absolute(),
                        "providerKeyInherited": env::var_os("OPENROUTER_API_KEY").is_some(),
                    });
                    (200, config.to_string().into_bytes())
                }
                _ => (404, br#"{"error":"not found"}"#.to_vec()),
            };
            let response = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                response_body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&response_body);
        }
        process::exit(0);
    }

    fn test_engine(stub_test: &str, environment: &[(&str, &str)], preferred_port: u16) -> (EmbeddedEngine, PathBuf) {
        let root = unique_temp_dir(stub_test);
        let paths = EnginePaths {
            runtime: env::current_exe().expect("the current test binary"),
            // `server_entry` is the libtest filter here; the supervisor appends
            // it after `--exact`, so the child runs only the requested stub.
            runtime_args: vec![OsString::from("--exact")],
            server_entry: PathBuf::from(test_filter(stub_test)),
            server_dir: root.join("server"),
            app_data_dir: root.join("data"),
            environment: environment
                .iter()
                .map(|(key, value)| (OsString::from(*key), OsString::from(*value)))
                .collect(),
        };
        fs::create_dir_all(&paths.server_dir).expect("create the test server directory");
        let options =
            EngineOptions { preferred_port, startup_timeout: Duration::from_secs(5), ..EngineOptions::default() };
        (new_engine(paths, options), root)
    }

    fn new_engine(paths: EnginePaths, options: EngineOptions) -> EmbeddedEngine {
        EmbeddedEngine::new(paths, options, Arc::default(), new_local_secret())
    }

    fn test_filter(name: &str) -> String {
        let path = module_path!();
        let module = path.split_once("::").map(|(_, tail)| tail).unwrap_or(path);
        format!("{module}::{name}")
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock after the epoch").as_nanos();
        env::temp_dir().join(format!("gloss-engine-{label}-{}-{nanos}", process::id()))
    }
}

/// Headless regression over the production lifecycle path.
///
/// These tests need the real built Next standalone server (`server.js` plus
/// its `node_modules`) and a `node` executable. They locate both through
/// `GLOSS_ENGINE_TEST_NODE` / `GLOSS_ENGINE_TEST_SERVER_DIR`, defaulting to
/// `node` on `PATH` and the worktree `.next/standalone` next to this crate.
/// When the standalone bundle is absent they return early instead of failing,
/// so a missing web build never breaks the desktop suite: the focused check
/// for this task runs them explicitly after a clean `npm run build`. When the
/// bundle exists they always run: Node is resolved to an absolute executable
/// path before the engine clears the child environment, and a Node that
/// cannot be found is a loud failure rather than a quiet skip.
///
/// Branch one starts the engine through the shared [`EmbeddedEngine::start`]
/// path with the mock provider, creates the local learner through the real
/// `/api/access/local/desktop` route, reads the real `/practice` page,
/// submits a real practice answer, then exercises the shared
/// [`shutdown_for_exit`] path and proves the child and its listener are gone.
/// Branch two kills an already-ready server and proves bounded retries plus
/// delivery of the plain actionable notice through the same [`monitor_once`]
/// callback/sink the production monitor uses.
#[cfg(test)]
mod production_path_tests {
    use std::env;
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, SocketAddr, TcpStream};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};

    use super::{
        EmbeddedEngine, EngineError, EngineOptions, EnginePaths, MAX_AUTOMATIC_RESTARTS, monitor_once,
        shutdown_for_exit,
    };

    struct Response {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    fn raw_request(
        origin: &str,
        method: &str,
        path: &str,
        extra_headers: &[(&str, &str)],
        body: Option<&[u8]>,
    ) -> Response {
        let port: u16 = origin.rsplit_once(':').expect("origin has a port").1.parse().expect("numeric origin port");
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5)).expect("connect to the engine");
        stream.set_read_timeout(Some(Duration::from_secs(10))).expect("read timeout");
        stream.set_write_timeout(Some(Duration::from_secs(10))).expect("write timeout");
        let mut head =
            format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: */*\r\n");
        for (name, value) in extra_headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        if let Some(payload) = body {
            head.push_str(&format!("Content-Length: {}\r\n", payload.len()));
        }
        head.push_str("\r\n");
        stream.write_all(head.as_bytes()).expect("write the request head");
        if let Some(payload) = body {
            stream.write_all(payload).expect("write the request body");
        }
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).expect("read the response");
        parse(&raw)
    }

    fn parse(raw: &[u8]) -> Response {
        let head_end = raw.windows(4).position(|part| part == b"\r\n\r\n").expect("the response has headers");
        let head = std::str::from_utf8(&raw[..head_end]).expect("text response headers");
        let mut lines = head.split("\r\n");
        let status_line = lines.next().expect("a status line");
        let status = status_line.split_whitespace().nth(1).expect("a status code").parse().expect("numeric status");
        let mut headers = Vec::new();
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
            }
        }
        let body = &raw[head_end + 4..];
        let body =
            if headers.iter().any(|(name, value)| name == "transfer-encoding" && value.eq_ignore_ascii_case("chunked"))
            {
                decode_chunked(body)
            } else {
                body.to_vec()
            };
        Response { status, headers, body }
    }

    fn decode_chunked(raw: &[u8]) -> Vec<u8> {
        let mut decoded = Vec::new();
        let mut offset = 0;
        loop {
            let line_end = raw[offset..].windows(2).position(|part| part == b"\r\n").expect("chunk size line ends");
            let size = std::str::from_utf8(&raw[offset..offset + line_end])
                .expect("chunk size is text")
                .split(';')
                .next()
                .expect("chunk size")
                .trim();
            let size = usize::from_str_radix(size, 16).expect("chunk size is hexadecimal");
            offset += line_end + 2;
            if size == 0 {
                break;
            }
            let end = offset + size;
            decoded.extend_from_slice(raw.get(offset..end).expect("chunk bytes are present"));
            offset = end + 2;
        }
        decoded
    }

    fn session_cookie(response: &Response) -> String {
        response
            .headers
            .iter()
            .find(|(name, _)| name == "set-cookie")
            .map(|(_, value)| value.split(';').next().unwrap_or_default().trim().to_owned())
            .expect("the local session route sets a cookie")
    }

    fn origin_header(origin: &str) -> String {
        origin.to_owned()
    }

    /// Returns `(node, server_dir)` or `None` when the standalone bundle is
    /// absent; the caller returns early only for that deliberate skip. A
    /// bundle that exists but cannot run is a panic, never a quiet pass.
    fn production_layout() -> Option<(PathBuf, PathBuf)> {
        match production_layout_from(
            env::var_os("GLOSS_ENGINE_TEST_SERVER_DIR").map(PathBuf::from),
            env::var_os("GLOSS_ENGINE_TEST_NODE").map(PathBuf::from),
            env::var_os("PATH"),
        ) {
            Ok(layout) => layout,
            Err(reason) => panic!("the production engine bundle exists but cannot run: {reason}"),
        }
    }

    fn production_layout_from(
        configured_server_dir: Option<PathBuf>,
        configured_node: Option<PathBuf>,
        path_var: Option<OsString>,
    ) -> Result<Option<(PathBuf, PathBuf)>, String> {
        let server_dir = configured_server_dir.unwrap_or_else(|| {
            // `CARGO_MANIFEST_DIR` is `desktop/src-tauri`, so the worktree
            // root is two ancestors up: `desktop/src-tauri` -> `desktop` ->
            // worktree root, which holds `.next/standalone`.
            let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            manifest
                .ancestors()
                .nth(2)
                .map(|root| root.join(".next").join("standalone"))
                .expect("the worktree root above desktop/src-tauri")
        });
        if !server_dir.join("server.js").is_file() {
            eprintln!("skipping production engine test: no standalone server at {}", server_dir.display());
            return Ok(None);
        }
        // `EmbeddedEngine::spawn` clears the child environment, so a bare
        // `node` would no longer be found on `PATH` at spawn time. Resolve it
        // to an absolute executable path while the test process still has its
        // own environment.
        let node = resolve_node_executable(configured_node, path_var.as_deref())?;
        Ok(Some((node, server_dir)))
    }

    fn resolve_node_executable(configured: Option<PathBuf>, path_var: Option<&OsStr>) -> Result<PathBuf, String> {
        let candidate = configured.unwrap_or_else(|| PathBuf::from("node"));
        if candidate.is_absolute() {
            return if is_executable_file(&candidate) {
                Ok(candidate)
            } else {
                Err(format!("configured Node executable {} is not an executable file", candidate.display()))
            };
        }
        if candidate.components().count() > 1 {
            let absolute = env::current_dir()
                .map_err(|error| {
                    format!("could not read the working directory for Node {}: {error}", candidate.display())
                })?
                .join(&candidate);
            return if is_executable_file(&absolute) {
                Ok(absolute)
            } else {
                Err(format!("configured Node executable {} is not an executable file", absolute.display()))
            };
        }
        let path_var = path_var.ok_or_else(|| "the test process has no PATH to locate Node".to_owned())?;
        let current_dir =
            env::current_dir().map_err(|error| format!("could not read the working directory for PATH: {error}"))?;
        for dir in env::split_paths(path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let dir = if dir.is_absolute() { dir } else { current_dir.join(dir) };
            if let Some(node) = executable_in_dir(&dir, &candidate) {
                return Ok(node);
            }
        }
        Err(format!("could not find the Node executable `{}` on PATH", candidate.display()))
    }

    fn executable_in_dir(dir: &Path, name: &Path) -> Option<PathBuf> {
        let direct = dir.join(name);
        if is_executable_file(&direct) {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            if name.extension().is_none() {
                let with_extension = direct.with_extension("exe");
                if is_executable_file(&with_extension) {
                    return Some(with_extension);
                }
            }
        }
        None
    }

    fn is_executable_file(path: &Path) -> bool {
        let Ok(metadata) = fs::metadata(path) else { return false };
        if !metadata.is_file() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                return false;
            }
        }
        true
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("clock").as_nanos();
        env::temp_dir().join(format!("gloss-engine-{label}-{}-{nanos}", std::process::id()))
    }

    /// The production engine test only uses this isolated root/data layout
    /// with the mock model environment, never the real app config. The shared
    /// settings guard fails before any IO on traversal or symlink escapes.
    fn assert_engine_test_root_isolated(root: &Path) {
        crate::settings::assert_test_store_isolated(root);
    }

    fn fake_node(dir: &Path) -> PathBuf {
        fs::create_dir_all(dir).expect("create the fake Node directory");
        let node = dir.join(if cfg!(windows) { "node.exe" } else { "node" });
        fs::write(&node, b"").expect("write the fake Node executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).expect("mark the fake Node executable");
        }
        node
    }

    #[test]
    fn node_resolution_returns_an_absolute_path_before_the_child_env_is_cleared() {
        let dir = unique_temp_dir("node-resolution");
        let expected = fake_node(&dir);
        let path_var = env::join_paths([dir.as_path()]).expect("a valid PATH");
        let resolved = resolve_node_executable(Some(PathBuf::from("node")), Some(path_var.as_os_str()))
            .expect("Node resolves from the test process PATH");
        assert!(
            resolved.is_absolute(),
            "the engine child runs with a cleared environment, so Node must be absolute: {}",
            resolved.display()
        );
        assert_eq!(resolved, expected);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn production_layout_runs_when_the_bundle_exists_and_node_resolves() {
        let root = unique_temp_dir("layout-present");
        let node_dir = root.join("bin");
        fake_node(&node_dir);
        let server_dir = root.join("standalone");
        fs::create_dir_all(&server_dir).expect("create the bundle directory");
        fs::write(server_dir.join("server.js"), b"// test bundle\n").expect("write the server entry");
        let path_var = env::join_paths([node_dir.as_path()]).expect("a valid PATH");
        let (node, resolved_server_dir) =
            production_layout_from(Some(server_dir.clone()), Some(PathBuf::from("node")), Some(path_var))
                .expect("a present bundle resolves Node")
                .expect("a present bundle is not skipped");
        assert!(node.is_absolute(), "the engine child env is cleared: {}", node.display());
        assert!(node.starts_with(&node_dir));
        assert_eq!(resolved_server_dir, server_dir);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn production_layout_skips_only_when_the_standalone_bundle_is_absent() {
        let dir = unique_temp_dir("layout-absent");
        fs::create_dir_all(&dir).expect("create a directory without the bundle");
        let layout = production_layout_from(Some(dir.clone()), Some(PathBuf::from("node")), env::var_os("PATH"))
            .expect("a missing web build is a deliberate skip, not an error");
        assert!(layout.is_none(), "the absent bundle is the only reason to skip");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn production_layout_fails_when_the_bundle_exists_but_node_is_missing() {
        let root = unique_temp_dir("layout-missing-node");
        let server_dir = root.join("standalone");
        fs::create_dir_all(&server_dir).expect("create the bundle directory");
        fs::write(server_dir.join("server.js"), b"// test bundle\n").expect("write the server entry");
        let empty_path = root.join("empty-bin");
        fs::create_dir_all(&empty_path).expect("create an empty PATH directory");
        let path_var = env::join_paths([empty_path.as_path()]).expect("a valid PATH");
        let result =
            production_layout_from(Some(server_dir), Some(PathBuf::from("node-does-not-exist")), Some(path_var));
        assert!(result.is_err(), "a present bundle with a missing Node must fail loudly instead of skipping");
        let _ = fs::remove_dir_all(root);
    }

    /// Mock-only model environment for the real practice routes. It mirrors
    /// `tests/e2e/env.ts`: the mock provider answers, `AI_ENABLED` stays on,
    /// and the keys are format-only placeholders (the mock sends nothing, and
    /// the base URL is unreachable on purpose). Embedded local mode is pinned
    /// by the spawn itself, so it is not repeated here. No real keys, no live models.
    fn mock_model_environment() -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        let hosted_placeholder = ["sk", "or", "v1", "hosted-placeholder-key"].join("-");
        [
            ("GLOSSY_MODEL_MOCK", "true"),
            ("GLOSSY_MODEL_MOCK_FAULT", "none"),
            ("GLOSSY_MODEL_MOCK_DELAY_MS", "0"),
            ("GLOSS_PRACTICE_FIXTURES", "true"),
            ("AI_ENABLED", "true"),
            ("META_API_KEY", "e2e-placeholder"),
            ("META_API_BASE_URL", "http://127.0.0.1:9/v1"),
            ("OPENROUTER_API_KEY", hosted_placeholder.as_str()),
            ("NEXT_TELEMETRY_DISABLED", "1"),
        ]
        .iter()
        .map(|(key, value)| (std::ffi::OsString::from(key), std::ffi::OsString::from(value)))
        .collect()
    }

    fn production_engine(
        node: &std::path::Path,
        server_dir: &std::path::Path,
        label: &str,
    ) -> (EmbeddedEngine, PathBuf) {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).expect("clock").as_nanos();
        let root = env::temp_dir().join(format!("gloss-engine-production-{label}-{}-{nanos}", std::process::id()));
        assert_engine_test_root_isolated(&root);
        let data = root.join("data");
        fs::create_dir_all(server_dir).expect("the standalone dir exists");
        let paths = EnginePaths {
            runtime: node.to_path_buf(),
            runtime_args: Vec::new(),
            server_entry: server_dir.join("server.js"),
            server_dir: server_dir.to_path_buf(),
            app_data_dir: data,
            environment: mock_model_environment(),
        };
        let options =
            EngineOptions { preferred_port: 0, startup_timeout: Duration::from_secs(60), ..EngineOptions::default() };
        (EmbeddedEngine::new(paths, options, super::Arc::default(), super::new_local_secret()), root)
    }

    fn json_body(response: &Response) -> serde_json::Value {
        serde_json::from_slice(&response.body).expect("a JSON response body")
    }

    #[test]
    fn guard_rejects_real_engine_paths_before_io() {
        for forbidden in [
            PathBuf::from("/gloss-test-outside-temp-store"),
            PathBuf::from("/gloss-test-outside-temp-store").join("data"),
            env::temp_dir().join("..").join("gloss-test-outside-temp-store"),
        ] {
            let result = std::panic::catch_unwind(|| assert_engine_test_root_isolated(&forbidden));
            assert!(result.is_err(), "guard must fail before IO");
        }
        assert_engine_test_root_isolated(&unique_temp_dir("guard"));
    }

    /// Exercises the real isolated stores the engine test relies on: a temp
    /// settings store, a temp session store and the in-memory
    /// provider key store. No bundle is needed, so this runs everywhere and
    /// proves the isolation guards accept genuine temp paths end to end.
    #[test]
    fn isolated_test_stores_round_trip_without_real_paths() {
        use crate::credentials::{Credentials, StoredSession};
        use crate::provider_keys::{MemoryProviderKeyStore, ProviderKeyCredential, remove_and_sync, save_and_sync};
        use crate::settings::SettingsStore;

        let root = unique_temp_dir("stores");
        assert_engine_test_root_isolated(&root);
        let settings_dir = root.join("settings");
        let sessions_dir = root.join("sessions");

        let settings_store = SettingsStore::new(&settings_dir);
        let mut settings = settings_store.load();
        settings.check_shortcut = "Alt+Shift+K".into();
        settings_store.save(&settings).expect("save to the isolated temp settings store");
        assert_eq!(SettingsStore::new(&settings_dir).load().check_shortcut, "Alt+Shift+K");

        let credentials = Credentials::new(&sessions_dir);
        let origin = "https://gloss.example";
        credentials.delete(origin);
        let session = StoredSession {
            token: ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJ0123-_Q"].concat(),
            cookie_name: "glossy_session".into(),
            owned: true,
        };
        credentials.save(origin, &session);
        assert_eq!(Credentials::new(&sessions_dir).load(origin), Some(session.clone()));
        credentials.delete(origin);
        assert_eq!(Credentials::new(&sessions_dir).load(origin), None);

        let keys = MemoryProviderKeyStore::default();
        let credential = ProviderKeyCredential {
            provider: "groq".into(),
            key: "test-only-key".into(),
            label: None,
            address: None,
            models: Vec::new(),
            added_at: "2026-11-21T12:00:00.000Z".into(),
        };
        let saved = save_and_sync(&keys, &credential).expect("memory provider key sync");
        assert!(saved == vec![credential.clone()]);
        let (removed, remaining) = remove_and_sync(&keys, "groq").expect("memory provider key removal");
        assert!(removed == Some(credential));
        assert!(remaining.is_empty());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn production_start_practice_answer_and_exit_shutdown() {
        let Some((node, server_dir)) = production_layout() else { return };
        let (mut engine, root) = production_engine(&node, &server_dir, "lifecycle");
        let origin = engine.start().expect("the real standalone server becomes ready");

        // The real local-learner route backing the embedded app; only the
        // format-only mock configuration is present, with no live provider call.
        let launch_secret = engine.local_secret.clone();
        let refused_session = raw_request(
            &origin,
            "POST",
            "/api/access/local/desktop",
            &[("Origin", &origin_header(&origin)), ("Content-Type", "application/json")],
            Some(b"{}"),
        );
        assert_eq!(refused_session.status, 403, "session creation requires the launch secret");
        let session = raw_request(
            &origin,
            "POST",
            "/api/access/local/desktop",
            &[
                ("Origin", &origin_header(&origin)),
                ("Content-Type", "application/json"),
                ("X-Gloss-Local-Secret", &launch_secret),
            ],
            Some(b"{}"),
        );
        assert_eq!(session.status, 200, "local session: {}", String::from_utf8_lossy(&session.body));
        let cookie = session_cookie(&session);
        let learner: serde_json::Value = json_body(&session);
        assert!(learner.get("learner").is_some() || learner.get("id").is_some(), "a learner: {learner}");
        let session_token = cookie.split_once('=').expect("a cookie value").1;
        let extension_me = raw_request(&origin, "GET", "/api/me", &[("X-Gloss-Session", session_token)], None);
        assert_eq!(extension_me.status, 200, "the extension session header authenticates the real engine");

        let placeholder_key = ["sk", "or", "v1", "e2e-placeholder-key"].join("-");
        let key_body = format!(r#"{{"key":"{placeholder_key}"}}"#);
        let key = raw_request(
            &origin,
            "PUT",
            "/api/ai-settings/keys/openrouter",
            &[
                ("Origin", &origin_header(&origin)),
                ("Cookie", cookie.as_str()),
                ("X-Gloss-Local-Secret", &launch_secret),
                ("Content-Type", "application/json"),
            ],
            Some(key_body.as_bytes()),
        );
        assert_eq!(key.status, 200, "mock provider key: {}", String::from_utf8_lossy(&key.body));
        let key_json = json_body(&key);
        assert_eq!(
            key_json.get("ok"),
            Some(&serde_json::Value::Bool(true)),
            "the mock key check passes before any metadata is read: {}",
            serde_json::to_string(&key_json).unwrap_or_default()
        );
        let mut credential = key_json["storedKey"].clone();
        assert!(
            credential.is_object(),
            "embedded local mode returns storedKey metadata (a standalone bundle built before the Keychain change answers only {{\"ok\":true}}: rebuild it with `npm run build`): {}",
            serde_json::to_string(&key_json).unwrap_or_default()
        );
        credential
            .as_object_mut()
            .expect("storedKey is an object")
            .insert("key".into(), serde_json::Value::String(placeholder_key));
        let native_store = crate::provider_keys::MemoryProviderKeyStore::default();
        let credential = serde_json::from_value(credential).expect("mock provider credential");
        let credentials = crate::provider_keys::save_and_sync(&native_store, &credential)
            .expect("save the mock credential in the isolated native store");
        let pushed = raw_request(
            &origin,
            "PUT",
            "/api/desktop/provider-keys",
            &[
                ("Cookie", cookie.as_str()),
                ("X-Gloss-Local-Secret", &launch_secret),
                ("Content-Type", "application/json"),
            ],
            Some(serde_json::json!({ "credentials": credentials }).to_string().as_bytes()),
        );
        assert_eq!(pushed.status, 200, "provider key sync: {}", String::from_utf8_lossy(&pushed.body));

        // The real practice page renders for that learner once onboarding is
        // done. The onboarding HTTP flow below mirrors tests/e2e/fixtures.ts
        // (finishOnboardingSetup): read the word-check round, answer it, and
        // complete onboarding.
        let round = raw_request(&origin, "GET", "/api/onboarding/word-check", &[("Cookie", cookie.as_str())], None);
        assert_eq!(round.status, 200, "word-check round: {}", String::from_utf8_lossy(&round.body));
        let entries = json_body(&round);
        let answers: Vec<String> = entries
            .get("entries")
            .and_then(|value| value.as_array())
            .map(|items| {
                items
                    .iter()
                    .filter_map(|entry| entry.get("id").and_then(|id| id.as_str()))
                    .map(|id| format!(r#"{{"id":"{id}","answer":"know_unused"}}"#))
                    .collect()
            })
            .expect("the word-check round lists entries");
        let checked = raw_request(
            &origin,
            "POST",
            "/api/onboarding/word-check",
            &[("Origin", &origin_header(&origin)), ("Cookie", cookie.as_str()), ("Content-Type", "application/json")],
            Some(format!(r#"{{"answers":[{}]}}"#, answers.join(",")).as_bytes()),
        );
        assert_eq!(checked.status, 200, "word-check answers: {}", String::from_utf8_lossy(&checked.body));
        let completed = raw_request(
            &origin,
            "POST",
            "/api/onboarding/complete",
            &[("Origin", &origin_header(&origin)), ("Cookie", cookie.as_str()), ("Content-Type", "application/json")],
            Some(b"{}"),
        );
        assert_eq!(completed.status, 200, "onboarding complete: {}", String::from_utf8_lossy(&completed.body));

        let page = raw_request(&origin, "GET", "/practice", &[("Cookie", cookie.as_str())], None);
        assert_eq!(page.status, 200, "practice page renders");
        let html = String::from_utf8_lossy(&page.body);
        assert!(html.contains("Practice") || html.contains("practice"), "the /practice markup");

        // A real practice answer through the session API used by the shipped
        // page: prepare a session, read the next exercise, answer it.
        let prepared = raw_request(
            &origin,
            "POST",
            "/api/practice/sessions",
            &[("Origin", &origin_header(&origin)), ("Cookie", cookie.as_str()), ("Content-Type", "application/json")],
            Some(br#"{"requestId":"123e4567-e89b-12d3-a456-426614174000"}"#),
        );
        assert_eq!(prepared.status, 200, "practice session: {}", String::from_utf8_lossy(&prepared.body));
        let readiness = json_body(&prepared);
        let session_id = readiness
            .get("sessionId")
            .and_then(|id| id.as_str())
            .expect("the readiness carries a session id")
            .to_owned();
        // Preparation with the mock provider is fast; poll briefly for readiness.
        let deadline = Instant::now() + Duration::from_secs(30);
        let next_path = format!("/api/practice/sessions/{session_id}/next");
        let exercise_id = loop {
            let next = raw_request(&origin, "GET", &next_path, &[("Cookie", cookie.as_str())], None);
            assert_eq!(next.status, 200, "practice next: {}", String::from_utf8_lossy(&next.body));
            let next_json = json_body(&next);
            if let Some(id) = next_json.get("exercise").and_then(|e| e.get("exerciseId")).and_then(|id| id.as_str()) {
                break id.to_owned();
            }
            assert!(
                Instant::now() < deadline,
                "an exercise becomes ready; latest next response: {}",
                String::from_utf8_lossy(&next.body)
            );
            std::thread::sleep(Duration::from_millis(300));
        };
        let answer_path = format!("/api/practice/sessions/{session_id}/answers");
        let answer_body = format!(
            r#"{{"exerciseId":"{exercise_id}","answer":"headless regression answer","usedHint":false,"dontKnow":true}}"#
        );
        let answer = raw_request(
            &origin,
            "POST",
            &answer_path,
            &[("Origin", &origin_header(&origin)), ("Cookie", cookie.as_str()), ("Content-Type", "application/json")],
            Some(answer_body.as_bytes()),
        );
        assert_eq!(answer.status, 200, "practice answer: {}", String::from_utf8_lossy(&answer.body));

        // The same shared production exit path the app runs on quit.
        let port: u16 = origin.rsplit_once(':').expect("origin port").1.parse().expect("numeric port");
        let child_gone = {
            shutdown_for_exit(&engine.process);
            !engine.is_running() && engine.origin().is_none()
        };
        assert!(child_gone, "the exit path reaps the child");
        // The listener is gone: the port refuses connections.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            let refused = TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_err();
            if refused {
                break;
            }
            assert!(Instant::now() < deadline, "the engine listener is gone after exit shutdown");
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = fs::remove_dir_all(root);
    }

    /// Kills the child without reaping it, so the supervisor observes exactly
    /// what production sees after a crash: a dead child and a gone listener.
    /// Test-only; production shutdown always goes through `shutdown_for_exit`.
    #[cfg(test)]
    impl EmbeddedEngine {
        fn kill_child_uncleanly_for_test(&mut self) {
            if let Some(child) = self.process.slot().child.as_mut() {
                let _ = child.kill();
            }
        }
    }

    /// Waits until the supervisor sees the child down and the loopback
    /// listener refuses connections.
    fn wait_until_down(engine: &mut EmbeddedEngine, port: u16) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let down = !engine.is_running()
                && TcpStream::connect_timeout(
                    &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                    Duration::from_millis(200),
                )
                .is_err();
            if down {
                return;
            }
            assert!(Instant::now() < deadline, "the killed child and its listener go away");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn origin_port(origin: &str) -> u16 {
        origin.rsplit_once(':').expect("origin port").1.parse().expect("numeric port")
    }

    #[test]
    fn production_kill_delivers_retries_past_the_old_bound() {
        let Some((node, server_dir)) = production_layout() else { return };
        let (mut engine, root) = production_engine(&node, &server_dir, "monitor");
        let origin = engine.start().expect("the real standalone server becomes ready");
        assert!(engine.is_running(), "the server is ready before the kill");

        // Crash #1 after readiness: kill the ready child directly (never the
        // exit path), wait until it is gone, and prove the shared monitor
        // entry point restarts it.
        engine.kill_child_uncleanly_for_test();
        wait_until_down(&mut engine, origin_port(&origin));
        let mut notices: Vec<String> = Vec::new();
        let first = monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned()));
        let origin = match first {
            super::MonitorOutcome::Recovered(origin) => origin,
            _ => panic!("the monitor restarts the crashed engine"),
        };
        assert!(notices.is_empty(), "no notice while a restart succeeds");
        assert!(engine.is_running(), "the restarted child is alive");

        // Crash #2 after readiness: the second restart also succeeds.
        engine.kill_child_uncleanly_for_test();
        wait_until_down(&mut engine, origin_port(&origin));
        let second = monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned()));
        let origin = match second {
            super::MonitorOutcome::Recovered(origin) => origin,
            _ => panic!("the monitor restarts the crashed engine a second time"),
        };
        assert!(notices.is_empty(), "no notice while a restart succeeds");
        assert!(engine.is_running(), "the twice-restarted child is alive");

        // Crash #3 after readiness: past the old bound (initial launch plus
        // `MAX_AUTOMATIC_RESTARTS` restarts) the same monitor entry point
        // launches again instead of stopping for good; the plain notice is
        // delivered when a launch itself fails (see the stub tests above).
        engine.kill_child_uncleanly_for_test();
        wait_until_down(&mut engine, origin_port(&origin));
        let third = monitor_once(&mut engine, &mut || {}, &mut |notice| notices.push(notice.to_owned()));
        let _origin = match third {
            super::MonitorOutcome::Recovered(origin) => origin,
            _ => panic!("the monitor keeps trying past the old bound"),
        };
        assert!(notices.is_empty(), "no notice while a restart succeeds");
        assert!(engine.is_running(), "the again-restarted child is alive");
        assert_eq!(engine.launch_attempts(), 2 + MAX_AUTOMATIC_RESTARTS, "one launch past the old bound");

        // Reap whatever the monitor left behind; the exit path is shared.
        shutdown_for_exit(&engine.process);
        assert!(!engine.is_running(), "the exit path reaps the child");
        let _ = fs::remove_dir_all(root);
    }

    /// The whole path of a downgrade: the real server meets a database with a
    /// migration it does not know.
    #[test]
    fn production_server_refuses_a_newer_database_and_says_so() {
        let Some((node, server_dir)) = production_layout() else { return };
        let (mut engine, root) = production_engine(&node, &server_dir, "newer");
        engine.start().expect("the real standalone server becomes ready");
        engine.stop();
        let database = root.join("data").join("glossy.db");
        let changed = std::process::Command::new(&node)
            .args(["-e", "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec(\"INSERT INTO schema_migrations VALUES ('9001_future.sql', 'now')\"); db.close();"])
            .arg(&database)
            .status()
            .expect("run Node");
        assert!(changed.success());
        let before = fs::read(&database).expect("read the database");
        assert!(matches!(engine.start(), Err(EngineError::NewerDatabase)));
        assert_eq!(engine.notice(), super::NEWER_DATABASE_NOTICE);
        assert!(fs::read(&database).expect("read the database again") == before, "the database is untouched");
        let _ = fs::remove_dir_all(root);
    }

    /// Quitting right after a write, with a browser connection still open: the
    /// real server ends within the promised time and its database is whole.
    #[test]
    fn production_exit_is_quick_and_keeps_the_database_whole() {
        let Some((node, server_dir)) = production_layout() else { return };
        let (mut engine, root) = production_engine(&node, &server_dir, "exit");
        let starting = Instant::now();
        let origin = engine.start().expect("the real standalone server becomes ready");
        eprintln!("the real server was ready after {:?}", starting.elapsed());
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, origin_port(&origin)));
        let mut open = TcpStream::connect_timeout(&address, Duration::from_secs(5)).expect("a browser connection");
        open.write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n")
            .expect("ask over the kept connection");
        assert!(open.read(&mut [0u8; 512]).expect("an answer") > 0);
        let secret = engine.local_secret.clone();
        let session = raw_request(
            &origin,
            "POST",
            "/api/access/local/desktop",
            &[
                ("Origin", &origin_header(&origin)),
                ("Content-Type", "application/json"),
                ("X-Gloss-Local-Secret", &secret),
            ],
            Some(b"{}"),
        );
        assert_eq!(session.status, 200);

        let quitting = Instant::now();
        shutdown_for_exit(&engine.process);
        let took = quitting.elapsed();
        eprintln!("the real server was gone after {took:?}");
        assert!(took < Duration::from_secs(3), "quit took {took:?}");
        assert!(!engine.is_running());

        let check = std::process::Command::new(&node)
            .args(["-e", "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); console.log(db.prepare('PRAGMA integrity_check').get().integrity_check, db.prepare('SELECT count(*) AS n FROM learners').get().n);"])
            .arg(root.join("data").join("glossy.db"))
            .output()
            .expect("run Node");
        assert_eq!(String::from_utf8_lossy(&check.stdout).trim(), "ok 1");
        let _ = fs::remove_dir_all(root);
    }
}
