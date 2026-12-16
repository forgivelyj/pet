//! Phase 4 — Cross-Platform Application Window Detector & Shimeji Perching Geometry
//!
//! Allows the floating desktop pet to perch playfully on top of visible OS
//! application windows (browser, IDE, chat apps) while:
//! - Using exact visible window bounds (`DWMWA_EXTENDED_FRAME_BOUNDS` on Windows)
//!   and filtering out cloaked/invisible UWP & tool windows (`DWMWA_CLOAKED`, `WS_EX_TOOLWINDOW`).
//! - Checking Z-order occlusion so the pet never snaps to a hidden window behind
//!   a foreground window.
//! - Aligning the cat's **actual paws** (from the live `PetCanvas` `HitRect` inside
//!   the transparent `340x400` overlay) directly onto the target window's top border.
//! - Never covering titlebar close/minimize/maximize buttons (148px right inset).
//! - Automatically following the window when the user drags/moves it, and
//!   gracefully detaching if the window is minimized, closed, or maximized.

use serde::Serialize;

/// Screen-space rectangle (physical pixels) of a visible desktop application window,
/// ordered front-to-back in OS Z-order (index 0 = topmost).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowRect {
    pub id: u64,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Logical-pixel bounding box of the visible cat silhouette inside the transparent
/// `340x400` pet overlay window (derived from `rects[0]` reported by `App.tsx`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CatVisualBox {
    /// Horizontal offset of the cat's left edge from the overlay window's left edge.
    pub left: f64,
    /// Vertical offset of the cat's top (ear tips) from the overlay window's top edge.
    pub top: f64,
    /// Visual width of the cat silhouette.
    pub width: f64,
    /// Visual height of the cat silhouette (ear tips to paw bottoms).
    pub height: f64,
}

impl Default for CatVisualBox {
    fn default() -> Self {
        // Fallback matching a centered 164x154 PetCanvas inside a 340x400 window.
        Self {
            left: 111.0,
            top: 130.0,
            width: 118.0,
            height: 136.0,
        }
    }
}

/// Resolved window-perch target for the pet overlay window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PerchTarget {
    pub window_id: u64,
    pub window_title: String,
    pub perch_x: i32,
    pub perch_y: i32,
    /// Horizontal offset of the cat's center relative to `window.x` so the pet
    /// follows window moves accurately.
    pub offset_x: i32,
}

/// Frontend payload emitted on `pet://window_perch_changed`.
#[derive(Clone, Debug, Serialize)]
pub struct WindowPerchChangedPayload {
    pub perched: bool,
    pub window_title: Option<String>,
}

/// Minimum visible window size eligible for perching (filters tooltips/popups).
const MIN_TARGET_WIN_W: i32 = 280;
const MIN_TARGET_WIN_H: i32 = 180;
/// Safe titlebar margins so the pet never blocks window control buttons (`_ □ ×`).
const TITLEBAR_LEFT_INSET_LOGICAL: f64 = 16.0;
const TITLEBAR_RIGHT_INSET_LOGICAL: f64 = 148.0;
/// Small overlap (logical px) so the cat's dangling front paws rest right over
/// the target window's top rim instead of floating with a gap above it.
const PAW_LEDGER_OVERLAP_LOGICAL: f64 = 10.0;

/// Returns `true` if `(px, py)` lies strictly inside any higher Z-order window.
fn is_point_occluded(px: i32, py: i32, higher_windows: &[WindowRect]) -> bool {
    higher_windows.iter().any(|w| {
        px >= w.x && px <= w.x + w.width && py >= w.y && py <= w.y + w.height
    })
}

