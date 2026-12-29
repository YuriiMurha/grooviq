//! Routing descriptors, deterministic admission/compilation, a static serial renderer and
//! the live install (`live`). Descriptors and compilation are control-thread only and
//! construct no devices. The renderer takes caller-prepared devices and caller-resolved
//! or pulled source blocks; only its `render*`, `reset`, `set_param` and `transfer_from` run
//! on the audio thread. LegacyDirect stays a separate graph path: a routed canonical sum is
//! not claimed to reproduce the legacy addition order.
pub(crate) mod clock;
mod compile;
mod controls;
mod delay;
mod insert;
mod latency;
pub(crate) mod live;
pub(crate) mod memory;
mod model;
mod runtime;
pub use compile::*;
pub use controls::{ChannelGates, DetectorFeed, MixerControls};
pub use insert::{InsertIdentity, ParamError, PreparedInsert};
pub use latency::*;
pub use live::{
    InsertDevice, MixSetup, RoutedMix, UnsupportedInsertRate, describe_builtin_insert, insert_kinds,
};
pub use model::*;
pub use runtime::*;
#[cfg(test)]
mod memory_tests;
mod worker_plan;
