use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, DragDropEvent, Emitter, Manager, PhysicalPosition, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};

pub mod env_monitor;
pub mod tts;
pub mod window_perch;

const MAIN_WINDOW_LABEL: &str = "main";
const SETTINGS_WINDOW_LABEL: &str = "settings";
const TRAY_ID: &str = "pet-main-tray";
const MENU_TOGGLE_VISIBILITY: &str = "toggle_visibility";
const MENU_OPEN_SETTINGS: &str = "open_settings";
const MENU_RESET_POSITION: &str = "reset_position";
const MENU_TOGGLE_CLICK_THROUGH_LOCK: &str = "toggle_click_through_lock";
const MENU_QUIT: &str = "quit";

const EDGE_SNAP_THRESHOLD_PX: i32 = 36;
const EDGE_SNAP_MARGIN_PX: i32 = 8;
const HIT_RECT_PADDING_PX: f64 = 6.0;
const WINDOW_PERCH_SNAP_DIST_LOGICAL: f64 = 90.0;
const TASKBAR_PERCH_SNAP_DIST_LOGICAL: f64 = 76.0;
const TASKBAR_PERCH_WINDOW_ID: u64 = 0;

/// Event emitted to the frontend whenever click-through lock is toggled from the system tray.
pub const EVENT_CLICK_THROUGH_LOCK_CHANGED: &str = "pet://click_through_lock_changed";
/// Event emitted when the user rapidly shakes the pet window while dragging.
pub const EVENT_WINDOW_SHAKEN: &str = "pet://window_shaken";
/// Event emitted when a native OS drag gesture finishes.
pub const EVENT_WINDOW_DRAG_ENDED: &str = "pet://window_drag_ended";
/// Event emitted when files are dropped onto the pet window.
pub const EVENT_FILES_DROPPED: &str = "pet://files_dropped";
/// Event emitted when settings are saved in the settings window.
pub const EVENT_SETTINGS_UPDATED: &str = "pet://settings_updated";
/// Event emitted when native 60Hz roaming bounces off a monitor edge.
pub const EVENT_ROAM_EDGE_HIT: &str = "pet://roam_edge_hit";
/// Event emitted when the pet perches onto or detaches from an application window.
pub const EVENT_WINDOW_PERCH_CHANGED: &str = "pet://window_perch_changed";
/// Event emitted when the user drops the pet onto the bottom, left, or right screen edge.
pub const EVENT_SCREEN_EDGE_DOCKED: &str = "pet://screen_edge_docked";
/// Event emitted during Fish Tease Mode as the cat chases or catches the user's cursor.
pub const EVENT_FISH_CHASE_STATE: &str = "pet://fish_chase_state";

/// Managed state tracking whether the user locked click-through mode via the system tray.
#[derive(Default)]
pub struct ClickThroughLockState {
    locked: Mutex<bool>,
}

impl ClickThroughLockState {
    pub fn is_locked(&self) -> Result<bool, String> {
        self.locked
            .lock()
            .map(|guard| *guard)
            .map_err(|err| format!("failed to read click-through lock state: {err}"))
    }

    pub fn toggle(&self) -> Result<bool, String> {
        let mut guard = self
            .locked
            .lock()
            .map_err(|err| format!("failed to lock click-through state: {err}"))?;
        *guard = !*guard;
        Ok(*guard)
    }

    /// When click-through lock is enabled from the tray, cursor events stay ignored
    /// regardless of transient frontend hover/panel toggles.
    pub fn effective_ignore(&self, requested_ignore: bool) -> Result<bool, String> {
        Ok(self.is_locked()? || requested_ignore)
    }
}

/// Interactive rectangle in logical window CSS coordinates reported by the frontend.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl HitRect {
    pub fn contains_point(&self, px: f64, py: f64, padding: f64) -> bool {
        if self.width <= 0.0 || self.height <= 0.0 {
            return false;
        }
        px >= self.x - padding
            && px <= self.x + self.width + padding
            && py >= self.y - padding
            && py <= self.y + self.height + padding
    }
}

/// Managed state holding the latest interactive hit-test rectangles, drag flag, and roam velocity.
pub struct OverlayInteractionState {
    rects: Mutex<Vec<HitRect>>,
    drag_active: AtomicBool,
    fish_tease_active: AtomicBool,
    roam_vx: Mutex<f64>,
    glide_generation: AtomicU64,
}

impl Default for OverlayInteractionState {
    fn default() -> Self {
        Self {
            rects: Mutex::new(Vec::new()),
            drag_active: AtomicBool::new(false),
            fish_tease_active: AtomicBool::new(false),
            roam_vx: Mutex::new(0.0),
            glide_generation: AtomicU64::new(0),
        }
    }
}

impl OverlayInteractionState {
    pub fn set_rects(&self, rects: Vec<HitRect>) {
        if let Ok(mut guard) = self.rects.lock() {
            *guard = rects;
        }
    }

    pub fn is_point_hit(&self, lx: f64, ly: f64) -> bool {
        let Ok(guard) = self.rects.lock() else {
            return true;
        };
        // If frontend hasn't reported rects yet, stay interactive so nothing deadlocks.
        if guard.is_empty() {
            return true;
        }
        guard
            .iter()
            .any(|rect| rect.contains_point(lx, ly, HIT_RECT_PADDING_PX))
    }

    pub fn set_drag_active(&self, active: bool) {
        self.drag_active.store(active, Ordering::SeqCst);
        if active {
            self.set_roam_vx(0.0);
            self.set_fish_tease_active(false);
            self.cancel_glide();
        }
    }

    pub fn is_drag_active(&self) -> bool {
        self.drag_active.load(Ordering::SeqCst)
    }

    pub fn set_fish_tease_active(&self, active: bool) {
        self.fish_tease_active.store(active, Ordering::SeqCst);
        if active {
            self.set_roam_vx(0.0);
            self.cancel_glide();
        }
    }

    pub fn is_fish_tease_active(&self) -> bool {
        self.fish_tease_active.load(Ordering::SeqCst)
    }

    pub fn next_glide_gen(&self) -> u64 {
        self.glide_generation
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1)
    }

    pub fn cancel_glide(&self) {
        self.glide_generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn current_glide_gen(&self) -> u64 {
        self.glide_generation.load(Ordering::SeqCst)
    }

    pub fn set_roam_vx(&self, vx: f64) {
        if let Ok(mut guard) = self.roam_vx.lock() {
            *guard = if vx.is_finite() {
                vx.clamp(-240.0, 240.0)
            } else {
                0.0
            };
        }
    }

    pub fn get_roam_vx(&self) -> f64 {
        self.roam_vx.lock().map(|g| *g).unwrap_or(0.0)
    }

    /// Returns the live logical bounding box of the visible cat silhouette (`rects[0]`)
    /// inside the transparent pet overlay window, with a centered fallback.
    pub fn get_cat_visual_box(&self) -> window_perch::CatVisualBox {
        if let Ok(guard) = self.rects.lock() {
            if let Some(first) = guard.first() {
                if first.width > 20.0 && first.height > 20.0 {
                    return window_perch::CatVisualBox {
                        left: first.x,
                        top: first.y,
                        width: first.width,
                        height: first.height,
                    };
                }
            }
        }
        window_perch::CatVisualBox::default()
    }
}

/// Managed state for Phase 4 Shimeji-style application window perching.
pub struct WindowPerchState {
    enabled: AtomicBool,
    active: Mutex<Option<window_perch::PerchTarget>>,
}

impl Default for WindowPerchState {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(true),
            active: Mutex::new(None),
        }
    }
}

impl WindowPerchState {
    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set_active(&self, target: Option<window_perch::PerchTarget>) {
        if let Ok(mut guard) = self.active.lock() {
            *guard = target;
        }
    }

    pub fn get_active(&self) -> Option<window_perch::PerchTarget> {
        self.active.lock().ok().and_then(|g| g.clone())
    }

    pub fn clear_active(&self) -> bool {
        if let Ok(mut guard) = self.active.lock() {
            let was_perched = guard.is_some();
            *guard = None;
            return was_perched;
        }
        false
    }
}

