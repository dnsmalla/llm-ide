//! Page zoom for the main webview (View > Zoom In / Zoom Out / Actual Size).
//!
//! The level is a step on a fixed ladder, so repeated presses land on the same familiar values a
//! browser uses and never drift. It lives for the app session only.
use std::sync::atomic::{AtomicUsize, Ordering};

/// Zoom factors, smallest to largest. `ACTUAL` indexes 1.0.
const LEVELS: [f64; 11] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const ACTUAL: usize = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ZoomStep {
    In,
    Out,
    Reset,
}

/// The ladder index after `step`, clamped at both ends.
pub fn next_index(current: usize, step: ZoomStep) -> usize {
    match step {
        ZoomStep::In => (current + 1).min(LEVELS.len() - 1),
        ZoomStep::Out => current.saturating_sub(1),
        ZoomStep::Reset => ACTUAL,
    }
}

static INDEX: AtomicUsize = AtomicUsize::new(ACTUAL);

/// Apply `step` to the shared level and return the zoom factor to set on the webview.
pub fn apply(step: ZoomStep) -> f64 {
    let mut cur = INDEX.load(Ordering::Relaxed);
    loop {
        let next = next_index(cur, step);
        match INDEX.compare_exchange(cur, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return LEVELS[next],
            Err(seen) => cur = seen,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actual_is_one() {
        assert_eq!(LEVELS[ACTUAL], 1.0);
    }

    #[test]
    fn steps_clamp_at_both_ends() {
        assert_eq!(next_index(ACTUAL, ZoomStep::In), ACTUAL + 1);
        assert_eq!(next_index(ACTUAL, ZoomStep::Out), ACTUAL - 1);
        assert_eq!(next_index(LEVELS.len() - 1, ZoomStep::In), LEVELS.len() - 1);
        assert_eq!(next_index(0, ZoomStep::Out), 0);
        assert_eq!(next_index(0, ZoomStep::Reset), ACTUAL);
    }

    #[test]
    fn ladder_is_strictly_increasing() {
        assert!(LEVELS.windows(2).all(|w| w[0] < w[1]));
    }
}
