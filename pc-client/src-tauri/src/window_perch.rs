//! Phase 4 — Cross-Platform Application Window Detector & Shimeji Perching Geometry
//!
//! Allows the floating desktop pet to perch playfully on top of visible OS
//! application windows (browser, IDE, chat apps) while:
//! - Never stealing OS keyboard focus (`WS_EX_NOACTIVATE` preserved).
//! - Never covering titlebar close/minimize/maximize buttons (148px right inset).
//! - Automatically following the window when the user drags/moves it.
//! - Gracefully detaching if the window is minimized, closed, or maximized.

use serde::Serialize;

/// Screen-space rectangle (physical pixels) of a visible desktop application window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowRect {
    pub id: u64,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Resolved window-perch target for the pet overlay window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PerchTarget {
    pub window_id: u64,
    pub window_title: String,
    pub perch_x: i32,
    pub perch_y: i32,
    /// Horizontal offset relative to `window.x` so the pet follows window moves.
    pub offset_x: i32,
}

/// Frontend payload emitted on `pet://window_perch_changed`.
#[derive(Clone, Debug, Serialize)]
pub struct WindowPerchChangedPayload {
    pub perched: bool,
    pub window_title: Option<String>,
}

/// Minimum visible window size eligible for perching (filters tooltips/popups).
const MIN_TARGET_WIN_W: i32 = 320;
const MIN_TARGET_WIN_H: i32 = 200;
/// Safe titlebar margins so the pet never blocks window control buttons (`_ □ ×`).
const TITLEBAR_LEFT_INSET_LOGICAL: f64 = 16.0;
const TITLEBAR_RIGHT_INSET_LOGICAL: f64 = 148.0;
/// Vertical overlap (logical px) between the bottom of the pet overlay window
/// and the target window's top edge so the cat's dangling paws sit right on the rim.
const PAW_RIM_OVERLAP_LOGICAL: f64 = 52.0;

/// Finds the closest eligible application window top-edge within `max_snap_dist_px`
/// of the pet's paws. Pure function for deterministic cross-platform unit testing.
#[allow(clippy::too_many_arguments)]
pub fn find_best_perch_target(
    pet_x: i32,
    pet_y: i32,
    pet_w: i32,
    pet_h: i32,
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
    let paw_overlap = (PAW_RIM_OVERLAP_LOGICAL * safe_scale).round() as i32;
    let min_headroom = (pet_h as f64 * 0.42).round() as i32;
    let pet_center_x = pet_x + pet_w / 2;
    let pet_paw_y = pet_y + pet_h - paw_overlap;

    let mut best: Option<(i32, PerchTarget)> = None;

    for win in windows {
        if win.width < (MIN_TARGET_WIN_W as f64 * safe_scale).round() as i32
            || win.height < (MIN_TARGET_WIN_H as f64 * safe_scale).round() as i32
        {
            continue;
        }
        // Skip maximized / top-flush windows that don't leave headroom for the cat
        if win.y - mon_y < min_headroom {
            continue;
        }
        // Skip windows below the monitor
        if win.y > mon_y + mon_h - 40 {
            continue;
        }

        let span_min_x = win.x + left_inset;
        let span_max_x = win.x + win.width - right_inset;
        if span_max_x - span_min_x < (pet_w / 2) {
            continue;
        }
        if pet_center_x < span_min_x || pet_center_x > span_max_x {
            continue;
        }

        let dy = (pet_paw_y - win.y).abs();
        if dy > max_snap_dist_px {
            continue;
        }

        let min_perch_x = (win.x + left_inset).max(mon_x);
        let max_perch_x = (win.x + win.width - pet_w - right_inset)
            .min(mon_x + mon_w - pet_w)
            .max(min_perch_x);
        let perch_x = pet_x.clamp(min_perch_x, max_perch_x);
        let perch_y = (win.y - pet_h + paw_overlap).max(mon_y);
        let offset_x = perch_x - win.x;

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
    pet_w: i32,
    pet_h: i32,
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
    let min_headroom = (pet_h as f64 * 0.42).round() as i32;

    if win.width < min_w || win.height < min_h || win.y - mon_y < min_headroom {
        return None;
    }
    if win.y > mon_y + mon_h - 40 {
        return None;
    }

    let left_inset = (TITLEBAR_LEFT_INSET_LOGICAL * safe_scale).round() as i32;
    let right_inset = (TITLEBAR_RIGHT_INSET_LOGICAL * safe_scale).round() as i32;
    let paw_overlap = (PAW_RIM_OVERLAP_LOGICAL * safe_scale).round() as i32;

    let min_perch_x = (win.x + left_inset).max(mon_x);
    let max_perch_x = (win.x + win.width - pet_w - right_inset)
        .min(mon_x + mon_w - pet_w)
        .max(min_perch_x);

    let perch_x = (win.x + offset_x).clamp(min_perch_x, max_perch_x);
    let perch_y = (win.y - pet_h + paw_overlap).max(mon_y);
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

/// Enumerate visible non-minimized top-level application windows on the current OS,
/// excluding our own process (`exclude_pid`).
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

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(lp_enum_func: EnumProc, l_param: Lparam) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn IsIconic(hwnd: Hwnd) -> i32;
        fn GetWindowRect(hwnd: Hwnd, lp_rect: *mut Rect) -> i32;
        fn GetWindowTextLengthW(hwnd: Hwnd) -> i32;
        fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, lpdw_process_id: *mut u32) -> u32;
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
            || title == "Settings"
        {
            return 1;
        }
        let mut rect = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(hwnd, &mut rect) == 0 {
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
        compute_perch_follow_position, find_best_perch_target, parse_wmctrl_output, WindowRect,
    };

    #[test]
    fn find_best_perch_target_snaps_to_nearby_window_and_avoids_titlebar_buttons() {
        let windows = vec![
            // Maximized window (y=0) -> skipped because no headroom above titlebar
            WindowRect {
                id: 1,
                title: "Maximized IDE".into(),
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
            },
            // Normal floating browser window at (300, 320), size 1000x600
            WindowRect {
                id: 2,
                title: "Chrome".into(),
                x: 300,
                y: 320,
                width: 1000,
                height: 600,
            },
        ];

        // Pet (340x400) dragged near the browser's top edge (y=320)
        // paw_y = pet_y + 400 - 52 = pet_y + 348 -> pet_y = -20 puts paws near y=328 (dy=8 <= 64)
        let target = find_best_perch_target(
            980, // near right side of Chrome (300+1000=1300)
            -20,
            340,
            400,
            0,
            0,
            1920,
            1080,
            1.0,
            &windows,
            64,
        )
        .expect("should perch on Chrome");

        assert_eq!(target.window_id, 2);
        assert_eq!(target.window_title, "Chrome");
        // Must clamp X so right edge (perch_x + 340) stays <= 1300 - 148 = 1152 -> perch_x <= 812
        assert_eq!(target.perch_x, 812);
        assert_eq!(target.perch_y, 0);
    }

    #[test]
    fn compute_perch_follow_tracks_window_moves_and_detaches_on_close() {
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
            120,
            340,
            400,
            0,
            0,
            1920,
            1080,
            1.0,
            &moved_windows,
        );
        assert_eq!(followed, Some((640, 92)));

        // Window closed -> detaches cleanly
        let detached = compute_perch_follow_position(
            42,
            120,
            340,
            400,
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
