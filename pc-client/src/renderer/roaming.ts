/**
 * Pure Desktop Roaming State Machine (Phase 2)
 *
 * Drives autonomous calm-state patrolling across the user's desktop:
 * - Rests for 12–24s, then walks left or right for 3.2–6.8s at ~46 px/s.
 * - Immediately pauses whenever the user hovers, drags, chats, speaks,
 *   opens a menu/settings, or enters sleep/DND mode.
 * - Cleanly bounces and turns around when reaching a monitor edge.
 */

export type RoamMode = "resting" | "walking";
export type FacingDir = -1 | 1;

export interface RoamState {
  mode: RoamMode;
  /** `1` = default sprite facing, `-1` = horizontally mirrored facing left. */
  facing: FacingDir;
  speedPxPerSec: number;
  remainingSec: number;
  walkPhaseRad: number;
}

export const DEFAULT_ROAM_SPEED_PX_SEC = 56;
const MIN_REST_SEC = 12;
const MAX_REST_SEC = 24;
const MIN_WALK_SEC = 3.2;
const MAX_WALK_SEC = 6.8;
const POST_INTERACTION_COOLDOWN_SEC = 6.5;

export function createInitialRoamState(initialRestSec = 10): RoamState {
  return {
    mode: "resting",
    facing: 1,
    speedPxPerSec: DEFAULT_ROAM_SPEED_PX_SEC,
    remainingSec: Math.max(1, initialRestSec),
    walkPhaseRad: 0,
  };
}

export function stepRoamState(
  prev: RoamState,
  dtSec: number,
  canRoam: boolean,
  rng: () => number = Math.random,
): { state: RoamState; deltaX: number } {
  const safeDt = Math.max(0, Math.min(dtSec, 0.25));

  if (!canRoam) {
    return {
      state: {
        ...prev,
        mode: "resting",
        remainingSec: Math.max(prev.remainingSec, POST_INTERACTION_COOLDOWN_SEC),
        walkPhaseRad: 0,
      },
      deltaX: 0,
    };
  }

  if (prev.mode === "resting") {
    const remainingSec = prev.remainingSec - safeDt;
    if (remainingSec <= 0) {
      const facing: FacingDir = rng() < 0.5 ? -1 : 1;
      const walkSec = MIN_WALK_SEC + rng() * (MAX_WALK_SEC - MIN_WALK_SEC);
      return {
        state: {
          ...prev,
          mode: "walking",
          facing,
          remainingSec: walkSec,
          walkPhaseRad: 0,
        },
        deltaX: 0,
      };
    }
    return {
      state: {
        ...prev,
        remainingSec,
      },
      deltaX: 0,
    };
  }

  // Walking mode
  const remainingSec = prev.remainingSec - safeDt;
  const deltaX = prev.facing * prev.speedPxPerSec * safeDt;
  const walkPhaseRad = prev.walkPhaseRad + safeDt * 11.2;

  if (remainingSec <= 0) {
    const restSec = MIN_REST_SEC + rng() * (MAX_REST_SEC - MIN_REST_SEC);
    return {
      state: {
        ...prev,
        mode: "resting",
        remainingSec: restSec,
        walkPhaseRad: 0,
      },
      deltaX,
    };
  }

  return {
    state: {
      ...prev,
      remainingSec,
      walkPhaseRad,
    },
    deltaX,
  };
}

export function bounceRoamEdge(
  state: RoamState,
  hitLeft: boolean,
  hitRight: boolean,
): RoamState {
  if (hitLeft && state.facing < 0) {
    return { ...state, facing: 1 };
  }
  if (hitRight && state.facing > 0) {
    return { ...state, facing: -1 };
  }
  return state;
}
