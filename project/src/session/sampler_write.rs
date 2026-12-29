//! A preview owns no audio or project copy. Rebuild under the same stamps on
//! confirmation, since the archive, history and live engine can still refuse.
use super::*;
use crate::{
    arrangement_edit::ArrangementStamp,
    arrangement_history::{Change, ChannelSnapshot, Histories, MediaVersion},
    notes::sampler_write::{WriteError, WriteMode, plan},
};

#[derive(Debug)]
pub struct SliceWritePlan {
    session: std::sync::Weak<Mutex<Controller>>,
    stamp: ArrangementStamp,
    pattern: PatternStamp,
    sampler: SamplerStamp,
    source: u32,
    mode: WriteMode,
    counts: Counts,
}

#[derive(Debug, PartialEq, Eq)]
struct Counts {
    replaced: usize,
    added: usize,
    channels: usize,
    existing: usize,
}

impl SliceWritePlan {
    pub fn replaced_notes(&self) -> usize {
        self.counts.replaced
    }
    pub fn added_notes(&self) -> usize {
        self.counts.added
    }
    pub fn new_channels(&self) -> usize {
        self.counts.channels
    }
    pub fn existing_channels(&self) -> usize {
        self.counts.existing
    }
    pub fn needs_confirmation(&self) -> bool {
        self.counts.replaced != 0 || self.counts.existing != 0
    }
}

struct Staged {
    project: Project,
    files: SampleFiles,
    decoded: HashMap<u32, Arc<SampleBuf>>,
    histories: Histories,
    counts: Counts,
}

fn stale() -> SessionError {
    SessionError::InvalidValue("The project changed in the meantime. Try again.".into())
}

fn refusal(error: WriteError) -> SessionError {
    use WriteError::*;
    SessionError::InvalidValue(
        match error {
            MissingEdit => "Load the sound and cut it first.",
            MissingPattern => return SessionError::StalePatternRevision,
            NeedsSlices => "Choose Slices under Keys play before writing notes.",
            NoCuts => "Cut the sample first.",
            NoPlayableSlices => "No slices can play inside the trim.",
            Timing(_) => "Check the tempo and move the slice markers farther apart.",
            TooLong => "The slices don’t fit into the longest pattern (256 steps in whole bars). Trim the sound first.",
            TooManyRows => "Steps adds at most 16 rows at once. Join some slices or use Notes.",
            TooManyChannels { requested, available } => {
                let rows = if requested == 1 { "row" } else { "rows" };
                let fit = if available == 1 { "fits" } else { "fit" };
                return SessionError::InvalidValue(format!(
                    "Steps adds {requested} {rows}, but only {available} more {fit}. Remove some rows or use Notes."
                ));
            }
            TooManyNotes => "A pattern holds at most 100,000 notes. These slices would go over that.",
            ChannelIdsExhausted => {
                return SessionError::Pattern(crate::pattern_edit::PatternError::IdExhausted);
            }
            NoteIdsExhausted => return SessionError::NoteIdsUsedUp,
        }
        .into(),
    )
}

