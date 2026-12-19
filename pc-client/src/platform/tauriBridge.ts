/**
 * Tauri v2 / Browser Platform Bridge
 *
 * Wraps native desktop overlay controls (click-through, window dragging,
 * always-on-top) and platform event listeners (P1 OS environment monitor).
 * Degrades to safe no-ops in pure browser / Vite preview / Vitest environments.
 */

export type UnlistenFn = () => void;

export type PlatformEventSubscriber = <T>(
  eventName: PetPlatformEventName,
  handler: (payload: T) => void,
) => Promise<UnlistenFn>;

export const PET_PLATFORM_EVENTS = {
  DND_CHANGED: "pet://dnd_changed",
  SYSTEM_IDLE: "pet://system_idle",
  CLICK_THROUGH_LOCK_CHANGED: "pet://click_through_lock_changed",
  WINDOW_SHAKEN: "pet://window_shaken",
  WINDOW_DRAG_ENDED: "pet://window_drag_ended",
  FILES_DROPPED: "pet://files_dropped",
  SETTINGS_UPDATED: "pet://settings_updated",
  ROAM_EDGE_HIT: "pet://roam_edge_hit",
  WINDOW_PERCH_CHANGED: "pet://window_perch_changed",
  SCREEN_EDGE_DOCKED: "pet://screen_edge_docked",
  FISH_CHASE_STATE: "pet://fish_chase_state",
} as const;

export type PetPlatformEventName =
  | (typeof PET_PLATFORM_EVENTS)[keyof typeof PET_PLATFORM_EVENTS]
  | (string & {});

/** Payload emitted when the user drops the pet against the bottom, left, or right screen edge. */
export interface ScreenEdgeDockedPayload {
  edge: "top" | "bottom" | "bottom_peek" | "left" | "right";
}

/** Payload emitted during Fish Tease Mode as the cat chases or catches the cursor. */
export interface FishChaseStatePayload {
  chasing: boolean;
  facing: number;
  caught: boolean;
  running?: boolean;
}

/** Payload emitted when a native OS drag gesture ends. */
export interface WindowDragEndedPayload {
  docked?: boolean;
}

/** P1 payload emitted by src-tauri/src/env_monitor.rs on `pet://dnd_changed`. */
export interface DndChangedPlatformPayload {
  enabled: boolean;
  reason: string;
  timestamp: number;
}

/** P1 payload emitted by src-tauri/src/env_monitor.rs on `pet://system_idle`. */
export interface SystemIdlePlatformPayload {
  enabled: boolean;
  idle_seconds: number;
  timestamp: number;
}

/** Backwards-compatible aliases preserved from P0. */
export type PlatformDndChangedPayload = DndChangedPlatformPayload;
export type PlatformSystemIdlePayload = SystemIdlePlatformPayload;

/** Payload emitted by src-tauri/src/lib.rs tray menu on `pet://click_through_lock_changed`. */
export interface PlatformClickThroughLockPayload {
  locked: boolean;
}

interface TauriWindowGlobals {
  __TAURI_INTERNALS__?: unknown;
  __TAURI__?: unknown;
}

interface TauriCoreModule {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

interface TauriWindowModule {
  getCurrentWindow: () => {
    setIgnoreCursorEvents: (ignore: boolean) => Promise<void>;
    startDragging: () => Promise<void>;
    setAlwaysOnTop: (alwaysOnTop: boolean) => Promise<void>;
  };
}

let cachedCoreMod: TauriCoreModule | null = null;
let cachedWindowMod: TauriWindowModule | null = null;

async function loadCoreModule(): Promise<TauriCoreModule> {
  if (!cachedCoreMod) {
    cachedCoreMod = (await import("@tauri-apps/api/core")) as TauriCoreModule;
  }
  return cachedCoreMod;
}

async function loadWindowModule(): Promise<TauriWindowModule> {
  if (!cachedWindowMod) {
    cachedWindowMod = (await import("@tauri-apps/api/window")) as TauriWindowModule;
  }
  return cachedWindowMod;
}

/**
 * Safely detects whether the app is running inside a Tauri v2 WebView.
 * Returns `false` in pure browser, Vite preview, SSR, and Vitest Node environments.
 */
export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const globals = window as unknown as TauriWindowGlobals;
  return Boolean(globals.__TAURI_INTERNALS__ || globals.__TAURI__);
}

