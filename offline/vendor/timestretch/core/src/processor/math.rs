pub(super) fn magnitude(re: f32, im: f32) -> f32 {
    im.separate(im, re * re).stable_sqrt()
}

use crate::stable::Stable as _;
