use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrientationLock {
    Auto,
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffectiveOrientation {
    Horizontal,
    Vertical,
}

/// Returns true if point `(px, py)` lies inside `rect` (with optional `padding` in px).
pub fn point_in_rect(px: f64, py: f64, rect: &HitRect, padding: f64) -> bool {
    if rect.width <= 0.0 || rect.height <= 0.0 {
        return false;
    }
    px >= rect.x - padding
        && px <= rect.x + rect.width + padding
        && py >= rect.y - padding
        && py <= rect.y + rect.height + padding
}

/// Returns true if point `(px, py)` hits any interactive rectangle.
pub fn point_in_any_rect(px: f64, py: f64, rects: &[HitRect], padding: f64) -> bool {
    rects.iter().any(|rect| point_in_rect(px, py, rect, padding))
}

/// Determines whether the overlay window should capture pointer events at `(px, py)`.
pub fn should_capture_cursor(
    px: f64,
    py: f64,
    rects: &[HitRect],
    dragging: bool,
    padding: f64,
) -> bool {
    dragging || point_in_any_rect(px, py, rects, padding)
}

/// Resolves capsule orientation based on edge distance (`<= 32px` from left/right edge => Vertical).
pub fn resolve_orientation(
    capsule_x: f64,
    capsule_width: f64,
    screen_width: f64,
    lock: OrientationLock,
    edge_threshold: f64,
) -> EffectiveOrientation {
    match lock {
        OrientationLock::Horizontal => EffectiveOrientation::Horizontal,
        OrientationLock::Vertical => EffectiveOrientation::Vertical,
        OrientationLock::Auto => {
            let dist_left = capsule_x.max(0.0);
            let dist_right = (screen_width - (capsule_x + capsule_width)).max(0.0);
            if dist_left <= edge_threshold || dist_right <= edge_threshold {
                EffectiveOrientation::Vertical
            } else {
                EffectiveOrientation::Horizontal
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hits_inside_and_misses_outside_rects() {
        let rects = vec![
            HitRect {
                x: 100.0,
                y: 20.0,
                width: 140.0,
                height: 36.0,
            },
            HitRect {
                x: 1500.0,
                y: 40.0,
                width: 340.0,
                height: 96.0,
            },
        ];

        assert!(point_in_any_rect(120.0, 30.0, &rects, 0.0));
        assert!(point_in_any_rect(1600.0, 80.0, &rects, 0.0));
        assert!(!point_in_any_rect(50.0, 50.0, &rects, 0.0));
        assert!(!point_in_any_rect(500.0, 500.0, &rects, 0.0));
    }

    #[test]
    fn respects_padding_and_empty_rects() {
        let rect = HitRect {
            x: 10.0,
            y: 10.0,
            width: 20.0,
            height: 20.0,
        };
        assert!(!point_in_rect(8.0, 15.0, &rect, 0.0));
        assert!(point_in_rect(8.0, 15.0, &rect, 4.0));

        let empty = HitRect {
            x: 10.0,
            y: 10.0,
            width: 0.0,
            height: 20.0,
        };
        assert!(!point_in_rect(10.0, 15.0, &empty, 4.0));
    }

    #[test]
    fn dragging_always_captures_cursor() {
        let rects = vec![HitRect {
            x: 10.0,
            y: 10.0,
            width: 20.0,
            height: 20.0,
        }];
        assert!(!should_capture_cursor(900.0, 900.0, &rects, false, 4.0));
        assert!(should_capture_cursor(900.0, 900.0, &rects, true, 4.0));
    }

    #[test]
    fn edge_snap_auto_orientation_and_locks() {
        // Near left edge (<= 32px) -> Vertical
        assert_eq!(
            resolve_orientation(20.0, 44.0, 1920.0, OrientationLock::Auto, 32.0),
            EffectiveOrientation::Vertical
        );
        // Near right edge (<= 32px) -> Vertical
        assert_eq!(
            resolve_orientation(1860.0, 44.0, 1920.0, OrientationLock::Auto, 32.0),
            EffectiveOrientation::Vertical
        );
        // Center (> 32px from both edges) -> Horizontal
        assert_eq!(
            resolve_orientation(800.0, 120.0, 1920.0, OrientationLock::Auto, 32.0),
            EffectiveOrientation::Horizontal
        );
        // Locked horizontal overrides edge proximity
        assert_eq!(
            resolve_orientation(10.0, 44.0, 1920.0, OrientationLock::Horizontal, 32.0),
            EffectiveOrientation::Horizontal
        );
        // Locked vertical overrides center position
        assert_eq!(
            resolve_orientation(800.0, 120.0, 1920.0, OrientationLock::Vertical, 32.0),
            EffectiveOrientation::Vertical
        );
    }
}
