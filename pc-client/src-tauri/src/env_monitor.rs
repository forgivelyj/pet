//! Cross-platform low-overhead OS environment monitor for Phase P1.
//!
//! Periodically probes fullscreen application activity (DND) and system input idle time,
//! emitting edge-triggered Tauri events only on state transitions:
//! - `pet://dnd_changed`: `{ "enabled": bool, "reason": "fullscreen_app", "timestamp": u64 }`
//! - `pet://system_idle`: `{ "enabled": bool, "idle_seconds": u64, "timestamp": u64 }`

use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// Tauri event name emitted when fullscreen DND state transitions.
pub const EVENT_DND_CHANGED: &str = "pet://dnd_changed";

/// Tauri event name emitted when system idle state crosses the configured threshold.
pub const EVENT_SYSTEM_IDLE: &str = "pet://system_idle";

/// Standard DND reason reported by the OS fullscreen detector.
pub const DND_REASON_FULLSCREEN_APP: &str = "fullscreen_app";

/// Default system idle threshold in seconds (15 minutes).
pub const DEFAULT_IDLE_THRESHOLD_SECS: u64 = 900;

/// Default background polling interval in seconds.
pub const DEFAULT_POLL_INTERVAL_SECS: u64 = 5;

#[cfg(any(target_os = "linux", target_os = "macos"))]
const PROBE_COMMAND_TIMEOUT: Duration = Duration::from_millis(500);

/// Payload emitted on `pet://dnd_changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DndChangedPayload {
    pub enabled: bool,
    pub reason: String,
    pub timestamp: u64,
}

/// Payload emitted on `pet://system_idle`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemIdlePayload {
    pub enabled: bool,
    pub idle_seconds: u64,
    pub timestamp: u64,
}

/// Edge-triggered environment transition event produced by [`EnvMonitorState::poll_once`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvMonitorEvent {
    DndChanged(DndChangedPayload),
    SystemIdle(SystemIdlePayload),
}

impl EnvMonitorEvent {
    /// Returns the Tauri event name corresponding to this event.
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::DndChanged(_) => EVENT_DND_CHANGED,
            Self::SystemIdle(_) => EVENT_SYSTEM_IDLE,
        }
    }

    /// Emits the inner JSON payload to the Tauri frontend using the contract event name.
    pub fn emit(&self, app_handle: &AppHandle) -> tauri::Result<()> {
        match self {
            Self::DndChanged(payload) => app_handle.emit(EVENT_DND_CHANGED, payload),
            Self::SystemIdle(payload) => app_handle.emit(EVENT_SYSTEM_IDLE, payload),
        }
    }
}

/// Abstraction over OS-specific fullscreen and system idle detection.
///
/// Returning `None` indicates the signal is unavailable in the current environment
/// (e.g., headless session, missing helper binary, or transient query error) and
/// must be treated as "keep previous state" without flapping.
pub trait EnvironmentProbe: Send + Sync {
    /// Returns `Some(true)` if a fullscreen application is currently active,
    /// `Some(false)` if not, or `None` if unavailable.
    fn is_fullscreen_app_active(&self) -> Option<bool>;

    /// Returns the duration (in whole seconds) since the last user input event,
    /// or `None` if unavailable.
    fn system_idle_seconds(&self) -> Option<u64>;
}

/// Deterministic edge-triggered state machine for fullscreen DND and system idle detection.
#[derive(Debug, Clone)]
pub struct EnvMonitorState {
    idle_threshold_secs: u64,
    poll_interval_secs: u64,
    fullscreen_active: bool,
    system_idle_active: bool,
}

impl Default for EnvMonitorState {
    fn default() -> Self {
        Self::new(DEFAULT_IDLE_THRESHOLD_SECS, DEFAULT_POLL_INTERVAL_SECS)
    }
}

impl EnvMonitorState {
    /// Creates a new monitor state with the specified idle threshold and poll interval.
    ///
    /// A `poll_interval_secs` of `0` is clamped to `1` second to prevent busy-looping.
    pub fn new(idle_threshold_secs: u64, poll_interval_secs: u64) -> Self {
        Self {
            idle_threshold_secs,
            poll_interval_secs: poll_interval_secs.max(1),
            fullscreen_active: false,
            system_idle_active: false,
        }
    }