/// Finds the closest non-occluded application window top-edge within `max_snap_dist_px`
/// of the cat's actual paws. Pure function for deterministic cross-platform unit testing.
#[allow(clippy::too_many_arguments)]
pub fn find_best_perch_target(
    pet_win_x: i32,
    pet_win_y: i32,
    pet_win_w: i32,
    _pet_win_h: i32,
    cat_box: CatVisualBox,
    mon_x: i32,
    mon_y: i32,
    mon_w: i32,
    mon_h: i32,
    scale: f64,
    windows: &[WindowRect],
    max_snap_dist_px: i32,
) -> Option<PerchTarget> {
    let safe_scale = if scale.is_finite() && scale > 0.25 {
        scale
    } else {
        1.0
    };
    let left_inset = (TITLEBAR_LEFT_INSET_LOGICAL * safe_scale).round() as i32;
    let right_inset = (TITLEBAR_RIGHT_INSET_LOGICAL * safe_scale).round() as i32;
    let paw_overlap = (PAW_LEDGER_OVERLAP_LOGICAL * safe_scale).round() as i32;

    let cat_left_rel = (cat_box.left * safe_scale).round() as i32;
    let cat_top_rel = (cat_box.top * safe_scale).round() as i32;
    let cat_w_px = (cat_box.width * safe_scale).round().max(40.0) as i32;
    let cat_h_px = (cat_box.height * safe_scale).round().max(40.0) as i32;
    let cat_paw_rel_y = cat_top_rel + cat_h_px - paw_overlap;
    let cat_center_rel_x = cat_left_rel + cat_w_px / 2;

    let pet_center_x = pet_win_x + cat_center_rel_x;
    let pet_paw_y = pet_win_y + cat_paw_rel_y;
    let min_headroom = (cat_h_px as f64 * 0.72).round() as i32;

    let mut best: Option<(i32, PerchTarget)> = None;

    for (idx, win) in windows.iter().enumerate() {
        if win.width < (MIN_TARGET_WIN_W as f64 * safe_scale).round() as i32
            || win.height < (MIN_TARGET_WIN_H as f64 * safe_scale).round() as i32
        {
            continue;
        }
        // Skip maximized / top-flush windows that don't leave headroom for the cat's head
        if win.y - mon_y < min_headroom {
            continue;
        }
        // Skip windows below the monitor
        if win.y > mon_y + mon_h - 40 {
            continue;
        }

        let span_min_x = win.x + left_inset;
        let span_max_x = win.x + win.width - right_inset;
        if span_max_x - span_min_x < (cat_w_px / 2) {
            continue;
        }
        if pet_center_x < span_min_x || pet_center_x > span_max_x {
            continue;
        }

        let dy = (pet_paw_y - win.y).abs();
        if dy > max_snap_dist_px {
            continue;
        }

        // Skip if this spot on the window's top edge is covered by a higher Z-order window
        if is_point_occluded(pet_center_x, win.y + 4, &windows[..idx]) {
            continue;
        }

        // Clamp the cat's visible body (NOT the 340px transparent margin) inside the titlebar span
        let min_cat_center_x = (win.x + left_inset + cat_w_px / 2).max(mon_x + cat_w_px / 2);
        let max_cat_center_x = (win.x + win.width - right_inset - cat_w_px / 2)
            .min(mon_x + mon_w - cat_w_px / 2)
            .max(min_cat_center_x);
        let clamped_center_x = pet_center_x.clamp(min_cat_center_x, max_cat_center_x);

        let perch_x = (clamped_center_x - cat_center_rel_x)
            .clamp(mon_x - cat_left_rel, mon_x + mon_w - pet_win_w + cat_left_rel);
        let perch_y = (win.y - cat_paw_rel_y).max(mon_y - cat_top_rel);
        let offset_x = clamped_center_x - win.x;

        let candidate = PerchTarget {
            window_id: win.id,
            window_title: win.title.clone(),
            perch_x,
            perch_y,
            offset_x,
        };

        if best.as_ref().map(|(d, _)| dy < *d).unwrap_or(true) {
            best = Some((dy, candidate));
        }
    }

    best.map(|(_, target)| target)
}