/// Pure horizontal shake detector for rapid left-right dragging gestures.
#[derive(Default)]
struct ShakeDetector {
    last_x: Option<i32>,
    last_dir: i32,
    reversals: Vec<Instant>,
    last_triggered: Option<Instant>,
}

impl ShakeDetector {
    /// Records a window X coordinate sample; returns `true` when a shake gesture triggers.
    fn record_x(&mut self, x: i32, now: Instant) -> bool {
        let Some(prev_x) = self.last_x else {
            self.last_x = Some(x);
            return false;
        };
        let dx = x - prev_x;
        self.last_x = Some(x);

        if dx.abs() < 14 {
            return false;
        }
        let dir = if dx > 0 { 1 } else { -1 };
        if self.last_dir != 0 && dir != self.last_dir {
            self.reversals.push(now);
            self.reversals
                .retain(|t| now.duration_since(*t) <= Duration::from_millis(750));
            if self.reversals.len() >= 4 {
                let cooldown_ok = self
                    .last_triggered
                    .map(|t| now.duration_since(t) >= Duration::from_millis(1600))
                    .unwrap_or(true);
                if cooldown_ok {
                    self.last_triggered = Some(now);
                    self.reversals.clear();
                    self.last_dir = dir;
                    return true;
                }
            }
        }
        self.last_dir = dir;
        false
    }

    fn reset(&mut self) {
        self.last_x = None;
        self.last_dir = 0;
        self.reversals.clear();
    }
}

/// Pure edge-snap calculation in physical screen coordinates.
#[allow(clippy::too_many_arguments)]
pub fn compute_edge_snap_position(
    win_x: i32,
    win_y: i32,
    win_w: i32,
    win_h: i32,
    mon_x: i32,
    mon_y: i32,
    mon_w: i32,
    mon_h: i32,
    threshold: i32,
    margin: i32,
) -> Option<(i32, i32)> {
    let mut target_x = win_x;
    let mut target_y = win_y;

    let left_edge = mon_x + margin;
    let right_edge = mon_x + mon_w - win_w - margin;
    let top_edge = mon_y + margin;
    let bottom_edge = mon_y + mon_h - win_h - margin;

    if (win_x - left_edge).abs() <= threshold {
        target_x = left_edge;
    } else if (win_x - right_edge).abs() <= threshold {
        target_x = right_edge;
    }

    if (win_y - top_edge).abs() <= threshold {
        target_y = top_edge;
    } else if (win_y - bottom_edge).abs() <= threshold {
        target_y = bottom_edge;
    }

    if target_x != win_x || target_y != win_y {
        Some((target_x, target_y))
    } else {
        None
    }
}

/// Pure clamped desktop-roaming step in physical screen coordinates.
/// Returns `(next_x, next_y, hit_left_edge, hit_right_edge)`.
#[allow(clippy::too_many_arguments)]
pub fn compute_clamped_roam_step(
    win_x: i32,
    win_y: i32,
    dx_px: i32,
    dy_px: i32,
    win_w: i32,
    win_h: i32,
    mon_x: i32,
    mon_y: i32,
    mon_w: i32,
    mon_h: i32,
    margin: i32,
) -> (i32, i32, bool, bool) {
    let min_x = mon_x + margin;
    let max_x = (mon_x + mon_w - win_w - margin).max(min_x);
    let min_y = mon_y + margin;
    let max_y = (mon_y + mon_h - win_h - margin).max(min_y);

    let raw_x = win_x + dx_px;
    let raw_y = win_y + dy_px;

    let hit_left_edge = raw_x <= min_x;
    let hit_right_edge = raw_x >= max_x;

    let next_x = raw_x.clamp(min_x, max_x);
    let next_y = raw_y.clamp(min_y, max_y);
    (next_x, next_y, hit_left_edge, hit_right_edge)
}

#[derive(Clone, Debug, Serialize)]
struct MoveWindowResult {
    moved: bool,
    x: i32,
    y: i32,
    hit_left_edge: bool,
    hit_right_edge: bool,
}

#[derive(Clone, Serialize)]
struct ClickThroughLockPayload {
    locked: bool,
}

#[derive(Clone, Serialize)]
struct FilesDroppedPayload {
    files: Vec<String>,
}

/// Enable or disable OS-level cursor event pass-through on the floating pet window.
#[tauri::command]
fn set_click_through(
    window: Window,
    lock_state: State<'_, ClickThroughLockState>,
    ignore: bool,
) -> Result<(), String> {
    let effective = lock_state.effective_ignore(ignore)?;
    window
        .set_ignore_cursor_events(effective)
        .map_err(|err| format!("set_ignore_cursor_events failed: {err}"))
}

/// Update the frontend's active interactive bounding boxes for Rust precision click-through.
#[tauri::command]
fn update_hit_rects(
    interaction_state: State<'_, OverlayInteractionState>,
    rects: Vec<HitRect>,
) -> Result<(), String> {
    interaction_state.set_rects(rects);
    Ok(())
}

/// Begin an OS-native drag of the frameless floating pet window.
#[tauri::command]
fn start_window_drag(
    app: AppHandle,
    window: Window,
    interaction_state: State<'_, OverlayInteractionState>,
    perch_state: State<'_, WindowPerchState>,
) -> Result<(), String> {
    if perch_state.clear_active() {
        let _ = app.emit(
            EVENT_WINDOW_PERCH_CHANGED,
            window_perch::WindowPerchChangedPayload {
                perched: false,
                window_title: None,
            },
        );
    }
    interaction_state.set_drag_active(true);
    let _ = window.set_ignore_cursor_events(false);
    window
        .start_dragging()
        .map_err(|err| format!("start_dragging failed: {err}"))
}

/// Snap the floating pet window to the nearest screen edge if within threshold.
#[tauri::command]
fn snap_window_to_edge(window: Window) -> Result<bool, String> {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return Ok(false);
    };
    let Ok(pos) = window.outer_position() else {
        return Ok(false);
    };
    let Ok(size) = window.outer_size() else {
        return Ok(false);
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let threshold = (EDGE_SNAP_THRESHOLD_PX as f64 * scale).round() as i32;
    let margin = (EDGE_SNAP_MARGIN_PX as f64 * scale).round() as i32;

    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    if let Some((nx, ny)) = compute_edge_snap_position(
        pos.x,
        pos.y,
        size.width as i32,
        size.height as i32,
        mon_pos.x,
        mon_pos.y,
        mon_size.width as i32,
        mon_size.height as i32,
        threshold,
        margin,
    ) {
        let _ = window.set_position(PhysicalPosition::new(nx, ny));
        return Ok(true);
    }
    Ok(false)
}

/// Move the floating pet window smoothly by `(dx, dy)` logical pixels without stealing focus.
/// Automatically clamps inside the current monitor bounds and yields if the user is dragging.
#[tauri::command]
fn move_window_by(
    window: Window,
    interaction_state: State<'_, OverlayInteractionState>,
    dx: f64,
    dy: f64,
) -> Result<MoveWindowResult, String> {
    if interaction_state.is_drag_active() {
        return Ok(MoveWindowResult {
            moved: false,
            x: 0,
            y: 0,
            hit_left_edge: false,
            hit_right_edge: false,
        });
    }

    let Ok(Some(monitor)) = window.current_monitor() else {
        return Ok(MoveWindowResult {
            moved: false,
            x: 0,
            y: 0,
            hit_left_edge: false,
            hit_right_edge: false,
        });
    };
    let Ok(pos) = window.outer_position() else {
        return Ok(MoveWindowResult {
            moved: false,
            x: 0,
            y: 0,
            hit_left_edge: false,
            hit_right_edge: false,
        });
    };
    let Ok(size) = window.outer_size() else {
        return Ok(MoveWindowResult {
            moved: false,
            x: 0,
            y: 0,
            hit_left_edge: false,
            hit_right_edge: false,
        });
    };

    let scale = window.scale_factor().unwrap_or(1.0);
    let dx_px = (dx * scale).round() as i32;
    let dy_px = (dy * scale).round() as i32;
    let margin = (EDGE_SNAP_MARGIN_PX as f64 * scale).round() as i32;

    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let (nx, ny, hit_left_edge, hit_right_edge) = compute_clamped_roam_step(
        pos.x,
        pos.y,
        dx_px,
        dy_px,
        size.width as i32,
        size.height as i32,
        mon_pos.x,
        mon_pos.y,
        mon_size.width as i32,
        mon_size.height as i32,
        margin,
    );

    let moved = nx != pos.x || ny != pos.y;
    if moved {
        let _ = window.set_position(PhysicalPosition::new(nx, ny));
    }

    Ok(MoveWindowResult {
        moved,
        x: nx,
        y: ny,
        hit_left_edge,
        hit_right_edge,
    })
}