    /// Configured system idle threshold in seconds.
    pub fn idle_threshold_secs(&self) -> u64 {
        self.idle_threshold_secs
    }

    /// Configured polling interval in seconds.
    pub fn poll_interval_secs(&self) -> u64 {
        self.poll_interval_secs
    }

    /// Configured polling interval as a [`Duration`].
    pub fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.poll_interval_secs)
    }

    /// Current tracked fullscreen DND state.
    pub fn is_fullscreen_active(&self) -> bool {
        self.fullscreen_active
    }

    /// Current tracked system idle state.
    pub fn is_system_idle(&self) -> bool {
        self.system_idle_active
    }

    /// Executes a single probe cycle and returns only newly triggered state-transition events.
    pub fn poll_once(
        &mut self,
        probe: &dyn EnvironmentProbe,
        now_unix: u64,
    ) -> Vec<EnvMonitorEvent> {
        let mut events = Vec::new();

        if let Some(is_fullscreen) = probe.is_fullscreen_app_active() {
            if is_fullscreen != self.fullscreen_active {
                self.fullscreen_active = is_fullscreen;
                events.push(EnvMonitorEvent::DndChanged(DndChangedPayload {
                    enabled: is_fullscreen,
                    reason: DND_REASON_FULLSCREEN_APP.to_string(),
                    timestamp: now_unix,
                }));
            }
        }

        if let Some(idle_seconds) = probe.system_idle_seconds() {
            let is_idle = idle_seconds >= self.idle_threshold_secs;
            if is_idle != self.system_idle_active {
                self.system_idle_active = is_idle;
                events.push(EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                    enabled: is_idle,
                    idle_seconds,
                    timestamp: now_unix,
                }));
            }
        }

        events
    }
}

/// Returns the current Unix epoch timestamp in seconds.
pub fn current_unix_timestamp_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// Lightweight cross-platform implementation of [`EnvironmentProbe`] using std/OS mechanisms.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemEnvironmentProbe;

impl SystemEnvironmentProbe {
    pub fn new() -> Self {
        Self
    }
}

impl EnvironmentProbe for SystemEnvironmentProbe {
    fn is_fullscreen_app_active(&self) -> Option<bool> {
        platform::probe_fullscreen_app_active()
    }

    fn system_idle_seconds(&self) -> Option<u64> {
        platform::probe_system_idle_seconds()
    }
}

