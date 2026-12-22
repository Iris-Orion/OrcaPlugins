use serde::{Deserialize, Serialize};

pub const MAX_LOGICAL_WIDTH: f64 = 400.0;
pub const MAX_LOGICAL_HEIGHT: f64 = 480.0;
pub const MIN_LOGICAL_SIZE: f64 = 16.0;
pub const EDGE_SNAP_THRESHOLD_PX: f64 = 32.0;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogicalBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrowthDirection {
    pub grow_left: bool,
    pub grow_up: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OrientationLock {
    Auto,
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EffectiveOrientation {
    Horizontal,
    Vertical,
}

/// Hard-clamps logical window dimensions so no code path may exceed 400x480 logical px.
pub fn clamp_logical_size(width: f64, height: f64) -> (f64, f64) {
    let safe_w = if width.is_finite() { width } else { MIN_LOGICAL_SIZE };
    let safe_h = if height.is_finite() { height } else { MIN_LOGICAL_SIZE };
    (
        safe_w.clamp(MIN_LOGICAL_SIZE, MAX_LOGICAL_WIDTH),
        safe_h.clamp(MIN_LOGICAL_SIZE, MAX_LOGICAL_HEIGHT),
    )
}

/// Hard-clamps bounds to `<= 400x480` logical px and inside the monitor work area.
pub fn clamp_bounds_to_work_area(bounds: LogicalBounds, wa: WorkArea) -> LogicalBounds {
    let (clamped_w, clamped_h) = clamp_logical_size(bounds.width, bounds.height);
    let max_w = clamped_w.min(wa.width.max(MIN_LOGICAL_SIZE));
    let max_h = clamped_h.min(wa.height.max(MIN_LOGICAL_SIZE));

    let min_x = wa.x;
    let max_x = (wa.x + wa.width - max_w).max(min_x);
    let min_y = wa.y;
    let max_y = (wa.y + wa.height - max_h).max(min_y);

    let safe_x = if bounds.x.is_finite() { bounds.x } else { max_x };
    let safe_y = if bounds.y.is_finite() { bounds.y } else { min_y };

    LogicalBounds {
        x: safe_x.clamp(min_x, max_x).round(),
        y: safe_y.clamp(min_y, max_y).round(),
        width: max_w.round(),
        height: max_h.round(),
    }
}

/// Computes single-window inward growth bounds from a capsule's saved top-left anchor `(anchor_x, anchor_y)`
/// and collapsed capsule dimensions `(capsule_w, capsule_h)`, keeping the outer corner pinned.
pub fn compute_inward_window_bounds(
    anchor_x: f64,
    anchor_y: f64,
    capsule_w: f64,
    capsule_h: f64,
    target_w: f64,
    target_h: f64,
    wa: WorkArea,
) -> (LogicalBounds, GrowthDirection) {
    let (win_w, win_h) = clamp_logical_size(target_w, target_h);
    let center_x = anchor_x + capsule_w / 2.0;
    let center_y = anchor_y + capsule_h / 2.0;

    let grow_left = center_x >= wa.x + wa.width / 2.0;
    let grow_up = center_y >= wa.y + wa.height / 2.0;

    let raw_x = if grow_left {
        (anchor_x + capsule_w) - win_w
    } else {
        anchor_x
    };
    let raw_y = if grow_up {
        (anchor_y + capsule_h) - win_h
    } else {
        anchor_y
    };

    let clamped = clamp_bounds_to_work_area(
        LogicalBounds {
            x: raw_x,
            y: raw_y,
            width: win_w,
            height: win_h,
        },
        wa,
    );

    (clamped, GrowthDirection { grow_left, grow_up })
}

/// Resolves capsule orientation based on 32px left/right work-area edge proximity.
pub fn resolve_orientation(
    capsule_x: f64,
    capsule_width: f64,
    wa: WorkArea,
    lock: OrientationLock,
    edge_threshold: f64,
) -> EffectiveOrientation {
    match lock {
        OrientationLock::Horizontal => EffectiveOrientation::Horizontal,
        OrientationLock::Vertical => EffectiveOrientation::Vertical,
        OrientationLock::Auto => {
            let dist_left = (capsule_x - wa.x).max(0.0);
            let dist_right = ((wa.x + wa.width) - (capsule_x + capsule_width)).max(0.0);
            if dist_left <= edge_threshold || dist_right <= edge_threshold {
                EffectiveOrientation::Vertical
            } else {
                EffectiveOrientation::Horizontal
            }
        }
    }
}

/// Converts logical bounds into physical pixels using `scale_factor`.
pub fn logical_to_physical(bounds: LogicalBounds, scale_factor: f64) -> (i32, i32, i32, i32) {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor
    } else {
        1.0
    };
    (
        (bounds.x * scale).round() as i32,
        (bounds.y * scale).round() as i32,
        (bounds.width * scale).round().max(1.0) as i32,
        (bounds.height * scale).round().max(1.0) as i32,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_work_area() -> WorkArea {
        WorkArea {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
            scale_factor: 1.25,
        }
    }

    #[test]
    fn hard_clamps_window_size_to_400x480() {
        assert_eq!(clamp_logical_size(1920.0, 1080.0), (400.0, 480.0));
        assert_eq!(clamp_logical_size(401.0, 481.0), (400.0, 480.0));
        assert_eq!(clamp_logical_size(0.0, -50.0), (16.0, 16.0));
        assert_eq!(clamp_logical_size(f64::NAN, f64::INFINITY), (16.0, 16.0));

        let wa = sample_work_area();
        let clamped = clamp_bounds_to_work_area(
            LogicalBounds {
                x: 1800.0,
                y: 900.0,
                width: 900.0,
                height: 900.0,
            },
            wa,
        );
        assert_eq!(clamped.width, 400.0);
        assert_eq!(clamped.height, 480.0);
        assert_eq!(clamped.x, 1520.0);
        assert_eq!(clamped.y, 560.0);
    }

    #[test]
    fn inward_growth_pins_outer_corner_across_all_four_quadrants() {
        let wa = sample_work_area();

        // 1. Top-Left quadrant -> grows right & down; top-left stays at (24, 20)
        let (tl_bounds, tl_dir) =
            compute_inward_window_bounds(24.0, 20.0, 132.0, 44.0, 368.0, 432.0, wa);
        assert_eq!(
            tl_dir,
            GrowthDirection {
                grow_left: false,
                grow_up: false
            }
        );
        assert_eq!(tl_bounds.x, 24.0);
        assert_eq!(tl_bounds.y, 20.0);
        assert_eq!(tl_bounds.width, 368.0);
        assert_eq!(tl_bounds.height, 432.0);

        // 2. Top-Right quadrant -> grows left & down; outer right edge stays at 1760 + 132 = 1892
        let (tr_bounds, tr_dir) =
            compute_inward_window_bounds(1760.0, 20.0, 132.0, 44.0, 368.0, 432.0, wa);
        assert_eq!(
            tr_dir,
            GrowthDirection {
                grow_left: true,
                grow_up: false
            }
        );
        assert_eq!(tr_bounds.x + tr_bounds.width, 1892.0);
        assert_eq!(tr_bounds.y, 20.0);

        // 3. Bottom-Left quadrant -> grows right & up; outer bottom edge stays at 960 + 44 = 1004
        let (bl_bounds, bl_dir) =
            compute_inward_window_bounds(24.0, 960.0, 132.0, 44.0, 368.0, 432.0, wa);
        assert_eq!(
            bl_dir,
            GrowthDirection {
                grow_left: false,
                grow_up: true
            }
        );
        assert_eq!(bl_bounds.x, 24.0);
        assert_eq!(bl_bounds.y + bl_bounds.height, 1004.0);

        // 4. Bottom-Right quadrant -> grows left & up; outer corner stays at (1892, 1004)
        let (br_bounds, br_dir) =
            compute_inward_window_bounds(1760.0, 960.0, 132.0, 44.0, 368.0, 432.0, wa);
        assert_eq!(
            br_dir,
            GrowthDirection {
                grow_left: true,
                grow_up: true
            }
        );
        assert_eq!(br_bounds.x + br_bounds.width, 1892.0);
        assert_eq!(br_bounds.y + br_bounds.height, 1004.0);
    }

    #[test]
    fn edge_snap_32px_auto_orientation_and_locks() {
        let wa = sample_work_area();

        // Within 32px of left edge -> vertical
        assert_eq!(
            resolve_orientation(20.0, 44.0, wa, OrientationLock::Auto, EDGE_SNAP_THRESHOLD_PX),
            EffectiveOrientation::Vertical
        );
        // Exactly 32px from left edge -> vertical
        assert_eq!(
            resolve_orientation(32.0, 44.0, wa, OrientationLock::Auto, EDGE_SNAP_THRESHOLD_PX),
            EffectiveOrientation::Vertical
        );
        // Within 32px of right edge -> vertical
        assert_eq!(
            resolve_orientation(
                1850.0,
                44.0,
                wa,
                OrientationLock::Auto,
                EDGE_SNAP_THRESHOLD_PX
            ),
            EffectiveOrientation::Vertical
        );
        // Interior (> 32px from both edges) -> horizontal
        assert_eq!(
            resolve_orientation(
                900.0,
                132.0,
                wa,
                OrientationLock::Auto,
                EDGE_SNAP_THRESHOLD_PX
            ),
            EffectiveOrientation::Horizontal
        );
        // Locks override auto behavior
        assert_eq!(
            resolve_orientation(
                8.0,
                44.0,
                wa,
                OrientationLock::Horizontal,
                EDGE_SNAP_THRESHOLD_PX
            ),
            EffectiveOrientation::Horizontal
        );
        assert_eq!(
            resolve_orientation(
                900.0,
                132.0,
                wa,
                OrientationLock::Vertical,
                EDGE_SNAP_THRESHOLD_PX
            ),
            EffectiveOrientation::Vertical
        );
    }

    #[test]
    fn supports_negative_coordinate_secondary_monitor() {
        let left_monitor = WorkArea {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
            scale_factor: 1.0,
        };
        let clamped = clamp_bounds_to_work_area(
            LogicalBounds {
                x: -1910.0,
                y: 40.0,
                width: 44.0,
                height: 132.0,
            },
            left_monitor,
        );
        assert_eq!(clamped.x, -1910.0);
        assert_eq!(clamped.y, 40.0);
        assert_eq!(
            resolve_orientation(
                -1910.0,
                44.0,
                left_monitor,
                OrientationLock::Auto,
                EDGE_SNAP_THRESHOLD_PX
            ),
            EffectiveOrientation::Vertical
        );
        let (pop_bounds, dir) = compute_inward_window_bounds(
            -1910.0,
            40.0,
            44.0,
            132.0,
            396.0,
            400.0,
            left_monitor,
        );
        assert!(!dir.grow_left);
        assert_eq!(pop_bounds.x, -1910.0);
    }
}