#[derive(Clone, Serialize)]
struct RoamEdgeHitPayload {
    facing: i32,
}

/// Set the target horizontal desktop-roaming velocity (logical px/s, 0 = stopped).
/// A native 60Hz Rust loop moves the window smoothly with sub-pixel accumulation
/// and zero per-frame JS/IPC jitter.
#[tauri::command]
fn set_roam_velocity(
    interaction_state: State<'_, OverlayInteractionState>,
    vx: f64,
) -> Result<(), String> {
    if interaction_state.is_drag_active() {
        interaction_state.set_roam_vx(0.0);
    } else {
        interaction_state.set_roam_vx(vx);
    }
    Ok(())
}

/// Positions the frameless pet window relative to the left or right monitor border
/// for off-screen escape (`hidden_ratio >= 1.0`), edge peeking (`hidden_ratio ~ 0.08`),
/// or hopping back onto the desktop (`hidden_ratio == -0.35`).
/// Smoothly glides the main pet window to `(target_x, target_y)` over `duration_ms`
/// without teleporting. Any newer glide or active user drag cancels this animation cleanly.
fn glide_window_to(
    app: AppHandle,
    target_x: i32,
    target_y: i32,
    duration_ms: u64,
    sprint_curve: bool,
) {
    let interaction = app.state::<OverlayInteractionState>();
    let gen = interaction.next_glide_gen();
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let Ok(start_pos) = window.outer_position() else {
        return;
    };
    let dx = target_x - start_pos.x;
    let dy = target_y - start_pos.y;
    if duration_ms < 24 || (dx.abs() <= 2 && dy.abs() <= 2) {
        let _ = window.set_position(PhysicalPosition::new(target_x, target_y));
        return;
    }

    std::thread::spawn(move || {
        let start = Instant::now();
        let total_sec = (duration_ms as f64 / 1000.0).max(0.024);
        loop {
            std::thread::sleep(Duration::from_millis(12));
            let state = app.state::<OverlayInteractionState>();
            if state.current_glide_gen() != gen || state.is_drag_active() {
                return;
            }
            let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
                return;
            };
            let t = (start.elapsed().as_secs_f64() / total_sec).clamp(0.0, 1.0);
            let eased = if sprint_curve {
                // Immediate brisk takeoff accelerating into a sprint off-screen
                t * (0.45 + 0.55 * t)
            } else if duration_ms >= 700 {
                // Smooth gentle ease-in/out with steady cruising middle for natural walking emergence
                let smooth = t * t * (3.0 - 2.0 * t);
                0.65 * t + 0.35 * smooth
            } else {
                // Smooth easeOutCubic for docking, peeking, and short hops
                1.0 - (1.0 - t).powi(3)
            };
            let nx = start_pos.x + ((dx as f64) * eased).round() as i32;
            let ny = start_pos.y + ((dy as f64) * eased).round() as i32;
            let _ = win.set_position(PhysicalPosition::new(nx, ny));
            if t >= 1.0 {
                let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
                return;
            }
        }
    });
}

/// Executes a sequential chain of smooth window-position waypoints `(x, y, duration_ms)`
/// on a single background thread so multi-beat choreography (e.g. crouch -> spring hop -> soft landing,
/// or top-edge tuck -> brief turn pause -> drop down) runs cleanly and cancels on drag or newer glide.
fn glide_window_waypoints(app: AppHandle, waypoints: Vec<(i32, i32, u64)>) {
    if waypoints.is_empty() {
        return;
    }
    let interaction = app.state::<OverlayInteractionState>();
    let gen = interaction.next_glide_gen();
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let Ok(mut cur_pos) = window.outer_position() else {
        return;
    };

    std::thread::spawn(move || {
        for (target_x, target_y, duration_ms) in waypoints {
            let start_x = cur_pos.x;
            let start_y = cur_pos.y;
            let dx = target_x - start_x;
            let dy = target_y - start_y;

            if duration_ms < 24 {
                let state = app.state::<OverlayInteractionState>();
                if state.current_glide_gen() != gen || state.is_drag_active() {
                    return;
                }
                if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
                }
                cur_pos = PhysicalPosition::new(target_x, target_y);
                continue;
            }

            let start = Instant::now();
            let total_sec = (duration_ms as f64 / 1000.0).max(0.024);
            loop {
                std::thread::sleep(Duration::from_millis(12));
                let state = app.state::<OverlayInteractionState>();
                if state.current_glide_gen() != gen || state.is_drag_active() {
                    return;
                }
                let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
                    return;
                };
                let t = (start.elapsed().as_secs_f64() / total_sec).clamp(0.0, 1.0);
                // Smooth easeInOutSine for pause/settle, easeOutCubic for hops
                let eased = if dx == 0 && dy == 0 {
                    t
                } else {
                    1.0 - (1.0 - t).powi(3)
                };
                let nx = start_x + ((dx as f64) * eased).round() as i32;
                let ny = start_y + ((dy as f64) * eased).round() as i32;
                if dx != 0 || dy != 0 {
                    let _ = win.set_position(PhysicalPosition::new(nx, ny));
                }
                if t >= 1.0 {
                    if dx != 0 || dy != 0 {
                        let _ = win.set_position(PhysicalPosition::new(target_x, target_y));
                    }
                    cur_pos = PhysicalPosition::new(target_x, target_y);
                    break;
                }
            }
        }
    });
}

/// Returns the resolved side (`"left"` or `"right"`).
#[tauri::command]
fn move_to_screen_edge(
    app: AppHandle,
    interaction_state: State<'_, OverlayInteractionState>,
    side: String,
    hidden_ratio: f64,
    duration_ms: Option<u64>,
) -> Result<String, String> {
    interaction_state.set_roam_vx(0.0);
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return Ok("right".to_string());
    };
    let Ok(Some(monitor)) = window.current_monitor() else {
        return Ok("right".to_string());
    };
    let Ok(pos) = window.outer_position() else {
        return Ok("right".to_string());
    };
    let Ok(win_size) = window.outer_size() else {
        return Ok("right".to_string());
    };

    let scale = window.scale_factor().unwrap_or(1.0);
    let mon_pos = monitor.position();
    let mon_size = monitor.size();
    let win_w = win_size.width as f64;
    let mon_left = mon_pos.x as f64;
    let mon_right = (mon_pos.x + mon_size.width as i32) as f64;
    let center_x = pos.x as f64 + win_w * 0.5;
    let mon_mid = (mon_left + mon_right) * 0.5;

    let resolved_side = match side.as_str() {
        "left" => "left",
        "right" => "right",
        _ => {
            if center_x < mon_mid {
                "left"
            } else {
                "right"
            }
        }
    };

    // Account for the transparent horizontal padding around the centered PetCanvas
    // so the peeking cat's actual cut-edge & paws press flush against the monitor border.
    let cat_box = interaction_state.get_cat_visual_box();
    let sprite_half_logical = cat_box.width.min(cat_box.height) * 0.94 * 0.46;
    let cat_center_rel = (cat_box.left + cat_box.width * 0.5) * scale;
    let sprite_left_rel = cat_center_rel - sprite_half_logical * scale;
    let sprite_right_rel = cat_center_rel + sprite_half_logical * scale;

    let ratio = hidden_ratio.clamp(-0.6, 1.25);
    let is_escape_hide = ratio >= 0.9;
    let target_x = if is_escape_hide {
        // Full off-screen escape hide
        if resolved_side == "left" {
            (mon_left - win_w).round() as i32
        } else {
            mon_right.round() as i32
        }
    } else if ratio < 0.0 {
        // Hop cleanly back onto the visible desktop
        if resolved_side == "left" {
            (mon_left + 16.0 * scale).round() as i32
        } else {
            (mon_right - win_w - 16.0 * scale).round() as i32
        }
    } else {
        // Edge-peek: tuck proportionally by `ratio` (e.g. 0.44 = half-head peek, 0.04 = full peek flush at edge)
        let extra_tuck = (ratio - 0.04).max(0.0) * (sprite_half_logical * 1.9 * scale);
        if resolved_side == "left" {
            (mon_left - sprite_left_rel - 2.0 * scale - extra_tuck).round() as i32
        } else {
            (mon_right - sprite_right_rel + 2.0 * scale + extra_tuck).round() as i32
        }
    };

    let glide_ms = duration_ms.unwrap_or(if is_escape_hide { 620 } else { 230 });
    glide_window_to(app, target_x, pos.y, glide_ms, is_escape_hide);
    Ok(resolved_side.to_string())
}