/// Spawns the lightweight background OS environment monitoring thread (5s poll, 900s idle).
///
/// The thread emits `pet://dnd_changed` and `pet://system_idle` only on state transitions.
pub fn spawn_env_monitor(app_handle: AppHandle) {
    let builder = thread::Builder::new().name("pet-env-monitor".to_string());
    if let Err(err) = builder.spawn(move || {
        let probe = SystemEnvironmentProbe::new();
        let mut state = EnvMonitorState::default();
        let poll_interval = state.poll_interval();

        loop {
            thread::sleep(poll_interval);
            let now_unix = current_unix_timestamp_secs();
            let events = state.poll_once(&probe, now_unix);
            for event in events {
                if let Err(emit_err) = event.emit(&app_handle) {
                    eprintln!(
                        "[env_monitor] failed to emit {}: {emit_err}",
                        event.event_name()
                    );
                }
            }
        }
    }) {
        eprintln!("[env_monitor] failed to spawn background monitor thread: {err}");
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run_command_with_timeout(program: &str, args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let stdout = child.stdout.take()?;
                let mut output = String::new();
                stdout.take(64 * 1024).read_to_string(&mut output).ok()?;
                return Some(output);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, PartialEq, Eq)]
enum X11ActiveWindow {
    NoneActive,
    WindowId(String),
}

#[cfg(any(target_os = "linux", test))]
fn parse_xprop_active_window_id(output: &str) -> Option<X11ActiveWindow> {
    let (_, rhs) = output.split_once('#')?;
    let token = rhs
        .trim()
        .split(|c: char| c.is_whitespace() || c == ',')
        .next()?;
    let hex = token
        .strip_prefix("0x")
        .or_else(|| token.strip_prefix("0X"))?;
    if hex.is_empty() {
        return None;
    }
    let window_num = u64::from_str_radix(hex, 16).ok()?;
    if window_num == 0 {
        Some(X11ActiveWindow::NoneActive)
    } else {
        Some(X11ActiveWindow::WindowId(token.to_string()))
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_xprop_wm_state_fullscreen(output: &str) -> Option<bool> {
    if output.contains("_NET_WM_STATE") && output.contains("not found") {
        return Some(false);
    }
    let (_, rhs) = output.split_once('=')?;
    let is_fullscreen = rhs
        .split(',')
        .map(str::trim)
        .any(|atom| atom == "_NET_WM_STATE_FULLSCREEN");
    Some(is_fullscreen)
}

#[cfg(any(target_os = "linux", test))]
fn parse_millis_to_seconds(output: &str) -> Option<u64> {
    output.trim().parse::<u64>().ok().map(|ms| ms / 1000)
}

#[cfg(any(target_os = "linux", test))]
fn parse_mutter_idle_seconds(output: &str) -> Option<u64> {
    let idx = output.find("uint64")?;
    let rest = output[idx + "uint64".len()..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<u64>().ok().map(|ms| ms / 1000)
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_hid_idle_seconds(output: &str) -> Option<u64> {
    for line in output.lines() {
        if !line.contains("HIDIdleTime") {
            continue;
        }
        let Some((_, rhs)) = line.split_once('=') else {
            continue;
        };
        let digits: String = rhs
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if !digits.is_empty() {
            if let Ok(nanos) = digits.parse::<u64>() {
                return Some(nanos / 1_000_000_000);
            }
        }
    }
    None
}

#[cfg(any(target_os = "windows", test))]
fn compute_win32_idle_seconds(now_tick_ms: u32, last_input_tick_ms: u32) -> u64 {
    u64::from(now_tick_ms.wrapping_sub(last_input_tick_ms)) / 1000
}

#[cfg(any(target_os = "windows", test))]
fn is_win32_quns_fullscreen(state: i32) -> bool {
    // QUERY_USER_NOTIFICATION_STATE:
    // 2 = QUNS_BUSY, 3 = QUNS_RUNNING_D3D_FULL_SCREEN, 4 = QUNS_PRESENTATION_MODE
    matches!(state, 2..=4)
}

#[cfg(target_os = "linux")]
mod platform {
    use std::env;

    use super::{
        parse_millis_to_seconds, parse_mutter_idle_seconds, parse_xprop_active_window_id,
        parse_xprop_wm_state_fullscreen, run_command_with_timeout, X11ActiveWindow,
        PROBE_COMMAND_TIMEOUT,
    };

    fn has_non_empty_env(name: &str) -> bool {
        env::var_os(name)
            .map(|value| !value.is_empty())
            .unwrap_or(false)
    }

    pub fn probe_fullscreen_app_active() -> Option<bool> {
        if !has_non_empty_env("DISPLAY") {
            return None;
        }

        let active_output = run_command_with_timeout(
            "xprop",
            &["-root", "_NET_ACTIVE_WINDOW"],
            PROBE_COMMAND_TIMEOUT,
        )?;
        match parse_xprop_active_window_id(&active_output)? {
            X11ActiveWindow::NoneActive => Some(false),
            X11ActiveWindow::WindowId(window_id) => {
                let state_output = run_command_with_timeout(
                    "xprop",
                    &["-id", &window_id, "_NET_WM_STATE"],
                    PROBE_COMMAND_TIMEOUT,
                )?;
                parse_xprop_wm_state_fullscreen(&state_output)
            }
        }
    }

    pub fn probe_system_idle_seconds() -> Option<u64> {
        if has_non_empty_env("DISPLAY") {
            if let Some(output) =
                run_command_with_timeout("xprintidle", &[], PROBE_COMMAND_TIMEOUT)
            {
                if let Some(secs) = parse_millis_to_seconds(&output) {
                    return Some(secs);
                }
            }
        }

        if has_non_empty_env("DBUS_SESSION_BUS_ADDRESS")
            && (has_non_empty_env("WAYLAND_DISPLAY") || has_non_empty_env("DISPLAY"))
        {
            if let Some(output) = run_command_with_timeout(
                "gdbus",
                &[
                    "call",
                    "--session",
                    "--dest",
                    "org.gnome.Mutter.IdleMonitor",
                    "--object-path",
                    "/org/gnome/Mutter/IdleMonitor/Core",
                    "--method",
                    "org.gnome.Mutter.IdleMonitor.GetIdletime",
                ],
                PROBE_COMMAND_TIMEOUT,
            ) {
                return parse_mutter_idle_seconds(&output);
            }
        }

        None
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{
        parse_macos_hid_idle_seconds, run_command_with_timeout, PROBE_COMMAND_TIMEOUT,
    };

    pub fn probe_fullscreen_app_active() -> Option<bool> {
        // Avoid unsolicited Accessibility/Screen Recording permission prompts on macOS.
        // Returns `None` gracefully so state never flaps until a dedicated native bridge is enabled.
        None
    }

    pub fn probe_system_idle_seconds() -> Option<u64> {
        let output = run_command_with_timeout(
            "ioreg",
            &["-r", "-c", "IOHIDSystem", "-d", "1"],
            PROBE_COMMAND_TIMEOUT,
        )?;
        parse_macos_hid_idle_seconds(&output)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::mem::size_of;

    use super::{compute_win32_idle_seconds, is_win32_quns_fullscreen};

    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHQueryUserNotificationState(pquns: *mut i32) -> i32;
    }

    pub fn probe_fullscreen_app_active() -> Option<bool> {
        let mut state: i32 = 0;
        let hr = unsafe { SHQueryUserNotificationState(&mut state) };
        if hr == 0 {
            Some(is_win32_quns_fullscreen(state))
        } else {
            None
        }
    }

    pub fn probe_system_idle_seconds() -> Option<u64> {
        let mut info = LastInputInfo {
            cb_size: size_of::<LastInputInfo>() as u32,
            dw_time: 0,
        };
        let ok = unsafe { GetLastInputInfo(&mut info) };
        if ok != 0 {
            let now = unsafe { GetTickCount() };
            Some(compute_win32_idle_seconds(now, info.dw_time))
        } else {
            None
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
mod platform {
    pub fn probe_fullscreen_app_active() -> Option<bool> {
        None
    }

    pub fn probe_system_idle_seconds() -> Option<u64> {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::{
        compute_win32_idle_seconds, is_win32_quns_fullscreen, parse_macos_hid_idle_seconds,
        parse_millis_to_seconds, parse_mutter_idle_seconds, parse_xprop_active_window_id,
        parse_xprop_wm_state_fullscreen, DndChangedPayload, EnvMonitorEvent, EnvMonitorState,
        EnvironmentProbe, SystemEnvironmentProbe, SystemIdlePayload, X11ActiveWindow,
        DEFAULT_IDLE_THRESHOLD_SECS, DEFAULT_POLL_INTERVAL_SECS, DND_REASON_FULLSCREEN_APP,
        EVENT_DND_CHANGED, EVENT_SYSTEM_IDLE,
    };

    struct MockProbe {
        fullscreen: Mutex<Option<bool>>,
        idle_seconds: Mutex<Option<u64>>,
    }

    impl MockProbe {
        fn new(fullscreen: Option<bool>, idle_seconds: Option<u64>) -> Self {
            Self {
                fullscreen: Mutex::new(fullscreen),
                idle_seconds: Mutex::new(idle_seconds),
            }
        }

        fn set_fullscreen(&self, value: Option<bool>) {
            *self.fullscreen.lock().unwrap() = value;
        }

        fn set_idle_seconds(&self, value: Option<u64>) {
            *self.idle_seconds.lock().unwrap() = value;
        }
    }

    impl EnvironmentProbe for MockProbe {
        fn is_fullscreen_app_active(&self) -> Option<bool> {
            *self.fullscreen.lock().unwrap()
        }

        fn system_idle_seconds(&self) -> Option<u64> {
            *self.idle_seconds.lock().unwrap()
        }
    }

    #[test]
    fn default_config_matches_spec_900s_and_5s() {
        let state = EnvMonitorState::default();
        assert_eq!(state.idle_threshold_secs(), DEFAULT_IDLE_THRESHOLD_SECS);
        assert_eq!(state.idle_threshold_secs(), 900);
        assert_eq!(state.poll_interval_secs(), DEFAULT_POLL_INTERVAL_SECS);
        assert_eq!(state.poll_interval_secs(), 5);
        assert!(!state.is_fullscreen_active());
        assert!(!state.is_system_idle());

        let clamped = EnvMonitorState::new(120, 0);
        assert_eq!(clamped.idle_threshold_secs(), 120);
        assert_eq!(clamped.poll_interval_secs(), 1);
    }

    #[test]
    fn dnd_changed_payload_json_matches_exact_contract() {
        let payload = DndChangedPayload {
            enabled: true,
            reason: DND_REASON_FULLSCREEN_APP.to_string(),
            timestamp: 1_765_768_800,
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(
            value,
            json!({
                "enabled": true,
                "reason": "fullscreen_app",
                "timestamp": 1_765_768_800_u64
            })
        );
        assert_eq!(value.as_object().unwrap().len(), 3);

        let disabled_payload = DndChangedPayload {
            enabled: false,
            reason: DND_REASON_FULLSCREEN_APP.to_string(),
            timestamp: 1_765_768_805,
        };
        assert_eq!(
            serde_json::to_value(&disabled_payload).unwrap(),
            json!({
                "enabled": false,
                "reason": "fullscreen_app",
                "timestamp": 1_765_768_805_u64
            })
        );

        let event = EnvMonitorEvent::DndChanged(payload);
        assert_eq!(event.event_name(), EVENT_DND_CHANGED);
        assert_eq!(event.event_name(), "pet://dnd_changed");
    }

    #[test]
    fn system_idle_payload_json_matches_exact_contract() {
        let payload = SystemIdlePayload {
            enabled: true,
            idle_seconds: 900,
            timestamp: 1_765_768_800,
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(
            value,
            json!({
                "enabled": true,
                "idle_seconds": 900_u64,
                "timestamp": 1_765_768_800_u64
            })
        );
        assert_eq!(value.as_object().unwrap().len(), 3);

        let recovered_payload = SystemIdlePayload {
            enabled: false,
            idle_seconds: 2,
            timestamp: 1_765_768_900,
        };
        assert_eq!(
            serde_json::to_value(&recovered_payload).unwrap(),
            json!({
                "enabled": false,
                "idle_seconds": 2_u64,
                "timestamp": 1_765_768_900_u64
            })
        );

        let event = EnvMonitorEvent::SystemIdle(payload);
        assert_eq!(event.event_name(), EVENT_SYSTEM_IDLE);
        assert_eq!(event.event_name(), "pet://system_idle");
    }

    #[test]
    fn fullscreen_active_on_first_tick_emits_enable_once() {
        let mut state = EnvMonitorState::default();
        let probe = MockProbe::new(Some(true), None);

        let events = state.poll_once(&probe, 500);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::DndChanged(DndChangedPayload {
                enabled: true,
                reason: "fullscreen_app".to_string(),
                timestamp: 500,
            })]
        );
        assert!(state.is_fullscreen_active());

        // Subsequent true ticks emit nothing.
        assert!(state.poll_once(&probe, 505).is_empty());
    }

    #[test]
    fn fullscreen_enter_exit_is_strictly_edge_triggered() {
        let mut state = EnvMonitorState::default();
        let probe = MockProbe::new(Some(false), None);

        // Initial false -> false: no event.
        assert!(state.poll_once(&probe, 1000).is_empty());
        assert!(!state.is_fullscreen_active());

        // false -> true: emits enabled = true.
        probe.set_fullscreen(Some(true));
        let events = state.poll_once(&probe, 1005);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::DndChanged(DndChangedPayload {
                enabled: true,
                reason: "fullscreen_app".to_string(),
                timestamp: 1005,
            })]
        );
        assert!(state.is_fullscreen_active());

        // Repeated true ticks: no duplicate events.
        assert!(state.poll_once(&probe, 1010).is_empty());
        assert!(state.poll_once(&probe, 1015).is_empty());

        // true -> false: emits enabled = false.
        probe.set_fullscreen(Some(false));
        let events = state.poll_once(&probe, 1020);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::DndChanged(DndChangedPayload {
                enabled: false,
                reason: "fullscreen_app".to_string(),
                timestamp: 1020,
            })]
        );
        assert!(!state.is_fullscreen_active());

        // Repeated false ticks: no duplicate events.
        assert!(state.poll_once(&probe, 1025).is_empty());
        assert!(state.poll_once(&probe, 1030).is_empty());
    }

    #[test]
    fn system_idle_900s_boundary_and_recovery_are_edge_triggered() {
        let mut state = EnvMonitorState::default();
        let probe = MockProbe::new(None, Some(0));

        // Below threshold: no-op, including exact 899s boundary.
        assert!(state.poll_once(&probe, 2000).is_empty());
        probe.set_idle_seconds(Some(899));
        assert!(state.poll_once(&probe, 2005).is_empty());
        assert!(!state.is_system_idle());

        // Exact 900s boundary: emits enabled = true.
        probe.set_idle_seconds(Some(900));
        let events = state.poll_once(&probe, 2010);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                enabled: true,
                idle_seconds: 900,
                timestamp: 2010,
            })]
        );
        assert!(state.is_system_idle());

        // Remaining idle across subsequent ticks does not spam events.
        probe.set_idle_seconds(Some(905));
        assert!(state.poll_once(&probe, 2015).is_empty());
        probe.set_idle_seconds(Some(1200));
        assert!(state.poll_once(&probe, 2020).is_empty());

        // Activity resumes (2s < 900s): emits enabled = false.
        probe.set_idle_seconds(Some(2));
        let events = state.poll_once(&probe, 2025);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                enabled: false,
                idle_seconds: 2,
                timestamp: 2025,
            })]
        );
        assert!(!state.is_system_idle());

        // Repeated active ticks do not emit.
        probe.set_idle_seconds(Some(0));
        assert!(state.poll_once(&probe, 2030).is_empty());
        probe.set_idle_seconds(Some(899));
        assert!(state.poll_once(&probe, 2035).is_empty());

        // Entering idle again above threshold emits enabled = true.
        probe.set_idle_seconds(Some(905));
        let events = state.poll_once(&probe, 2040);
        assert_eq!(
            events,
            vec![EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                enabled: true,
                idle_seconds: 905,
                timestamp: 2040,
            })]
        );
    }

    #[test]
    fn none_probe_results_do_not_flap_state() {
        let mut state = EnvMonitorState::default();
        let probe = MockProbe::new(None, None);

        // Initial None probes keep default false state without emitting.
        assert!(state.poll_once(&probe, 3000).is_empty());
        assert!(!state.is_fullscreen_active());
        assert!(!state.is_system_idle());

        // Simultaneous transition of both fullscreen and system idle.
        probe.set_fullscreen(Some(true));
        probe.set_idle_seconds(Some(900));
        let events = state.poll_once(&probe, 3005);
        assert_eq!(
            events,
            vec![
                EnvMonitorEvent::DndChanged(DndChangedPayload {
                    enabled: true,
                    reason: "fullscreen_app".to_string(),
                    timestamp: 3005,
                }),
                EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                    enabled: true,
                    idle_seconds: 900,
                    timestamp: 3005,
                }),
            ]
        );

        // Transient None probes MUST NOT clear state or emit false transitions.
        probe.set_fullscreen(None);
        probe.set_idle_seconds(None);
        assert!(state.poll_once(&probe, 3010).is_empty());
        assert!(state.poll_once(&probe, 3015).is_empty());
        assert!(state.is_fullscreen_active());
        assert!(state.is_system_idle());

        // Returning same active values after None still emits nothing (no flap).
        probe.set_fullscreen(Some(true));
        probe.set_idle_seconds(Some(950));
        assert!(state.poll_once(&probe, 3020).is_empty());

        // Explicit exit transitions emit cleanly.
        probe.set_fullscreen(Some(false));
        probe.set_idle_seconds(Some(1));
        let events = state.poll_once(&probe, 3025);
        assert_eq!(
            events,
            vec![
                EnvMonitorEvent::DndChanged(DndChangedPayload {
                    enabled: false,
                    reason: "fullscreen_app".to_string(),
                    timestamp: 3025,
                }),
                EnvMonitorEvent::SystemIdle(SystemIdlePayload {
                    enabled: false,
                    idle_seconds: 1,
                    timestamp: 3025,
                }),
            ]
        );

        // None after returning to false also keeps false without flapping.
        probe.set_fullscreen(None);
        probe.set_idle_seconds(None);
        assert!(state.poll_once(&probe, 3030).is_empty());
        assert!(!state.is_fullscreen_active());
        assert!(!state.is_system_idle());
    }

    #[test]
    fn linux_xprop_and_idle_parsers_handle_valid_and_missing_outputs() {
        assert_eq!(
            parse_xprop_active_window_id("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00007\n"),
            Some(X11ActiveWindow::WindowId("0x3a00007".to_string()))
        );
        assert_eq!(
            parse_xprop_active_window_id("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0\n"),
            Some(X11ActiveWindow::NoneActive)
        );
        assert_eq!(
            parse_xprop_active_window_id("_NET_ACTIVE_WINDOW:  not found.\n"),
            None
        );

        assert_eq!(
            parse_xprop_wm_state_fullscreen(
                "_NET_WM_STATE(ATOM) = _NET_WM_STATE_FOCUSED, _NET_WM_STATE_FULLSCREEN\n"
            ),
            Some(true)
        );
        assert_eq!(
            parse_xprop_wm_state_fullscreen(
                "_NET_WM_STATE(ATOM) = _NET_WM_STATE_MAXIMIZED_VERT\n"
            ),
            Some(false)
        );
        assert_eq!(
            parse_xprop_wm_state_fullscreen("_NET_WM_STATE:  not found.\n"),
            Some(false)
        );
        assert_eq!(parse_xprop_wm_state_fullscreen(""), None);

        assert_eq!(parse_millis_to_seconds("905420\n"), Some(905));
        assert_eq!(parse_millis_to_seconds("not_a_number"), None);

        assert_eq!(parse_mutter_idle_seconds("(uint64 900500,)\n"), Some(900));
        assert_eq!(parse_mutter_idle_seconds("invalid"), None);
    }

    #[test]
    fn macos_and_windows_helper_parsers_behave_accurately() {
        let ioreg_sample = r#"
        +-o IOHIDSystem  <class IOHIDSystem, id 0x1000003c4>
            {
              "HIDIdleTime" = 915234567890
            }
        "#;
        assert_eq!(parse_macos_hid_idle_seconds(ioreg_sample), Some(915));
        assert_eq!(parse_macos_hid_idle_seconds("no match here"), None);

        assert_eq!(compute_win32_idle_seconds(10_500, 1_500), 9);
        // 32-bit tick rollover wraparound (u32::MAX - 4000 -> +6000ms = 10s elapsed)
        assert_eq!(compute_win32_idle_seconds(5_999, u32::MAX - 4_000), 10);

        assert!(!is_win32_quns_fullscreen(1));
        assert!(is_win32_quns_fullscreen(2));
        assert!(is_win32_quns_fullscreen(3));
        assert!(is_win32_quns_fullscreen(4));
        assert!(!is_win32_quns_fullscreen(5));
        assert!(!is_win32_quns_fullscreen(6));
        assert!(!is_win32_quns_fullscreen(7));
    }

    #[test]
    fn system_environment_probe_handles_current_os_safely_without_panicking() {
        let probe = SystemEnvironmentProbe::new();
        let _fullscreen = probe.is_fullscreen_app_active();
        let _idle = probe.system_idle_seconds();
    }
}
