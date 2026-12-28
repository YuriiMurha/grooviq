mod map;
mod timing;

pub use map::{MapError, Slice, SliceMap};
pub use timing::{
    Fit, ResolvedTiming, TightenResult, TimingError, TimingMode, resolve_timing, tighten,
};