#[derive(Clone, Debug, Serialize)]
struct FishChaseStatePayload {
    chasing: bool,
    facing: i32,
    caught: bool,
    running: bool,
}

/// Toggles Fish Tease Mode (the cat actively chases the user's desktop cursor like a dangling fish treat).
#[tauri::command]
fn set_fish_tease_mode(
    app: AppHandle,
    interaction_state: State<'_, OverlayInteractionState>,
    perch_state: State<'_, WindowPerchState>,
    enabled: bool,
) -> Result<(), String> {
    interaction_state.set_fish_tease_active(enabled);
    if enabled && perch_state.clear_active() {
        let _ = app.emit(
            EVENT_WINDOW_PERCH_CHANGED,
            window_perch::WindowPerchChangedPayload {
                perched: false,
                window_title: None,
            },
        );
    }
    if !enabled {
        let _ = app.emit(
            EVENT_FISH_CHASE_STATE,
            FishChaseStatePayload {
                chasing: false,
                facing: 1,
                caught: false,
                running: false,
            },
        );
    }
    Ok(())
}

/// Spawns a smooth 60Hz native window-roaming & Fish Tease cursor-chase thread.
fn spawn_smooth_roam_mover(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_tick = Instant::now();
        let mut accum_px: f64 = 0.0;
        let mut chase_accum_x: f64 = 0.0;
        let mut chase_accum_y: f64 = 0.0;
        let mut last_chasing = false;
        let mut last_chase_facing: i32 = 1;
        let mut last_chase_running = false;
        let mut last_cursor_pos: Option<(f64, f64)> = None;
        let mut smooth_cursor_speed: f64 = 0.0;

        loop {
            let interaction = app.state::<OverlayInteractionState>();

            if interaction.is_fish_tease_active() && !interaction.is_drag_active() {
                std::thread::sleep(Duration::from_millis(16));
                let now = Instant::now();
                let dt = now.duration_since(last_tick).as_secs_f64().clamp(0.001, 0.05);
                last_tick = now;

                let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
                    continue;
                };
                if !window.is_visible().unwrap_or(false) {
                    continue;
                }
                let Ok(cursor) = window.cursor_position() else {
                    continue;
                };
                let Ok(Some(monitor)) = window.current_monitor() else {
                    continue;
                };
                let Ok(pos) = window.outer_position() else {
                    continue;
                };

                let scale = window.scale_factor().unwrap_or(1.0);
                if let Some((prev_cx, prev_cy)) = last_cursor_pos {
                    let inst_speed = ((cursor.x - prev_cx).hypot(cursor.y - prev_cy) / scale) / dt;
                    smooth_cursor_speed =
                        smooth_cursor_speed * 0.78 + inst_speed.min(1800.0) * 0.22;
                }
                last_cursor_pos = Some((cursor.x, cursor.y));

                let lx = (cursor.x - pos.x as f64) / scale;
                let ly = (cursor.y - pos.y as f64) / scale;
                // Pause chasing when cursor is over the dock or exit pill so the user can effortlessly click to stop
                let over_ui = interaction.is_point_hit(lx, ly);
                let cat_box = interaction.get_cat_visual_box();
                let cat_cx = pos.x as f64 + (cat_box.left + cat_box.width * 0.5) * scale;
                let cat_cy = pos.y as f64 + (cat_box.top + cat_box.height * 0.5) * scale;
                let dx = cursor.x - cat_cx;
                let dy = cursor.y - cat_cy;
                let dist = dx.hypot(dy);
                let stop_radius = 96.0 * scale;

                if !over_ui && dist > stop_radius {
                    let facing = if dx >= 0.0 { 1 } else { -1 };
                    let dist_logical = (dist - stop_radius) / scale;
                    // Stay in brisk 4-beat walk for gentle/medium teasing; break into fast gallop only when far or whisked quickly
                    let running = if last_chase_running {
                        !(dist_logical < 185.0 && smooth_cursor_speed < 320.0)
                    } else {
                        dist_logical >= 260.0 || smooth_cursor_speed >= 480.0
                    };
                    let speed_px_per_sec = if running {
                        let run_factor = (dist_logical / 240.0).clamp(0.76, 1.0);
                        430.0 * scale * run_factor
                    } else {
                        let walk_factor = (dist_logical / 190.0).clamp(0.62, 1.0);
                        215.0 * scale * walk_factor
                    };
                    chase_accum_x += (dx / dist) * speed_px_per_sec * dt;
                    chase_accum_y += (dy / dist) * speed_px_per_sec * dt;
                    let step_x = chase_accum_x.trunc() as i32;
                    let step_y = chase_accum_y.trunc() as i32;
                    chase_accum_x -= step_x as f64;
                    chase_accum_y -= step_y as f64;

                    let work = monitor.work_area();
                    let min_x = work.position.x - (cat_box.left * scale).round() as i32;
                    let max_x = work.position.x + work.size.width as i32
                        - ((cat_box.left + cat_box.width) * scale).round() as i32;
                    let min_y = work.position.y - (cat_box.top * scale).round() as i32;
                    let max_y = work.position.y + work.size.height as i32
                        - ((cat_box.top + cat_box.height) * scale).round() as i32;

                    let nx = (pos.x + step_x).clamp(min_x, max_x.max(min_x));
                    let ny = (pos.y + step_y).clamp(min_y, max_y.max(min_y));
                    if nx != pos.x || ny != pos.y {
                        let _ = window.set_position(PhysicalPosition::new(nx, ny));
                    }

                    if !last_chasing || last_chase_facing != facing || last_chase_running != running
                    {
                        last_chasing = true;
                        last_chase_facing = facing;
                        last_chase_running = running;
                        let _ = app.emit(
                            EVENT_FISH_CHASE_STATE,
                            FishChaseStatePayload {
                                chasing: true,
                                facing,
                                caught: false,
                                running,
                            },
                        );
                    }
                } else {
                    chase_accum_x = 0.0;
                    chase_accum_y = 0.0;
                    // Keep the cat tantalizingly just out of reach (never auto-catches)
                    if last_chasing {
                        last_chasing = false;
                        last_chase_running = false;
                        let _ = app.emit(
                            EVENT_FISH_CHASE_STATE,
                            FishChaseStatePayload {
                                chasing: false,
                                facing: last_chase_facing,
                                caught: false,
                                running: false,
                            },
                        );
                    }
                }
                continue;
            } else if last_chasing {
                last_chasing = false;
                last_chase_running = false;
                last_cursor_pos = None;
                smooth_cursor_speed = 0.0;
                chase_accum_x = 0.0;
                chase_accum_y = 0.0;
                let _ = app.emit(
                    EVENT_FISH_CHASE_STATE,
                    FishChaseStatePayload {
                        chasing: false,
                        facing: last_chase_facing,
                        caught: false,
                        running: false,
                    },
                );
            } else {
                last_cursor_pos = None;
                smooth_cursor_speed = 0.0;
            }

            let vx = interaction.get_roam_vx();

            if vx.abs() < 0.1 || interaction.is_drag_active() {
                accum_px = 0.0;
                std::thread::sleep(Duration::from_millis(32));
                last_tick = Instant::now();
                continue;
            }

            std::thread::sleep(Duration::from_millis(16));
            let now = Instant::now();
            let dt = now.duration_since(last_tick).as_secs_f64().clamp(0.001, 0.05);
            last_tick = now;

            let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }
            let Ok(Some(monitor)) = window.current_monitor() else {
                continue;
            };
            let Ok(pos) = window.outer_position() else {
                continue;
            };
            let Ok(size) = window.outer_size() else {
                continue;
            };

            let scale = window.scale_factor().unwrap_or(1.0);
            accum_px += vx * scale * dt;
            let step_px = accum_px.trunc() as i32;
            if step_px == 0 {
                continue;
            }
            accum_px -= step_px as f64;

            let margin = (EDGE_SNAP_MARGIN_PX as f64 * scale).round() as i32;
            let mon_pos = monitor.position();
            let mon_size = monitor.size();

            let (nx, ny, hit_left, hit_right) = compute_clamped_roam_step(
                pos.x,
                pos.y,
                step_px,
                0,
                size.width as i32,
                size.height as i32,
                mon_pos.x,
                mon_pos.y,
                mon_size.width as i32,
                mon_size.height as i32,
                margin,
            );

            if nx != pos.x || ny != pos.y {
                let _ = window.set_position(PhysicalPosition::new(nx, ny));
            }

            if (hit_left && vx < 0.0) || (hit_right && vx > 0.0) {
                let flipped = -vx;
                interaction.set_roam_vx(flipped);
                accum_px = 0.0;
                let facing = if flipped > 0.0 { 1 } else { -1 };
                let _ = app.emit(EVENT_ROAM_EDGE_HIT, RoamEdgeHitPayload { facing });
            }
        }
    });
}

