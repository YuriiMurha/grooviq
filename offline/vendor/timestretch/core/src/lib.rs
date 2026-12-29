//! Native timestretch kernels. Applications use `timestretch::StreamSession`.
#![forbid(unsafe_code)]
mod error;
pub use error::StretchError;
mod processor;
#[doc(hidden)]
pub use processor::{NativeProcessor, RatioAdjustment};
mod numerics;
pub use numerics::Numerics;

#[doc(hidden)]
pub mod memory;

#[allow(dead_code)]
mod stable;
