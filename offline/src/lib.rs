//! Offline sample analysis. Never call from the audio thread.

mod hits;

pub use hits::{AnalysisError, Hit, HitSuggestions, detect_hits};