fn try_snap_perch_to_nearby_window(
    app: &AppHandle,
    window: &WebviewWindow,
    perch_state: &WindowPerchState,
    interaction: &OverlayInteractionState,
) -> Option<window_perch::WindowPerchChangedPayload> {
    if !perch_state.is_enabled() {
        return None;
    }
    let Ok(Some(monitor)) = window.current_monitor() else {
        return None;
    };
    let Ok(pos) = window.outer_position() else {
        return None;
    };
    let Ok(size) = window.outer_size() else {
        return None;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let max_snap_px = (WINDOW_PERCH_SNAP_DIST_LOGICAL * scale).round() as i32;
    let mon_pos = monitor.position();
    let mon_size = monitor.size();
    let cat_box = interaction.get_cat_visual_box();

    // Priority 0: Top of screen -> upside-down peeking ("屏幕顶边倒挂暗中观察")
    let work_area = monitor.work_area();
    let work_top = work_area.position.y;
    let work_bottom = work_area.position.y + work_area.size.height as i32;
    let mon_left = mon_pos.x;
    let mon_right = mon_pos.x + mon_size.width as i32;
    let cat_left_px = (cat_box.left * scale).round() as i32;
    let cat_w_px = (cat_box.width * scale).round().max(40.0) as i32;
    let cat_top_px = (cat_box.top * scale).round() as i32;
    let cat_h_px = (cat_box.height * scale).round().max(40.0) as i32;
    let corner_pad_px = (12.0 * scale).round() as i32;
    let safe_min_x = mon_left - cat_left_px + corner_pad_px;
    let safe_max_x = (mon_right - (cat_left_px + cat_w_px) - corner_pad_px).max(safe_min_x);
    let safe_x = pos.x.clamp(safe_min_x, safe_max_x);
    let safe_min_y = work_top - cat_top_px + corner_pad_px;
    let safe_max_y = (work_bottom - (cat_top_px + cat_h_px) - corner_pad_px).max(safe_min_y);
    let safe_y = pos.y.clamp(safe_min_y, safe_max_y);
    let top_snap_px = (26.0 * scale).round() as i32;
    if pos.y <= work_top + top_snap_px {
        // Align the clinging top paws of peek_top.webp (y=0 inside the cat sprite) flush with work_top
        let sprite_top_rel = cat_top_px + ((cat_h_px as f64) * 0.04).round() as i32;
        let top_y = work_top - sprite_top_rel;
        let target = window_perch::PerchTarget {
            window_id: TASKBAR_PERCH_WINDOW_ID,
            window_title: "顶屏边".to_string(),
            perch_x: safe_x,
            perch_y: top_y,
            offset_x: 0,
        };
        interaction.set_roam_vx(0.0);
        glide_window_to(app.clone(), target.perch_x, target.perch_y, 220, false);
        perch_state.set_active(Some(target));
        let _ = app.emit(
            EVENT_SCREEN_EDGE_DOCKED,
            serde_json::json!({ "edge": "top" }),
        );
        return Some(window_perch::WindowPerchChangedPayload {
            perched: false,
            window_title: None,
        });
    }

    // Priority 1: Bottom of screen (2-tier: normal bottom -> cozy perch; pushed past eye level -> bottom peek!)
    let paw_bottom_y = pos.y + cat_top_px + cat_h_px;
    let cat_eye_y = pos.y + cat_top_px + ((cat_h_px as f64) * 0.44).round() as i32;
    let edge_snap_px = (TASKBAR_PERCH_SNAP_DIST_LOGICAL * scale).round() as i32;
    if cat_eye_y >= work_bottom - (10.0 * scale).round() as i32 {
        // Deep bottom drag past eye level -> 180-deg bottom-edge peek ("底边暗中观察")
        let peek_bottom_rel = cat_top_px + ((cat_h_px as f64) * 0.96).round() as i32;
        let peek_y = work_bottom - peek_bottom_rel;
        let target = window_perch::PerchTarget {
            window_id: TASKBAR_PERCH_WINDOW_ID,
            window_title: "底边探头".to_string(),
            perch_x: safe_x,
            perch_y: peek_y,
            offset_x: 0,
        };
        interaction.set_roam_vx(0.0);
        glide_window_to(app.clone(), target.perch_x, target.perch_y, 210, false);
        perch_state.set_active(Some(target));
        let _ = app.emit(
            EVENT_SCREEN_EDGE_DOCKED,
            serde_json::json!({ "edge": "bottom_peek" }),
        );
        return Some(window_perch::WindowPerchChangedPayload {
            perched: false,
            window_title: None,
        });
    }
    if (paw_bottom_y - work_bottom).abs() <= edge_snap_px || paw_bottom_y > work_bottom {
        // Align the cat's belly/hind-paw resting line (~85% down the perch sprite) right onto the bottom edge
        // so the belly sits snugly on the rim while the two front paws drape naturally over it
        let clinging_paw_y = cat_top_px + ((cat_h_px as f64) * 0.85).round() as i32;
        let max_y = mon_pos.y + mon_size.height as i32 - (cat_top_px + (32.0 * scale).round() as i32);
        let perch_y = (work_bottom - clinging_paw_y).clamp(mon_pos.y, max_y.max(mon_pos.y));
        let target = window_perch::PerchTarget {
            window_id: TASKBAR_PERCH_WINDOW_ID,
            window_title: "屏幕底部".to_string(),
            perch_x: safe_x,
            perch_y,
            offset_x: 0,
        };
        interaction.set_roam_vx(0.0);
        glide_window_to(app.clone(), target.perch_x, target.perch_y, 210, false);
        let payload = window_perch::WindowPerchChangedPayload {
            perched: true,
            window_title: Some(target.window_title.clone()),
        };
        perch_state.set_active(Some(target));
        let _ = app.emit(EVENT_WINDOW_PERCH_CHANGED, payload.clone());
        let _ = app.emit(
            EVENT_SCREEN_EDGE_DOCKED,
            serde_json::json!({ "edge": "bottom" }),
        );
        return Some(payload);
    }

    // Priority 2: Left or right screen edge -> side-edge peeking
    let cat_screen_left = pos.x + cat_left_px;
    let cat_screen_right = cat_screen_left + cat_w_px;
    let side_edge: Option<&str> = if (cat_screen_left - mon_left).abs() <= edge_snap_px
        || cat_screen_left < mon_left
    {
        Some("left")
    } else if (mon_right - cat_screen_right).abs() <= edge_snap_px
        || cat_screen_right > mon_right
    {
        Some("right")
    } else {
        None
    };
    if let Some(edge) = side_edge {
        let sprite_half_logical = cat_box.width.min(cat_box.height) * 0.94 * 0.46;
        let cat_center_rel = (cat_box.left + cat_box.width * 0.5) * scale;
        let sprite_left_rel = cat_center_rel - sprite_half_logical * scale;
        let sprite_right_rel = cat_center_rel + sprite_half_logical * scale;
        let tucked_x = if edge == "left" {
            ((mon_left as f64) - sprite_left_rel - 2.0 * scale).round() as i32
        } else {
            ((mon_right as f64) - sprite_right_rel + 2.0 * scale).round() as i32
        };
        let target = window_perch::PerchTarget {
            window_id: TASKBAR_PERCH_WINDOW_ID,
            window_title: if edge == "left" {
                "左屏边".to_string()
            } else {
                "右屏边".to_string()
            },
            perch_x: tucked_x,
            perch_y: safe_y,
            offset_x: 0,
        };
        interaction.set_roam_vx(0.0);
        glide_window_to(app.clone(), target.perch_x, target.perch_y, 210, false);
        perch_state.set_active(Some(target));
        let _ = app.emit(
            EVENT_SCREEN_EDGE_DOCKED,
            serde_json::json!({ "edge": edge }),
        );
        return Some(window_perch::WindowPerchChangedPayload {
            perched: false,
            window_title: None,
        });
    }

    // Priority 3: Visible non-occluded app window top rim (90px snap radius)
    let windows = window_perch::list_visible_app_windows(std::process::id());
    let target = window_perch::find_best_perch_target(
        pos.x,
        pos.y,
        size.width as i32,
        size.height as i32,
        cat_box,
        mon_pos.x,
        mon_pos.y,
        mon_size.width as i32,
        mon_size.height as i32,
        scale,
        &windows,
        max_snap_px,
    )?;

    interaction.set_roam_vx(0.0);
    glide_window_to(app.clone(), target.perch_x, target.perch_y, 210, false);
    let payload = window_perch::WindowPerchChangedPayload {
        perched: true,
        window_title: Some(target.window_title.clone()),
    };
    perch_state.set_active(Some(target));
    let _ = app.emit(EVENT_WINDOW_PERCH_CHANGED, payload.clone());
    Some(payload)
}

/// Enable or disable Phase 4 Shimeji-style window perching.
#[tauri::command]
fn set_window_perch_enabled(
    app: AppHandle,
    perch_state: State<'_, WindowPerchState>,
    enabled: bool,
) -> Result<(), String> {
    perch_state.set_enabled(enabled);
    if !enabled && perch_state.clear_active() {
        let _ = app.emit(
            EVENT_WINDOW_PERCH_CHANGED,
            window_perch::WindowPerchChangedPayload {
                perched: false,
                window_title: None,
            },
        );
    }
    Ok(())
}

/// Detach the pet from any currently perched application window or bottom-edge dock.
#[tauri::command]
fn detach_window_perch(
    app: AppHandle,
    perch_state: State<'_, WindowPerchState>,
) -> Result<(), String> {
    let active_title = perch_state.get_active().and_then(|t| {
        if t.window_id == TASKBAR_PERCH_WINDOW_ID {
            Some(t.window_title)
        } else {
            None
        }
    });
    if perch_state.clear_active() {
        if let Some(title) = active_title {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                if let Ok(pos) = window.outer_position() {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let work_top = window
                        .current_monitor()
                        .ok()
                        .flatten()
                        .map(|m| m.work_area().position.y)
                        .unwrap_or(0);
                    if title == "屏幕底部" {
                        let lift_px = (72.0 * scale).round() as i32;
                        glide_window_to(app.clone(), pos.x, (pos.y - lift_px).max(work_top), 220, false);
                    } else if title == "底边探头" {
                        // 1) Quick crouch behind bottom rim (110ms)
                        // 2) Spring upward into a lively kitty hop (230ms, pose switches to sitting at 110ms)
                        // 3) Soft cushion landing onto desktop (140ms)
                        let crouch_y = pos.y + (22.0 * scale).round() as i32;
                        let apex_y = (pos.y - (136.0 * scale).round() as i32).max(work_top);
                        let land_y = (pos.y - (96.0 * scale).round() as i32).max(work_top);
                        glide_window_waypoints(
                            app.clone(),
                            vec![
                                (pos.x, crouch_y, 110),
                                (pos.x, apex_y, 230),
                                (pos.x, land_y, 140),
                            ],
                        );
                    } else if title == "顶屏边" {
                        // 1) Tuck upside-down head back behind top monitor rim (200ms)
                        // 2) Brief turn-around pause hidden above rim (130ms)
                        // 3) Hop down in upright sitting pose with soft landing bounce (240ms + 130ms)
                        let tucked_y = pos.y - (124.0 * scale).round() as i32;
                        let overshoot_y = work_top + (34.0 * scale).round() as i32;
                        let settle_y = work_top + (18.0 * scale).round() as i32;
                        glide_window_waypoints(
                            app.clone(),
                            vec![
                                (pos.x, tucked_y, 200),
                                (pos.x, tucked_y, 130),
                                (pos.x, overshoot_y, 240),
                                (pos.x, settle_y, 130),
                            ],
                        );
                    }
                }
            }
        }
        let _ = app.emit(
            EVENT_WINDOW_PERCH_CHANGED,
            window_perch::WindowPerchChangedPayload {
                perched: false,
                window_title: None,
            },
        );
    }
    Ok(())
}

