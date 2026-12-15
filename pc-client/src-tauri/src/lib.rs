use std::sync::Mutex;

use serde::Serialize;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, Window,
};

pub mod env_monitor;

const MAIN_WINDOW_LABEL: &str = "main";
const TRAY_ID: &str = "pet-main-tray";
const MENU_TOGGLE_VISIBILITY: &str = "toggle_visibility";
const MENU_TOGGLE_CLICK_THROUGH_LOCK: &str = "toggle_click_through_lock";
const MENU_QUIT: &str = "quit";

/// Event emitted to the frontend whenever click-through lock is toggled from the system tray.
pub const EVENT_CLICK_THROUGH_LOCK_CHANGED: &str = "pet://click_through_lock_changed";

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

#[derive(Clone, Serialize)]
struct ClickThroughLockPayload {
    locked: bool,
}

/// Enable or disable OS-level cursor event pass-through on the floating pet window.
///
/// Respects the tray "Click-Through Lock" toggle so accidental clicks are blocked while locked.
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

/// Begin an OS-native drag of the frameless floating pet window.
#[tauri::command]
fn start_window_drag(window: Window) -> Result<(), String> {
    window
        .start_dragging()
        .map_err(|err| format!("start_dragging failed: {err}"))
}

/// Toggle whether the floating pet window stays pinned above other windows.
#[tauri::command]
fn set_always_on_top(window: Window, always_on_top: bool) -> Result<(), String> {
    window
        .set_always_on_top(always_on_top)
        .map_err(|err| format!("set_always_on_top failed: {err}"))
}

fn toggle_main_window_visibility(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = window.is_visible().unwrap_or(true);
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let toggle_visibility_item =
        MenuItem::with_id(app, MENU_TOGGLE_VISIBILITY, "Show / Hide Pet", true, None::<&str>)?;
    let click_through_lock_item = CheckMenuItem::with_id(
        app,
        MENU_TOGGLE_CLICK_THROUGH_LOCK,
        "Click-Through Lock",
        true,
        false,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_visibility_item,
            &click_through_lock_item,
            &separator,
            &quit_item,
        ],
    )?;

    let lock_menu_item = click_through_lock_item.clone();

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("AI Desktop Pet")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            MENU_TOGGLE_VISIBILITY => {
                toggle_main_window_visibility(app);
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ClickThroughLockState::default())
        .setup(|app| {
            setup_tray(app)?;
            env_monitor::spawn_env_monitor(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            start_window_drag,
            set_always_on_top,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AI Desktop Pet Tauri application");
}

#[cfg(test)]
mod tests {
    use super::ClickThroughLockState;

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
}