/// Computes the updated `(x, y)` position to keep a perched pet anchored to its
/// target window when the user moves or resizes that window.
/// Returns `None` if the window closed, minimized, or lost headroom (triggering detach).
#[allow(clippy::too_many_arguments)]
pub fn compute_perch_follow_position(
    target_window_id: u64,
    offset_x: i32,
    pet_win_w: i32,
    _pet_win_h: i32,
    cat_box: CatVisualBox,
    mon_x: i32,
    mon_y: i32,
    mon_w: i32,
    mon_h: i32,
    scale: f64,
    windows: &[WindowRect],
) -> Option<(i32, i32)> {
    let safe_scale = if scale.is_finite() && scale > 0.25 {
        scale
    } else {
        1.0
    };
    let win = windows.iter().find(|w| w.id == target_window_id)?;
    let min_w = (MIN_TARGET_WIN_W as f64 * safe_scale).round() as i32;
    let min_h = (MIN_TARGET_WIN_H as f64 * safe_scale).round() as i32;

    let cat_left_rel = (cat_box.left * safe_scale).round() as i32;
    let cat_top_rel = (cat_box.top * safe_scale).round() as i32;
    let cat_w_px = (cat_box.width * safe_scale).round().max(40.0) as i32;
    let cat_h_px = (cat_box.height * safe_scale).round().max(40.0) as i32;
    let paw_overlap = (PAW_LEDGER_OVERLAP_LOGICAL * safe_scale).round() as i32;
    let cat_paw_rel_y = cat_top_rel + cat_h_px - paw_overlap;
    let cat_center_rel_x = cat_left_rel + cat_w_px / 2;
    let min_headroom = (cat_h_px as f64 * 0.72).round() as i32;

    if win.width < min_w || win.height < min_h || win.y - mon_y < min_headroom {
        return None;
    }
    if win.y > mon_y + mon_h - 40 {
        return None;
    }

    let left_inset = (TITLEBAR_LEFT_INSET_LOGICAL * safe_scale).round() as i32;
    let right_inset = (TITLEBAR_RIGHT_INSET_LOGICAL * safe_scale).round() as i32;

    let min_cat_center_x = (win.x + left_inset + cat_w_px / 2).max(mon_x + cat_w_px / 2);
    let max_cat_center_x = (win.x + win.width - right_inset - cat_w_px / 2)
        .min(mon_x + mon_w - cat_w_px / 2)
        .max(min_cat_center_x);

    let clamped_center_x = (win.x + offset_x).clamp(min_cat_center_x, max_cat_center_x);
    let perch_x = (clamped_center_x - cat_center_rel_x)
        .clamp(mon_x - cat_left_rel, mon_x + mon_w - pet_win_w + cat_left_rel);
    let perch_y = (win.y - cat_paw_rel_y).max(mon_y - cat_top_rel);
    Some((perch_x, perch_y))
}

/// Parse `wmctrl -lGp` output into `WindowRect` entries (Linux X11 helper).
pub fn parse_wmctrl_output(output: &str, exclude_pid: u32) -> Vec<WindowRect> {
    let mut results = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }
        let id = u64::from_str_radix(parts[0].trim_start_matches("0x"), 16).unwrap_or(0);
        let pid: u32 = parts[2].parse().unwrap_or(0);
        if id == 0 || (exclude_pid > 0 && pid == exclude_pid) {
            continue;
        }
        let Ok(x) = parts[3].parse::<i32>() else {
            continue;
        };
        let Ok(y) = parts[4].parse::<i32>() else {
            continue;
        };
        let Ok(width) = parts[5].parse::<i32>() else {
            continue;
        };
        let Ok(height) = parts[6].parse::<i32>() else {
            continue;
        };
        let title = parts[8..].join(" ");
        if title.is_empty() {
            continue;
        }
        results.push(WindowRect {
            id,
            title,
            x,
            y,
            width,
            height,
        });
    }
    results
}

