mod map;
mod metadata;

pub use map::{MapError, Slice, SliceMap};
pub use metadata::{
    AnalysisError, Confidence, KeyHint, Proposal, Provenance, SourceView, Suggestions, match_shift,
    suggest,
};