/// Attempt to perch the pet onto the closest eligible OS application window edge.
#[tauri::command]
fn try_perch_on_nearby_window(
    app: AppHandle,
    perch_state: State<'_, WindowPerchState>,
    interaction_state: State<'_, OverlayInteractionState>,
) -> Result<window_perch::WindowPerchChangedPayload, String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if let Some(payload) =
            try_snap_perch_to_nearby_window(&app, &window, &perch_state, &interaction_state)
        {
            return Ok(payload);
        }
    }
    Ok(window_perch::WindowPerchChangedPayload {
        perched: false,
        window_title: None,
    })
}

/// Lightweight 200ms tracker that keeps a perched pet anchored to its target
/// window when the user moves/resizes it, and gracefully detaches if closed/minimized.
fn spawn_window_perch_tracker(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(200));

        let perch_state = app.state::<WindowPerchState>();
        let Some(active) = perch_state.get_active() else {
            continue;
        };
        if active.window_id == TASKBAR_PERCH_WINDOW_ID {
            continue;
        }
        let interaction = app.state::<OverlayInteractionState>();
        if interaction.is_drag_active() || !perch_state.is_enabled() {
            continue;
        }
        let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            continue;
        };
        if !window.is_visible().unwrap_or(false) {
            continue;
        }
        let Ok(Some(monitor)) = window.current_monitor() else {
            continue;
        };
        let Ok(size) = window.outer_size() else {
            continue;
        };
        let Ok(cur_pos) = window.outer_position() else {
            continue;
        };
        let scale = window.scale_factor().unwrap_or(1.0);
        let mon_pos = monitor.position();
        let mon_size = monitor.size();

        let windows = window_perch::list_visible_app_windows(std::process::id());
        let cat_box = interaction.get_cat_visual_box();
        match window_perch::compute_perch_follow_position(
            active.window_id,
            active.offset_x,
            size.width as i32,
            size.height as i32,
            cat_box,
            mon_pos.x,
            mon_pos.y,
            mon_size.width as i32,
            mon_size.height as i32,
            scale,
            &windows,
        ) {
            Some((nx, ny)) => {
                if nx != cur_pos.x || ny != cur_pos.y {
                    let _ = window.set_position(PhysicalPosition::new(nx, ny));
                }
            }
            None => {
                if perch_state.clear_active() {
                    let _ = app.emit(
                        EVENT_WINDOW_PERCH_CHANGED,
                        window_perch::WindowPerchChangedPayload {
                            perched: false,
                            window_title: None,
                        },
                    );
                }
            }
        }
    });
}