// Warm Tauri API modules immediately on startup so pointer-driven calls like
// startWindowDrag() do not pay dynamic import latency during an active drag gesture.
if (isTauriRuntime()) {
  void loadCoreModule().catch(() => {});
  void loadWindowModule().catch(() => {});
}

/**
 * Enables or disables mouse click-through on the transparent overlay window.
 * Calls custom Rust command `set_click_through` first, with fallback to the
 * Tauri v2 Window API. No-op outside Tauri.
 */
export async function setClickThrough(ignore: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }

  try {
    const { invoke } = await loadCoreModule();
    await invoke("set_click_through", { ignore });
    return;
  } catch {
    // Fall back to direct Tauri v2 window API below.
  }

  try {
    const { getCurrentWindow } = await loadWindowModule();
    await getCurrentWindow().setIgnoreCursorEvents(ignore);
  } catch (err) {
    console.warn("[tauriBridge] setClickThrough failed:", err);
  }
}

/** Alias matching architecture.md §2.2 naming. */
export const setIgnoreCursorEvents = setClickThrough;

/**
 * Initiates native OS frameless window dragging while the primary pointer is down.
 * Calls custom Rust command `start_window_drag` first, with fallback to the
 * Tauri v2 Window API. No-op outside Tauri.
 */
export async function startWindowDrag(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }

  try {
    const { invoke } = await loadCoreModule();
    await invoke("start_window_drag");
    return;
  } catch {
    // Fall back to direct Tauri v2 window API below.
  }

  try {
    const { getCurrentWindow } = await loadWindowModule();
    await getCurrentWindow().startDragging();
  } catch (err) {
    console.warn("[tauriBridge] startWindowDrag failed:", err);
  }
}

/**
 * Toggles the native always-on-top window flag.
 * Calls custom Rust command `set_always_on_top` first, with fallback to the
 * Tauri v2 Window API. No-op outside Tauri.
 */
export async function setAlwaysOnTop(flag: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("set_always_on_top", { alwaysOnTop: flag });
    return;
  } catch {
    // Fall back to direct Tauri v2 window API below.
  }

  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setAlwaysOnTop(flag);
  } catch (err) {
    console.warn("[tauriBridge] setAlwaysOnTop failed:", err);
  }
}

/**
 * Subscribes to native Tauri v2 events (e.g. P1 `pet://dnd_changed`, `pet://system_idle`).
 * Returns an async unlisten function; degrades to a safe no-op outside Tauri.
 */
export async function listenPlatformEvent<T>(
  eventName: PetPlatformEventName,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }

  try {
    const { listen } = await import("@tauri-apps/api/event");
    const unlisten = await listen<T>(eventName, (event) => {
      handler(event.payload);
    });
    return unlisten;
  } catch (err) {
    console.warn(
      `[tauriBridge] listenPlatformEvent("${eventName}") failed:`,
      err,
    );
    return () => {};
  }
}

/**
 * Subscribes to Rust `env_monitor.rs` fullscreen DND transitions (`pet://dnd_changed`).
 * Safe no-op returning an empty unlisten function outside Tauri.
 */
