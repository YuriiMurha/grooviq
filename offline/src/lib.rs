//! Offline sample analysis. Never call from the audio thread.

mod analysis;
mod hits;

pub use analysis::{Analysis, analyse, analyse_cancellable};
pub use hits::{AnalysisError, Hit, HitSuggestions, detect_hits};