/// Toggle whether the floating pet window can take OS keyboard focus.
///
/// Kept `false` by default (Windows `WS_EX_NOACTIVATE`) so hovering or clicking
/// the desktop pet never steals focus from the user's active browser/IDE/game.
/// Temporarily set to `true` only while the inline quick-chat input is open.
#[tauri::command]
fn set_window_focusable(window: Window, focusable: bool) -> Result<(), String> {
    window
        .set_focusable(focusable)
        .map_err(|err| format!("set_focusable failed: {err}"))?;
    if focusable {
        let _ = window.set_focus();
    }
    Ok(())
}

/// Toggle whether the floating pet window stays pinned above other windows.
#[tauri::command]
fn set_always_on_top(window: Window, always_on_top: bool) -> Result<(), String> {
    window
        .set_always_on_top(always_on_top)
        .map_err(|err| format!("set_always_on_top failed: {err}"))
}

/// Open or focus the independent Settings & Debug window so the main pet overlay stays compact.
///
/// MUST be `async fn`: on Windows, calling `WebviewWindowBuilder::build()` inside a synchronous
/// `#[tauri::command]` blocks the WebView2 UI thread and causes a permanent deadlock.
#[tauri::command]
async fn open_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }

    WebviewWindowBuilder::new(
        &app,
        SETTINGS_WINDOW_LABEL,
        WebviewUrl::App("index.html?window=settings".into()),
    )
    .title("AI 桌面宠物 · 设置")
    .inner_size(520.0, 520.0)
    .min_inner_size(460.0, 440.0)
    .resizable(true)
    .decorations(true)
    .transparent(false)
    .always_on_top(false)
    .skip_taskbar(false)
    .center()
    .build()
    .map_err(|err| format!("创建设置窗口失败: {err}"))?;

    Ok(())
}

/// Close the independent Settings window if open.
#[tauri::command]
async fn close_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window(SETTINGS_WINDOW_LABEL) {
        let _ = win.close();
    }
    Ok(())
}

/// Notify all windows (especially `main`) that settings in localStorage were updated.
#[tauri::command]
fn broadcast_settings_updated(app: AppHandle) -> Result<(), String> {
    app.emit(EVENT_SETTINGS_UPDATED, ())
        .map_err(|err| format!("broadcast settings failed: {err}"))
}

fn snap_webview_window_to_edge(window: &WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let threshold = (EDGE_SNAP_THRESHOLD_PX as f64 * scale).round() as i32;
    let margin = (EDGE_SNAP_MARGIN_PX as f64 * scale).round() as i32;

    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    if let Some((nx, ny)) = compute_edge_snap_position(
        pos.x,
        pos.y,
        size.width as i32,
        size.height as i32,
        mon_pos.x,
        mon_pos.y,
        mon_size.width as i32,
        mon_size.height as i32,
        threshold,
        margin,
    ) {
        let _ = window.set_position(PhysicalPosition::new(nx, ny));
    }
}

fn reset_main_window_position(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        let win_size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(280, 310));
        let scale = window.scale_factor().unwrap_or(1.0);
        let margin = (32.0 * scale).round() as i32;
        let x = mon_pos.x + mon_size.width as i32 - win_size.width as i32 - margin;
        let y = mon_pos.y + mon_size.height as i32 - win_size.height as i32 - (margin * 2);
        let _ = window.set_position(PhysicalPosition::new(x.max(mon_pos.x), y.max(mon_pos.y)));
    }
    let _ = window.show();
}

fn toggle_main_window_visibility(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(true);
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
        }
    }
}

/// Spawns a lightweight 30ms OS-cursor poller for:
/// 1. Precision transparent-area click-through (no deadlock when cursor re-enters pet).
/// 2. Shake-to-dizzy detection & drag-end edge-snapping during native OS window drags.
fn spawn_overlay_interaction_poller(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_ignore: Option<bool> = None;
        let mut last_win_pos: Option<(i32, i32)> = None;
        let mut last_move_time: Option<Instant> = None;
        let mut drag_moved = false;
        let mut shake = ShakeDetector::default();

        loop {
            std::thread::sleep(Duration::from_millis(30));

            let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
                continue;
            };
            if !window.is_visible().unwrap_or(false) {
                continue;
            }

            let lock_state = app.state::<ClickThroughLockState>();
            let locked = lock_state.is_locked().unwrap_or(false);
            let interaction = app.state::<OverlayInteractionState>();

            // Track window position ONLY while a user-initiated drag is active
            if let Ok(pos) = window.outer_position() {
                let now = Instant::now();
                let current_xy = (pos.x, pos.y);
                let moved = last_win_pos.map(|prev| prev != current_xy).unwrap_or(false);
                last_win_pos = Some(current_xy);

                if interaction.is_drag_active() {
                    if moved {
                        drag_moved = true;
                        last_move_time = Some(now);
                        if shake.record_x(pos.x, now) {
                            let _ = app.emit(EVENT_WINDOW_SHAKEN, ());
                        }
                    } else if drag_moved {
                        if let Some(t) = last_move_time {
                            if now.duration_since(t) >= Duration::from_millis(190) {
                                drag_moved = false;
                                interaction.set_drag_active(false);
                                last_move_time = None;
                                shake.reset();
                                let perch_state = app.state::<WindowPerchState>();
                                let docked = try_snap_perch_to_nearby_window(
                                    &app,
                                    &window,
                                    &perch_state,
                                    &interaction,
                                )
                                .is_some();
                                if !docked {
                                    snap_webview_window_to_edge(&window);
                                }
                                let _ = app.emit(
                                    EVENT_WINDOW_DRAG_ENDED,
                                    serde_json::json!({ "docked": docked }),
                                );
                            }
                        }
                    } else if last_move_time.is_none() {
                        last_move_time = Some(now);
                    } else if let Some(t) = last_move_time {
                        if now.duration_since(t) >= Duration::from_millis(350) {
                            interaction.set_drag_active(false);
                            last_move_time = None;
                            shake.reset();
                            let _ = app.emit(
                                EVENT_WINDOW_DRAG_ENDED,
                                serde_json::json!({ "docked": false }),
                            );
                        }
                    }
                }
            }

            // Precision click-through: compare OS cursor against logical HitRects.
            // Default to `true` (pass-through) on query error so other apps are never blocked.
            let desired_ignore = if locked {
                true
            } else if interaction.is_drag_active() {
                false
            } else if let (Ok(cursor), Ok(win_pos)) =
                (window.cursor_position(), window.outer_position())
            {
                let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
                let lx = (cursor.x - f64::from(win_pos.x)) / scale;
                let ly = (cursor.y - f64::from(win_pos.y)) / scale;
                !interaction.is_point_hit(lx, ly)
            } else {
                true
            };

            if last_ignore != Some(desired_ignore)
                && window.set_ignore_cursor_events(desired_ignore).is_ok()
            {
                last_ignore = Some(desired_ignore);
            }
        }
    });
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let toggle_visibility_item =
        MenuItem::with_id(app, MENU_TOGGLE_VISIBILITY, "显示 / 隐藏桌宠", true, None::<&str>)?;
    let open_settings_item =
        MenuItem::with_id(app, MENU_OPEN_SETTINGS, "打开设置与调试", true, None::<&str>)?;
    let reset_position_item =
        MenuItem::with_id(app, MENU_RESET_POSITION, "重置桌宠位置", true, None::<&str>)?;
    let click_through_lock_item = CheckMenuItem::with_id(
        app,
        MENU_TOGGLE_CLICK_THROUGH_LOCK,
        "锁定鼠标穿透",
        true,
        false,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "退出", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_visibility_item,
            &open_settings_item,
            &reset_position_item,
            &click_through_lock_item,
            &separator,
            &quit_item,
        ],
    )?;

    let lock_menu_item = click_through_lock_item.clone();

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("AI 桌面宠物")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_TOGGLE_VISIBILITY => {
                toggle_main_window_visibility(app);
            }
            MENU_OPEN_SETTINGS => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = open_settings_window(handle).await;
                });
            }
            MENU_RESET_POSITION => {
                reset_main_window_position(app);
            }
            MENU_TOGGLE_CLICK_THROUGH_LOCK => {
                let state = app.state::<ClickThroughLockState>();
                if let Ok(locked) = state.toggle() {
                    let _ = lock_menu_item.set_checked(locked);
                    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                        let _ = window.set_ignore_cursor_events(locked);
                    }
                    let _ = app.emit(
                        EVENT_CLICK_THROUGH_LOCK_CHANGED,
                        ClickThroughLockPayload { locked },
                    );
                }
            }
            MENU_QUIT => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window_visibility(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }

    tray_builder.build(app)?;
    Ok(())
}