export async function listenDndChanged(
  handler: (payload: DndChangedPlatformPayload) => void,
  subscribe: PlatformEventSubscriber = listenPlatformEvent,
): Promise<UnlistenFn> {
  return subscribe<DndChangedPlatformPayload>(
    PET_PLATFORM_EVENTS.DND_CHANGED,
    (payload) => {
      if (!payload || typeof payload.enabled !== "boolean") {
        return;
      }
      handler({
        enabled: payload.enabled,
        reason:
          typeof payload.reason === "string" && payload.reason.length > 0
            ? payload.reason
            : "fullscreen_app",
        timestamp:
          typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)
            ? payload.timestamp
            : Math.floor(Date.now() / 1000),
      });
    },
  );
}

/**
 * Subscribes to Rust `env_monitor.rs` system idle transitions (`pet://system_idle`).
 * Safe no-op returning an empty unlisten function outside Tauri.
 */
export async function listenSystemIdle(
  handler: (payload: SystemIdlePlatformPayload) => void,
  subscribe: PlatformEventSubscriber = listenPlatformEvent,
): Promise<UnlistenFn> {
  return subscribe<SystemIdlePlatformPayload>(
    PET_PLATFORM_EVENTS.SYSTEM_IDLE,
    (payload) => {
      if (!payload || typeof payload.enabled !== "boolean") {
        return;
      }
      handler({
        enabled: payload.enabled,
        idle_seconds:
          typeof payload.idle_seconds === "number" &&
          Number.isFinite(payload.idle_seconds) &&
          payload.idle_seconds >= 0
            ? Math.floor(payload.idle_seconds)
            : 0,
        timestamp:
          typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)
            ? payload.timestamp
            : Math.floor(Date.now() / 1000),
      });
    },
  );
}

export interface NativeLlmChatParams {
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userText: string;
}

/**
 * Executes an OpenAI-compatible chat completion natively from the Rust host
 * to bypass WebView CORS restrictions. Returns `null` outside Tauri runtime.
 */
export async function llmChatCompletion(
  params: NativeLlmChatParams,
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return null;
  }

  const { invoke } = await loadCoreModule();
  return invoke<string>("llm_chat_completion", {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    model: params.model,
    systemPrompt: params.systemPrompt,
    userText: params.userText,
  });
}

export interface HitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FilesDroppedPlatformPayload {
  files: string[];
}

/** Reports active interactive CSS bounding rects to Rust for precision click-through. */
export async function updateHitRects(rects: HitRect[]): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("update_hit_rects", { rects });
  } catch {
    // Safe ignore in non-Tauri or older host
  }
}

/** Opens or focuses the independent Settings & Debug window in Tauri. */
export async function openSettingsWindow(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("open_settings_window");
    return true;
  } catch (err) {
    console.warn("[tauriBridge] openSettingsWindow failed:", err);
    return false;
  }
}

/** Closes the independent Settings window if open. */
export async function closeSettingsWindow(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("close_settings_window");
  } catch {
    // ignore
  }
}

/** Broadcasts that settings in localStorage were updated so the main window reloads them. */
export async function broadcastSettingsUpdated(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("broadcast_settings_updated");
  } catch {
    // ignore
  }
}

/** Snaps the pet window cleanly to the nearest monitor edge if within threshold. */
export async function snapWindowToEdge(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return false;
  }
  try {
    const { invoke } = await loadCoreModule();
    return Boolean(await invoke<boolean>("snap_window_to_edge"));
  } catch {
    return false;
  }
}

export interface TtsAudioPayload {
  audio_base64: string;
  mime_type: string;
}

export async function ttsEdgeSynthesize(params: {
  text: string;
  voice: string;
  rate: number;
  pitch: number;
}): Promise<TtsAudioPayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const { invoke } = await loadCoreModule();
  return invoke<TtsAudioPayload>("tts_edge_synthesize", {
    text: params.text,
    voice: params.voice,
    rate: params.rate,
    pitch: params.pitch,
  });
}

export async function ttsOpenAiSynthesize(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  text: string;
  speed: number;
}): Promise<TtsAudioPayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  const { invoke } = await loadCoreModule();
  return invoke<TtsAudioPayload>("tts_openai_synthesize", {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    model: params.model,
    voice: params.voice,
    text: params.text,
    speed: params.speed,
  });
}

