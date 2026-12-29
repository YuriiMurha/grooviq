mod codec;
mod map;
mod metadata;
mod timing;

pub(crate) use codec::SampleEdit;
pub use codec::{
    Accepted, ChannelEdit, EditError, Playback, SamplerEdit, SliceSettings, SourceIdentity,
    compile_edit,
};
pub use map::{MapError, Slice, SliceMap};
pub use metadata::{
    AnalysisError, Confidence, KeyHint, Proposal, Provenance, SourceView, Suggestions, match_shift,
    suggest, suggest_cancellable,
};
pub use timing::{
    Fit, ResolvedTiming, TightenResult, TimingError, TimingMode, resolve_timing, tighten,
};