impl Session {
    pub fn plan_slice_write(
        &self,
        stamp: ArrangementStamp,
        source: u32,
        mode: WriteMode,
    ) -> Result<SliceWritePlan, SessionError> {
        if stamp != self.arrangement_version() {
            return Err(stale());
        }
        self.arrangement_stamp(stamp.generation, stamp.revision)
            .map_err(SessionError::InvalidValue)?;
        let sampler = self.sampler_stamp(source)?;
        let stage = self.stage_slice_write(source, mode)?;
        let p = &stage.project;
        crate::validate_save(p, &stage.files).map_err(SessionError::Save)?;
        self.admit_media(&stage.files, &stage.decoded)?;
        if let Some(validate) = &self.precommit {
            validate(p).map_err(SessionError::InvalidValue)?;
        }
        self.prepare_song_with(p, &stage.decoded)?;
        crate::mixer_compile::compile_mix(p)
            .map_err(mixer_error)?
            .check_sample_rate(lock(&self.controller).sample_rate())
            .map_err(|e| SessionError::InvalidValue(e.to_string()))?;
        // Build every One bank against the shared PCM before offering the write.
        let _banks = p.channels[self.project.channels.len()..]
            .iter()
            .map(|row| {
                crate::compile::prepare_bank(row, stage.decoded.get(&row.id), &self.media_budget)
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(mixer_error)?;
        Ok(SliceWritePlan {
            session: Arc::downgrade(&self.controller),
            stamp,
            pattern: self.pattern_stamp(),
            sampler,
            source,
            mode,
            counts: stage.counts,
        })
    }

    pub fn write_slices(
        &mut self,
        preview: SliceWritePlan,
        decision: SamplerDecision,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        if decision == SamplerDecision::Discard {
            return Ok(self.view());
        }
        if preview.pattern != self.pattern_stamp()
            || !preview.session.ptr_eq(&Arc::downgrade(&self.controller))
            || self.arrangement_version() != preview.stamp
            || self.sampler_stamp(preview.source)? != preview.sampler
        {
            return Err(stale());
        }
        if preview.needs_confirmation() && decision != SamplerDecision::Confirm {
            return Err(SessionError::InvalidValue(
                "Confirm the pattern changes first.".into(),
            ));
        }
        let stage = self.stage_slice_write(preview.source, preview.mode)?;
        if stage.counts != preview.counts {
            return Err(stale());
        }
        self.publish_media_candidate(&stage.project, &stage.files, &stage.decoded)?;
        self.project = stage.project;
        self.files = stage.files;
        self.decoded = stage.decoded;
        self.install_histories(stage.histories);
        self.patterns_revision += 1;
        self.changed(true, now);
        Ok(self.view())
    }

    fn stage_slice_write(&self, source: u32, mode: WriteMode) -> Result<Staged, SessionError> {
        let write = plan(&self.project, source, mode).map_err(refusal)?;
        let mut project = write.project;
        let pattern = project
            .patterns
            .iter_mut()
            .find(|p| p.id == project.current_pattern)
            .ok_or(SessionError::StalePatternRevision)?;
        pattern.revision = pattern.revision.checked_add(1).ok_or_else(|| {
            SessionError::InvalidValue("Pattern revisions exhausted. Reopen the project.".into())
        })?;
        let mut change = Change::between(&self.project, &project);
        change.pattern_action = Some(match mode {
            WriteMode::Notes => "Write slice notes",
            WriteMode::Steps => "Write slice steps",
        });
        let mut files = self.files.clone();
        let mut decoded = self.decoded.clone();
        let file = self
            .files
            .get(&source)
            .ok_or_else(|| refusal(WriteError::MissingEdit))?;
        let audio = self
            .decoded
            .get(&source)
            .ok_or_else(|| refusal(WriteError::MissingEdit))?;
        change.added_rows = project
            .channels
            .iter()
            .enumerate()
            .skip(self.project.channels.len())
            .map(|(index, row)| ChannelSnapshot::added(index, row.clone()))
            .collect();
        for &id in &write.new_channels {
            files.insert(id, file.clone());
            decoded.insert(id, audio.clone());
            change.media.push((
                self.media_version(id),
                MediaVersion {
                    id,
                    file: Some(file.clone()),
                    decoded: Some(audio.clone()),
                    peaks: None,
                },
            ));
        }
        let mut histories = self.staged_histories();
        histories.clear_redo();
        histories.protected.insert(change.order);
        histories.arrangement.undo.push(change);
        self.admit_histories(&mut histories)?;
        Ok(Staged {
            project,
            files,
            decoded,
            histories,
            counts: Counts {
                replaced: write.replaced_notes,
                added: write.added_notes,
                channels: write.new_channels.len(),
                existing: write.existing_channels,
            },
        })
    }
}
