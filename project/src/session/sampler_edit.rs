use super::control_history::{SampleAction, SampleVersion};
use super::*;
use crate::sampler_edit::{Accepted, Playback, SampleEdit, SamplerEdit, SliceSettings};
use grooviq_engine::SamplerChange as Publication;

fn relink_error(error: crate::sampler_edit::EditError) -> SessionError {
    let message = if error == crate::sampler_edit::EditError::Settings {
        "The saved edit of this sound can't be read. Return to original first."
    } else {
        "This sound has edits. Return to original first."
    };
    SessionError::InvalidValue(message.into())
}

fn invalid(reason: &str) -> SessionError {
    SessionError::InvalidValue(reason.into())
}

fn stale() -> SessionError {
    invalid("The sampler changed. Reload the sound and try again.")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SamplerStamp {
    channel: u32,
    identity: sampler_trim::TrimIdentity,
    patterns: Vec<(u32, u32)>,
}

/// One completed gesture. An unaccepted suggestion is private to the caller.
#[derive(Clone, Debug)]
pub enum SamplerChange {
    Recut {
        starts: Vec<u64>,
        mode: Option<Playback>,
    },
    MoveCut {
        slice: u64,
        frame: u64,
    },
    Triggers(Vec<u64>),
    Settings(Vec<(u64, SliceSettings)>),
    Trim(std::ops::Range<u64>),
    Playback(Playback),
    Fades {
        fade_in: u64,
        fade_out: u64,
    },
    Level(f32),
    Tempo(Option<Accepted<f32>>),
    Key(Option<Accepted<ProjectKey>>),
    Original,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SamplerDecision {
    Apply,
    Confirm,
    Discard,
}

/// Opaque so approval applies to the exact map and pattern revisions previewed.
#[derive(Debug)]
pub struct SamplerPlan {
    stamp: SamplerStamp,
    recipe: Option<SamplerEdit>,
    mono: bool,
    label: &'static str,
    affected: usize,
}

impl SamplerPlan {
    pub fn affected_notes(&self) -> usize {
        self.affected
    }
    pub fn recipe(&self) -> Option<&SamplerEdit> {
        self.recipe.as_ref()
    }
}

impl Session {
    pub fn sampler_stamp(&self, channel: u32) -> Result<SamplerStamp, SessionError> {
        if self.project.channels[self.channel_index(channel)?].instrument != InstrumentKind::Sampler
        {
            return Err(SessionError::Engine(ControlError::WrongInstrument));
        }
        Ok(SamplerStamp {
            channel,
            identity: self.trim_identity(channel)?,
            patterns: self
                .project
                .patterns
                .iter()
                .map(|p| (p.id, p.revision))
                .collect(),
        })
    }

    fn check_sampler(&self, stamp: &SamplerStamp, editing: bool) -> Result<&Channel, SessionError> {
        self.same_project(stamp.identity.generation)?;
        let row = &self.project.channels[self.channel_index(stamp.channel)?];
        // Edits can reinterpret existing notes. A plain sound swap keeps
        // every note, including ones recorded while the file decoded.
        if self.trim_identity(stamp.channel)? != stamp.identity
            || ((editing || row.sampler_edit.is_some())
                && !self
                    .project
                    .patterns
                    .iter()
                    .map(|p| (p.id, p.revision))
                    .eq(stamp.patterns.iter().copied()))
        {
            return Err(stale());
        }
        Ok(row)
    }

    pub fn plan_sampler_edit(
        &self,
        stamp: &SamplerStamp,
        change: SamplerChange,
    ) -> Result<SamplerPlan, SessionError> {
        let row = self.check_sampler(stamp, true)?;
        let notes = || {
            self.project
                .patterns
                .iter()
                .flat_map(|p| &p.notes)
                .filter(|n| n.channel == row.id)
        };
        let mut mono = false;
        let (recipe, label) = if matches!(change, SamplerChange::Original) {
            (None, "Original")
        } else {
            if row.sampler_quarantined() {
                return Err(relink_error(crate::sampler_edit::EditError::Settings));
            }
            let mut edit = match row.recipe() {
                Some(edit) => edit.clone(),
                None => {
                    let file = self
                        .files
                        .get(&row.id)
                        .ok_or_else(|| invalid("Relink this sample first."))?;
                    let pcm = self
                        .decoded
                        .get(&row.id)
                        .ok_or_else(|| invalid("Relink this sample first."))?;
                    let frames = pcm.len() as u64;
                    let mut edit = SamplerEdit::new(file, pcm.rate as u32, frames)
                        .map_err(|_| invalid("Cannot edit this sample."))?;
                    // Legacy markers can cross or coincide. Preserve the region
                    // in whole frames, leaving the exact stored values for Original.
                    let params = sampler_values(row);
                    let frame = |i: usize| (f64::from(params[i]) * frames as f64).round() as u64;
                    let (a, b) = (frame(sampler::START), frame(sampler::END));
                    let start = a.min(b).min(frames - 1);
                    edit.map = edit
                        .map
                        .trim(start..a.max(b).max(start + 1))
                        .map_err(|_| invalid("Cannot convert the sampler trim."))?;
                    edit
                }
            };
            let bounds = |_| invalid("Check the slice boundaries, assignment and available keys.");
            let label = match change {
                SamplerChange::Recut { starts, mode } => {
                    let first = edit.map.slices().len() == 1 && starts.len() > 1;
                    let used = notes()
                        .filter(|n| (60..=123).contains(&n.key))
                        .fold(0u64, |mask, n| mask | (1 << (n.key - 60)));
                    edit.map = edit.map.recut(&starts, used).map_err(bounds)?;
                    if starts.len() == 1 {
                        edit.mode = Playback::Whole;
                    } else if let Some(mode) = mode {
                        edit.mode = mode;
                    } else if first {
                        edit.mode = Playback::Slices;
                    }
                    mono = first && edit.mode == Playback::Slices;
                    "Slice map"
                }
                SamplerChange::MoveCut { slice, frame } => {
                    edit.map = edit.map.move_start(slice, frame).map_err(bounds)?;
                    "Move cut"
                }
                SamplerChange::Triggers(frames) => {
                    edit.map = edit.map.with_triggers(&frames).map_err(bounds)?;
                    "Slice timing"
                }
                SamplerChange::Settings(values) => {
                    if values.is_empty() || values.len() > edit.map.slices().len() {
                        return Err(invalid("Choose slices to edit."));
                    }
                    let mut seen = HashSet::new();
                    for (id, settings) in values {
                        if !seen.insert(id) {
                            return Err(invalid("A slice was edited twice."));
                        }
                        edit.map = edit.map.with_settings(id, settings).map_err(bounds)?;
                    }
                    "Slice settings"
                }
                SamplerChange::Trim(range) => {
                    edit.map = edit.map.trim(range).map_err(bounds)?;
                    "Sample trim"
                }
                SamplerChange::Playback(mode) => {
                    edit.mode = mode;
                    "Keys"
                }
                SamplerChange::Fades { fade_in, fade_out } => {
                    edit.fade_in = fade_in;
                    edit.fade_out = fade_out;
                    "Sample fades"
                }
                SamplerChange::Level(level) => {
                    edit.level = level;
                    "Sample level"
                }
                SamplerChange::Tempo(tempo) => {
                    edit.tempo = tempo;
                    "Sample tempo"
                }
                SamplerChange::Key(key) => {
                    edit.key = key;
                    "Sample key"
                }
                SamplerChange::Original => unreachable!(),
            };
            if edit.map.slices().len() == 1 && edit.mode != Playback::Whole {
                return Err(invalid("Cut the sample first."));
            }
            edit.validate()
                .map_err(|_| invalid("Check the sampler settings and One assignment."))?;
            (Some(edit), label)
        };
        let old_mode = row.recipe().map_or(Playback::Whole, |e| e.mode);
        let new_mode = recipe.as_ref().map_or(Playback::Whole, |e| e.mode);
        let affected = if old_mode != new_mode || row.sampler_quarantined() {
            notes().count()
        } else if let (Playback::Slices, Some(old), Some(new)) = (old_mode, row.recipe(), &recipe) {
            notes()
                .filter(|n| {
                    let assignment = |edit: &SamplerEdit| {
                        edit.map
                            .slices()
                            .iter()
                            .find(|s| s.key == n.key)
                            .map(|s| s.id)
                    };
                    assignment(old) != assignment(new)
                })
                .count()
        } else {
            0
        };
        Ok(SamplerPlan {
            stamp: stamp.clone(),
            recipe,
            mono,
            label,
            affected,
        })
    }

    pub fn apply_sampler_edit(
        &mut self,
        plan: SamplerPlan,
        decision: SamplerDecision,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let row = self.check_sampler(&plan.stamp, true)?;
        if decision == SamplerDecision::Discard {
            return Ok(self.view());
        }
        if plan.affected != 0 && decision != SamplerDecision::Confirm {
            return Err(invalid("Confirm how existing notes will play first."));
        }
        let next = plan.recipe.map(|edit| Box::new(edit.into()));
        if next == row.sampler_edit {
            return Ok(self.view());
        }
        let action = SampleAction::Edit(plan.label);
        let mut before = self.sample_version(row, action, SampleEdit::snapshot(row));
        let mut after = self.sample_version(
            row,
            action,
            next.map_or(SampleEdit::Clear, SampleEdit::Snapshot),
        );
        if plan.mono {
            let voice = PARAM_IDS.iter().position(|&id| id == "voice_mode").unwrap();
            before.params = Box::new([(voice, row.sampler.get("voice_mode").copied())]);
            after.params = Box::new([(voice, Some(1.))]);
        }
        self.commit_sample(row.id, [before, after], now)
    }

    fn sample_version(
        &self,
        row: &Channel,
        action: SampleAction,
        edit: SampleEdit,
    ) -> SampleVersion {
        SampleVersion {
            action,
            reference: row.sample.clone(),
            media: self.media_version(row.id),
            edit,
            params: Box::default(),
        }
    }

    fn commit_sample(
        &mut self,
        channel: u32,
        sides: [SampleVersion; 2],
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        self.arrangement_stamp(self.generation, self.arrangement_revision)
            .map_err(SessionError::InvalidValue)?;
        self.commit_control(Control::Sample(channel, Box::new(sides)))?;
        self.changed(true, now);
        Ok(self.view())
    }

    /// The caller captures the stamp before decoding. A relink may repair an
    /// edited sample only with matching bytes.
    pub fn set_channel_sample_checked(
        &mut self,
        stamp: &SamplerStamp,
        path: &Path,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let row = self.check_sampler(stamp, false)?;
        if row.sampler_edit.is_none()
            && self
                .files
                .get(&row.id)
                .is_some_and(|old| old.bytes != file.bytes)
        {
            return self.replace_sampler_sound(stamp, path, file, sample, now);
        }
        let [old, new] = SampleEdit::relink_sides(row, &file).map_err(relink_error)?;
        let before = self.sample_version(row, SampleAction::Relink, old);
        let after =
            SampleVersion::new_source(row.id, SampleAction::Relink, path, file, sample, new);
        self.commit_sample(row.id, [before, after], now)
    }

    /// Explicit replacement clears sound-relative edits and markers in one step.
    pub fn replace_sampler_sound(
        &mut self,
        stamp: &SamplerStamp,
        path: &Path,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let row = self.check_sampler(stamp, false)?;
        let mut before = self.sample_version(row, SampleAction::Replace, SampleEdit::snapshot(row));
        let mut after = SampleVersion::new_source(
            row.id,
            SampleAction::Replace,
            path,
            file,
            sample,
            SampleEdit::Clear,
        );
        let markers = [sampler::START, sampler::END, sampler::LOOP_START];
        before.params = Box::new(markers.map(|i| (i, row.sampler.get(PARAM_IDS[i]).copied())));
        after.params = Box::new(markers.map(|i| (i, None)));
        self.commit_sample(row.id, [before, after], now)
    }
}

impl SampleVersion {
    fn new_source(
        id: u32,
        action: SampleAction,
        path: &Path,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        edit: SampleEdit,
    ) -> Self {
        Self {
            action,
            params: Box::default(),
            edit,
            reference: Some(SampleRef {
                path: path.to_path_buf(),
                file: None,
            }),
            media: crate::arrangement_history::MediaVersion {
                id,
                file: Some(file),
                decoded: Some(sample),
                peaks: None,
            },
        }
    }
}

impl Session {
    /// Initial admission and both history directions share one engine call.
    pub(super) fn publish_sample(
        &mut self,
        candidate: &mut Project,
        id: u32,
        version: &SampleVersion,
    ) -> Result<(), SessionError> {
        self.next_trim_epoch()?;
        let index = self.channel_index(id)?;
        let current = &self.project.channels[index];
        let instance = self.trim_identity(id)?.instance;
        let base = |controller: &Controller| -> Result<[f32; sampler::SPEC.len()], SessionError> {
            if controller.channel_instance(ChannelId(id)) != Some(instance) {
                return Err(stale());
            }
            let row = controller
                .state()
                .channels
                .iter()
                .find(|c| c.id == ChannelId(id))
                .ok_or_else(stale)?;
            row.instrument.params().try_into().map_err(|_| stale())
        };
        let previous = base(&lock(&self.controller))?;
        let channel = &mut candidate.channels[index];
        // An unrelated live gesture can be newer than the project. Preserve
        // its base through the next paired trim, which sends every parameter.
        for (i, saved) in sampler_values(current).into_iter().enumerate() {
            if current.sampler_edit.is_some() && matches!(i, sampler::START | sampler::END) {
                continue;
            }
            if previous[i] != saved {
                channel.sampler.insert(PARAM_IDS[i].into(), previous[i]);
            }
        }
        for &(i, value) in &version.params {
            if let Some(value) = value {
                channel.sampler.insert(PARAM_IDS[i].into(), value);
            } else {
                channel.sampler.remove(PARAM_IDS[i]);
            }
        }
        channel.sample.clone_from(&version.reference);
        let media = &version.media;
        version
            .edit
            .restore(channel, media.file.as_ref(), media.decoded.as_deref())
            .map_err(relink_error)?;
        let mut files = self.files.clone();
        let mut decoded = self.decoded.clone();
        let mut peaks = self.media_peaks.clone();
        media.install(&mut files, &mut decoded, &mut peaks);
        self.admit_media(&self.files, &self.decoded)?;
        let bank = if channel.recipe().is_some() {
            Some(
                crate::compile::prepare_bank(channel, media.decoded.as_ref(), &self.media_budget)
                    .map_err(mixer_error)?,
            )
        } else {
            None
        };
        let source = media
            .decoded
            .clone()
            .filter(|_| !channel.sampler_quarantined());
        let change = match (version.action, source) {
            (SampleAction::Replace, source) => Publication::Replace(source),
            (_, None) => Publication::Replace(None),
            (SampleAction::Relink, Some(source)) => Publication::Relink(source),
            (SampleAction::Edit(_), Some(source)) if current.sampler_quarantined() => {
                Publication::Relink(source)
            }
            (SampleAction::Edit(_), Some(_)) => Publication::Edit,
        };
        let mut values = sampler_values(channel);
        if channel.sampler_edit.is_some() {
            values[sampler::START] = 0.;
            values[sampler::END] = 1.;
        }
        let changes: Vec<_> = values
            .iter()
            .enumerate()
            .filter(|&(i, &v)| {
                v != previous[i]
                    || (matches!(change, Publication::Replace(_))
                        && matches!(i, sampler::START | sampler::END | sampler::LOOP_START))
            })
            .map(|(i, &v)| (i as u32, v))
            .collect();
        self.admit_media(&files, &decoded)?;
        crate::validate_save(candidate, &files).map_err(SessionError::Save)?;
        if let Some(validate) = &self.precommit {
            validate(candidate).map_err(SessionError::InvalidValue)?;
        }
        self.prepare_song_with(candidate, &decoded)?;
        let mut controller = lock(&self.controller);
        if base(&controller)? != previous {
            return Err(stale());
        }
        controller.publish_sampler(ChannelId(id), instance, change, bank, &changes)?;
        drop(controller);
        self.files = files;
        self.decoded = decoded;
        self.media_peaks = peaks;
        Ok(())
    }
}