/// Enumerate visible non-minimized, non-cloaked top-level application windows on
/// Windows 10/11 in exact front-to-back Z-order using `DWMWA_EXTENDED_FRAME_BOUNDS`
/// and `DWMWA_CLOAKED`, excluding our own process (`exclude_pid`).
#[cfg(target_os = "windows")]
pub fn list_visible_app_windows(exclude_pid: u32) -> Vec<WindowRect> {
    use std::ffi::c_void;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    type Hwnd = *mut c_void;
    type Lparam = isize;
    type EnumProc = unsafe extern "system" fn(Hwnd, Lparam) -> i32;

    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TOOLWINDOW: i32 = 0x0000_0080;
    const WS_EX_NOACTIVATE: i32 = 0x0800_0000;
    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    const DWMWA_CLOAKED: u32 = 14;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(lp_enum_func: EnumProc, l_param: Lparam) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
        fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> i32;
        fn GetWindowLongW(hwnd: Hwnd, n_index: i32) -> i32;
        fn GetWindowTextLengthW(hwnd: Hwnd) -> i32;
        fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: Hwnd,
            dw_attribute: u32,
            pv_attribute: *mut c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    struct EnumCtx {
        exclude_pid: u32,
        windows: Vec<WindowRect>,
    }

    unsafe extern "system" fn enum_cb(hwnd: Hwnd, lparam: Lparam) -> i32 {
        let ctx = &mut *(lparam as *mut EnumCtx);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return 1;
        }
        // Skip floating tool windows and non-activating overlays
        let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
        if (ex_style & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) != 0 {
            return 1;
        }
        // Skip Windows 10/11 cloaked invisible UWP/virtual-desktop/background windows
        let mut cloaked: u32 = 0;
        let hr_cloak = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32) as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if hr_cloak == 0 && cloaked != 0 {
            return 1;
        }

        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == ctx.exclude_pid {
            return 1;
        }
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len <= 0 {
            return 1;
        }
        let mut buf = vec![0u16; (title_len as usize) + 1];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if copied <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&buf[..copied as usize]).trim().to_string();
        if title.is_empty()
            || title == "Program Manager"
            || title == "Windows Input Experience"
            || title == "Default IME"
        {
            return 1;
        }

        // Prefer DWMWA_EXTENDED_FRAME_BOUNDS for exact visible border (no 7px shadow margin)
        let mut rect = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let hr_bounds = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut Rect) as *mut c_void,
            std::mem::size_of::<Rect>() as u32,
        );
        if hr_bounds != 0 && GetWindowRect(hwnd, &mut rect) == 0 {
            return 1;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < MIN_TARGET_WIN_W || height < MIN_TARGET_WIN_H {
            return 1;
        }
        ctx.windows.push(WindowRect {
            id: hwnd as usize as u64,
            title,
            x: rect.left,
            y: rect.top,
            width,
            height,
        });
        1
    }

    let mut ctx = EnumCtx {
        exclude_pid,
        windows: Vec::new(),
    };
    unsafe {
        EnumWindows(enum_cb, (&mut ctx as *mut EnumCtx) as Lparam);
    }
    ctx.windows
}

#[cfg(target_os = "macos")]
pub fn list_visible_app_windows(_exclude_pid: u32) -> Vec<WindowRect> {
    use std::process::Command;

    let script = r#"
        tell application "System Events"
            set out to ""
            repeat with p in (every process whose visible is true and background only is false)
                try
                    set pname to name of p
                    if pname is not "AI Desktop Pet" then
                        repeat with w in (windows of p)
                            set {wx, wy} to position of w
                            set {ww, wh} to size of w
                            set out to out & pname & "|" & wx & "|" & wy & "|" & ww & "|" & wh & "\n"
                        end repeat
                    end if
                end try
            end repeat
            return out
        end tell
    "#;
    let Ok(output) = Command::new("osascript").arg("-e").arg(script).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut results = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() < 5 {
            continue;
        }
        let Ok(x) = parts[1].trim().parse::<i32>() else {
            continue;
        };
        let Ok(y) = parts[2].trim().parse::<i32>() else {
            continue;
        };
        let Ok(width) = parts[3].trim().parse::<i32>() else {
            continue;
        };
        let Ok(height) = parts[4].trim().parse::<i32>() else {
            continue;
        };
        results.push(WindowRect {
            id: (idx as u64) + 1,
            title: parts[0].trim().to_string(),
            x,
            y,
            width,
            height,
        });
    }
    results
}