fn normalize_chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/chat/completions")
    }
}

/// Perform an OpenAI-compatible chat completion natively from Rust to avoid
/// WebView CORS restrictions against third-party LLM endpoints.
#[tauri::command]
async fn llm_chat_completion(
    base_url: String,
    api_key: String,
    model: String,
    system_prompt: String,
    user_text: String,
) -> Result<String, String> {
    let endpoint = normalize_chat_completions_url(&base_url);
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
        return Err("Base URL 必须以 http:// 或 https:// 开头".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|err| format!("创建 HTTP 客户端失败: {err}"))?;

    let payload = serde_json::json!({
        "model": model.trim(),
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_text }
        ],
        "stream": false
    });

    let response = client
        .post(&endpoint)
        .header("Authorization", format!("Bearer {}", api_key.trim()))
        .header("Content-Type", "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|err| format!("网络请求失败 ({endpoint}): {err}"))?;

    let status = response.status();
    let body_text = response
        .text()
        .await
        .map_err(|err| format!("读取响应失败: {err}"))?;

    if !status.is_success() {
        let preview: String = body_text.chars().take(180).collect();
        return Err(format!("HTTP {} - {}", status.as_u16(), preview));
    }

    let parsed: serde_json::Value = serde_json::from_str(&body_text)
        .map_err(|err| format!("解析模型 JSON 失败: {err}"))?;

    let content = parsed
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "模型返回内容为空，请检查模型名称与接口格式".to_string())?;

    Ok(content)
}

#[tauri::command]
async fn tts_edge_synthesize(
    text: String,
    voice: String,
    rate: f32,
    pitch: f32,
) -> Result<tts::TtsAudioResult, String> {
    tts::synthesize_edge_tts(text, voice, rate, pitch).await
}

#[tauri::command]
async fn tts_openai_synthesize(
    base_url: String,
    api_key: String,
    model: String,
    voice: String,
    text: String,
    speed: f32,
) -> Result<tts::TtsAudioResult, String> {
    tts::synthesize_openai_tts(base_url, api_key, model, voice, text, speed).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ClickThroughLockState::default())
        .manage(OverlayInteractionState::default())
        .manage(WindowPerchState::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            setup_tray(app)?;
            env_monitor::spawn_env_monitor(app.handle().clone());
            spawn_overlay_interaction_poller(app.handle().clone());
            spawn_smooth_roam_mover(app.handle().clone());
            spawn_window_perch_tracker(app.handle().clone());

            // Forward native OS file drops on the pet window to the frontend
            // and keep the floating pet non-focus-stealing (WS_EX_NOACTIVATE on Windows) by default.
            if let Some(main_win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = main_win.set_focusable(false);
                let handle = app.handle().clone();
                main_win.on_window_event(move |event| {
                    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                        let files: Vec<String> = paths
                            .iter()
                            .filter_map(|p| {
                                p.file_name()
                                    .and_then(|n| n.to_str())
                                    .map(|s| s.to_string())
                            })
                            .collect();
                        if !files.is_empty() {
                            let _ = handle.emit(EVENT_FILES_DROPPED, FilesDroppedPayload { files });
                        }
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            update_hit_rects,
            start_window_drag,
            snap_window_to_edge,
            move_window_by,
            set_roam_velocity,
            move_to_screen_edge,
            set_fish_tease_mode,
            set_window_perch_enabled,
            detach_window_perch,
            try_perch_on_nearby_window,
            set_window_focusable,
            set_always_on_top,
            open_settings_window,
            close_settings_window,
            quit_app,
            broadcast_settings_updated,
            llm_chat_completion,
            tts_edge_synthesize,
            tts_openai_synthesize,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AI Desktop Pet Tauri application");
}

/// Gracefully exits the entire desktop pet application (invoked from Settings window).
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::{
        compute_clamped_roam_step, compute_edge_snap_position, normalize_chat_completions_url,
        ClickThroughLockState, HitRect, OverlayInteractionState, ShakeDetector,
    };

    #[test]
    fn normalize_chat_completions_url_avoids_duplicate_suffix() {
        assert_eq!(
            normalize_chat_completions_url("https://api.openai.com/v1"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_url("https://api.deepseek.com/v1/"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_completions_url("https://api.deepseek.com/v1/chat/completions"),
            "https://api.deepseek.com/v1/chat/completions"
        );
    }

    #[test]
    fn click_through_lock_defaults_to_unlocked() {
        let state = ClickThroughLockState::default();
        assert!(!state.is_locked().unwrap());
        assert!(!state.effective_ignore(false).unwrap());
        assert!(state.effective_ignore(true).unwrap());
    }

    #[test]
    fn click_through_lock_toggle_forces_ignore_when_locked() {
        let state = ClickThroughLockState::default();

        assert!(state.toggle().unwrap());
        assert!(state.is_locked().unwrap());
        assert!(state.effective_ignore(false).unwrap());
        assert!(state.effective_ignore(true).unwrap());

        assert!(!state.toggle().unwrap());
        assert!(!state.is_locked().unwrap());
        assert!(!state.effective_ignore(false).unwrap());
        assert!(state.effective_ignore(true).unwrap());
    }

    #[test]
    fn hit_rects_allow_transparent_margin_pass_through() {
        let state = OverlayInteractionState::default();
        // Before frontend reports rects, stays interactive
        assert!(state.is_point_hit(10.0, 10.0));

        state.set_rects(vec![HitRect {
            x: 60.0,
            y: 80.0,
            width: 140.0,
            height: 150.0,
        }]);
        assert!(state.is_point_hit(120.0, 140.0));
        assert!(!state.is_point_hit(10.0, 10.0));
        assert!(!state.is_point_hit(250.0, 290.0));
    }

    #[test]
    fn edge_snap_snaps_near_screen_borders_only() {
        // Near left & top edge -> snaps cleanly
        assert_eq!(
            compute_edge_snap_position(20, 24, 280, 310, 0, 0, 1920, 1080, 36, 8),
            Some((8, 8))
        );
        // Near right edge -> snaps to right margin
        assert_eq!(
            compute_edge_snap_position(1620, 400, 280, 310, 0, 0, 1920, 1080, 36, 8),
            Some((1632, 400))
        );
        // Center of screen -> no snap
        assert_eq!(
            compute_edge_snap_position(700, 400, 280, 310, 0, 0, 1920, 1080, 36, 8),
            None
        );
    }

    #[test]
    fn roam_step_clamps_within_monitor_and_reports_edges() {
        // Normal middle-of-screen movement
        assert_eq!(
            compute_clamped_roam_step(500, 600, 12, 0, 340, 400, 0, 0, 1920, 1080, 8),
            (512, 600, false, false)
        );
        // Hitting left edge clamps to margin and flags hit_left_edge
        assert_eq!(
            compute_clamped_roam_step(10, 600, -12, 0, 340, 400, 0, 0, 1920, 1080, 8),
            (8, 600, true, false)
        );
        // Hitting right edge clamps to mon_w - win_w - margin and flags hit_right_edge
        assert_eq!(
            compute_clamped_roam_step(1570, 600, 12, 0, 340, 400, 0, 0, 1920, 1080, 8),
            (1572, 600, false, true)
        );
    }

    #[test]
    fn shake_detector_triggers_on_rapid_reversals() {
        let mut detector = ShakeDetector::default();
        let t0 = Instant::now();
        let xs = [100, 140, 95, 145, 90, 150];
        let mut triggered = false;
        for (i, x) in xs.iter().enumerate() {
            if detector.record_x(*x, t0 + Duration::from_millis((i as u64) * 80)) {
                triggered = true;
            }
        }
        assert!(triggered);
    }
}