export interface MoveWindowResult {
  moved: boolean;
  x: number;
  y: number;
  hit_left_edge: boolean;
  hit_right_edge: boolean;
}

/** Moves the floating pet window smoothly by (dx, dy) logical pixels without stealing focus. */
export async function moveWindowBy(
  dx: number,
  dy = 0,
): Promise<MoveWindowResult | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    const { invoke } = await loadCoreModule();
    return await invoke<MoveWindowResult>("move_window_by", { dx, dy });
  } catch {
    return null;
  }
}

export interface RoamEdgeHitPlatformPayload {
  facing: number;
}

/** Sets the native 60Hz Rust horizontal roaming velocity (logical px/s, 0 = stopped). */
export async function setRoamVelocity(vx: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("set_roam_velocity", { vx });
  } catch {
    // ignore
  }
}

export interface WindowPerchChangedPayload {
  perched: boolean;
  window_title: string | null;
}

/** Enables or disables Phase 4 Shimeji-style application window perching. */
export async function setWindowPerchEnabled(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("set_window_perch_enabled", { enabled });
  } catch {
    // ignore
  }
}

/** Detaches the pet from any currently perched application window. */
export async function detachWindowPerch(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("detach_window_perch");
  } catch {
    // ignore
  }
}

/** Attempts to perch the pet onto the closest eligible OS application window edge. */
export async function tryPerchOnNearbyWindow(): Promise<WindowPerchChangedPayload | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    const { invoke } = await loadCoreModule();
    return await invoke<WindowPerchChangedPayload>("try_perch_on_nearby_window");
  } catch {
    return null;
  }
}

/** Toggles whether the floating pet window can accept OS focus (true only while typing in quick chat). */
export async function setWindowFocusable(focusable: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("set_window_focusable", { focusable });
  } catch {
    // ignore
  }
}

/** Positions the frameless pet window at the left/right screen edge with smooth glide or sprint animation. */
export async function moveToScreenEdge(
  side: "left" | "right" | "nearest",
  hiddenRatio: number,
  durationMs?: number,
): Promise<"left" | "right"> {
  if (!isTauriRuntime()) {
    return side === "left" ? "left" : "right";
  }
  try {
    const { invoke } = await loadCoreModule();
    const res = await invoke<string>("move_to_screen_edge", {
      side,
      hiddenRatio,
      ...(typeof durationMs === "number" ? { durationMs } : {}),
    });
    return res === "left" ? "left" : "right";
  } catch {
    return side === "left" ? "left" : "right";
  }
}

/** Enables or disables Fish Tease Mode (60Hz Rust cursor chasing). */
export async function setFishTeaseMode(enabled: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("set_fish_tease_mode", { enabled });
  } catch {
    // ignore
  }
}

/** Gracefully exits the entire desktop pet application in Tauri runtime. */
export async function quitApp(): Promise<void> {
  if (!isTauriRuntime()) {
    window.close();
    return;
  }
  try {
    const { invoke } = await loadCoreModule();
    await invoke("quit_app");
  } catch {
    // ignore
  }
}

export const tauriBridge = {
  isTauriRuntime,
  setClickThrough,
  setIgnoreCursorEvents,
  updateHitRects,
  startWindowDrag,
  snapWindowToEdge,
  moveWindowBy,
  setRoamVelocity,
  moveToScreenEdge,
  setFishTeaseMode,
  setWindowPerchEnabled,
  detachWindowPerch,
  tryPerchOnNearbyWindow,
  setWindowFocusable,
  setAlwaysOnTop,
  openSettingsWindow,
  closeSettingsWindow,
  quitApp,
  broadcastSettingsUpdated,
  listenPlatformEvent,
  listenDndChanged,
  listenSystemIdle,
  llmChatCompletion,
  ttsEdgeSynthesize,
  ttsOpenAiSynthesize,
} as const;
