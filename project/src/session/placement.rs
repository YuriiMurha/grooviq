//! Browser gestures arrive here after all file access, decoding and peak building.
use super::*;
use crate::{
    arrangement_history::MediaVersion, audio_assets::PreparedAudio, pattern_edit::PatternError,
};

#[derive(Debug)]
pub struct SamplerPlacement {
    pub view: ProjectView,
    /// The pattern that received the hit, even when another pattern is visible.
    pub pattern: Option<PatternSummary>,
}

fn sample_name(path: &Path) -> String {
    path.file_stem().map_or_else(
        || "Sample".into(),
        |stem| stem.to_string_lossy().into_owned(),
    )
}

impl Session {
    /// Append a sampler, optionally with one hit on the captured pattern and zero-based step.
    pub fn place_sampler(
        &mut self,
        generation: u64,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        hit: Option<(u32, u32)>,
        now: Instant,
    ) -> Result<SamplerPlacement, SessionError> {
        self.same_project(generation)?;
        let path = PathBuf::from(&file.name);
        self.add_sampler(&path, file, sample, hit, now)
    }

    pub(super) fn add_sampler(
        &mut self,
        path: &Path,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        hit: Option<(u32, u32)>,
        now: Instant,
    ) -> Result<SamplerPlacement, SessionError> {
        if self.project.channels.len() >= MAX_CHANNELS {
            return Err(SessionError::TooManyChannels);
        }
        let mut candidate = self.project.clone();
        let id = candidate
            .take_id()
            .ok_or(SessionError::Pattern(PatternError::IdExhausted))?;
        let channel = Channel {
            sampler_edit: None,
            id,
            name: sample_name(path),
            color: self.next_color(),
            sample: Some(SampleRef {
                path: path.to_path_buf(),
                file: None,
            }),
            instrument: InstrumentKind::Sampler,
            sampler: BTreeMap::new(),
            synth: BTreeMap::new(),
            preset: None,
            volume: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            choke: 0,
        };
        let pattern = if let Some((pattern_id, step)) = hit {
            let pattern = candidate
                .patterns
                .iter_mut()
                .find(|p| p.id == pattern_id)
                .ok_or(SessionError::Pattern(PatternError::UnknownPattern(
                    pattern_id,
                )))?;
            if step >= pattern.steps {
                return Err(SessionError::StepOutOfRange {
                    step,
                    steps: pattern.steps,
                });
            }
            add_hit(pattern, id, step * STEP_TICKS, DEFAULT_VELOCITY)?;
            pattern.revision = pattern.revision.checked_add(1).ok_or_else(|| {
                SessionError::InvalidValue(
                    "Pattern revisions exhausted. Reopen the project.".into(),
                )
            })?;
            Some(PatternSummary {
                id: pattern.id,
                name: pattern.name.clone(),
                revision: pattern.revision,
                steps: pattern.steps,
            })
        } else {
            None
        };
        let media = MediaVersion {
            id,
            file: Some(file),
            decoded: Some(sample),
            peaks: None,
        };
        let mut view = self.publish_new_instrument(candidate, channel, Some(media), now)?;
        if pattern.is_some() {
            self.patterns_revision += 1;
            view.pattern_revision = self.patterns_revision;
        }
        Ok(SamplerPlacement { view, pattern })
    }

    /// The browser owns a prepared clip, so it only needs a request while publishing.
    pub fn place_clip(
        &mut self,
        generation: u64,
        track: u32,
        start_tick: u64,
        prepared: Arc<PreparedAudio>,
        now: Instant,
    ) -> Result<crate::arrangement_edit::ArrangementAck, String> {
        let name = sample_name(Path::new(&prepared.original.name));
        let intent = self
            .media_intent(
                generation,
                self.arrangement_revision,
                MediaTarget::Import {
                    track,
                    start_tick,
                    name,
                },
            )?
            .for_browser();
        self.accept_media_request(&intent)?;
        let result = self.publish_media(&intent, prepared, now);
        if result.is_err() {
            self.cancel_media_request(intent.request());
        }
        result
    }
}

#[cfg(test)]
mod tests;