#[cfg(target_os = "linux")]
pub fn list_visible_app_windows(exclude_pid: u32) -> Vec<WindowRect> {
    use std::process::Command;

    let Ok(output) = Command::new("wmctrl").args(["-lGp"]).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_wmctrl_output(&String::from_utf8_lossy(&output.stdout), exclude_pid)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn list_visible_app_windows(_exclude_pid: u32) -> Vec<WindowRect> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::{
        compute_perch_follow_position, find_best_perch_target, parse_wmctrl_output, CatVisualBox,
        WindowRect,
    };

    #[test]
    fn find_best_perch_target_aligns_actual_cat_paws_and_avoids_titlebar_buttons() {
        let cat = CatVisualBox {
            left: 111.0,
            top: 130.0,
            width: 118.0,
            height: 136.0,
        };
        // cat_paw_rel_y = 130 + 136 - 10 = 256; cat_center_rel_x = 111 + 59 = 170
        let windows = vec![
            // Normal floating browser window in foreground at (300, 320), size 1000x600
            WindowRect {
                id: 2,
                title: "Chrome".into(),
                x: 300,
                y: 320,
                width: 1000,
                height: 600,
            },
            // Maximized background window (y=0) -> skipped because no headroom above titlebar
            WindowRect {
                id: 1,
                title: "Maximized IDE".into(),
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
            },
        ];

        // Dragged so actual paws are near y=320: pet_win_y = 320 - 256 + 10 = 74
        let target = find_best_perch_target(
            980, // cat_center_x = 980 + 170 = 1150 (near right side of Chrome at 1300)
            74,
            340,
            400,
            cat,
            0,
            0,
            1920,
            1080,
            1.0,
            &windows,
            72,
        )
        .expect("should perch on Chrome");

        assert_eq!(target.window_id, 2);
        assert_eq!(target.window_title, "Chrome");
        // Paws align cleanly onto win.y = 320 -> perch_y = 320 - 256 = 64
        assert_eq!(target.perch_y, 64);
        // Rightmost safe cat center = 1300 - 148 - 59 = 1093 -> perch_x = 1093 - 170 = 923
        assert_eq!(target.perch_x, 923);
    }

    #[test]
    fn find_best_perch_target_skips_occluded_background_windows() {
        let cat = CatVisualBox::default();
        // Front window covers (400..1100, 200..800), completely occluding Back window's top edge at y=300
        let windows = vec![
            WindowRect {
                id: 10,
                title: "Foreground App".into(),
                x: 400,
                y: 200,
                width: 700,
                height: 600,
            },
            WindowRect {
                id: 20,
                title: "Hidden Background App".into(),
                x: 420,
                y: 300,
                width: 650,
                height: 500,
            },
        ];

        // Pet paws near y=300 (pet_win_y = 300 - 256 = 44), right over the occluded background window
        let target = find_best_perch_target(
            500,
            44,
            340,
            400,
            cat,
            0,
            0,
            1920,
            1080,
            1.0,
            &windows,
            50,
        );
        assert_eq!(target, None, "must not perch on an occluded background window");
    }

    #[test]
    fn compute_perch_follow_tracks_window_moves_and_detaches_on_close() {
        let cat = CatVisualBox::default();
        let moved_windows = vec![WindowRect {
            id: 42,
            title: "VS Code".into(),
            x: 520,
            y: 440,
            width: 960,
            height: 600,
        }];

        let followed = compute_perch_follow_position(
            42,
            240,
            340,
            400,
            cat,
            0,
            0,
            1920,
            1080,
            1.0,
            &moved_windows,
        );
        // center_x = 520 + 240 = 760 -> perch_x = 760 - 170 = 590; perch_y = 440 - 256 = 184
        assert_eq!(followed, Some((590, 184)));

        // Window closed -> detaches cleanly
        let detached = compute_perch_follow_position(
            42,
            240,
            340,
            400,
            cat,
            0,
            0,
            1920,
            1080,
            1.0,
            &[],
        );
        assert_eq!(detached, None);
    }

    #[test]
    fn parse_wmctrl_output_filters_self_pid_and_parses_geometry() {
        let sample = "\
0x01e00003  0 1234   200  260  900  640  host Visual Studio Code\n\
0x02400007  0 9999   100  100  340  400  host AI Desktop Pet\n";
        let wins = parse_wmctrl_output(sample, 9999);
        assert_eq!(wins.len(), 1);
        assert_eq!(wins[0].id, 0x01e0_0003);
        assert_eq!(wins[0].title, "Visual Studio Code");
        assert_eq!((wins[0].x, wins[0].y, wins[0].width, wins[0].height), (200, 260, 900, 640));
    }
}
