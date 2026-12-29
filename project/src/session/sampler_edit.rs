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
}

impl SamplerStamp {
    /// Analysis reads the original audio. An edit or its Undo only advances the edit epoch.
    pub fn same_source(&self, other: &Self) -> bool {
        self.channel == other.channel
            && self.identity.generation == other.identity.generation
            && self.identity.instance == other.identity.instance
            && self.identity.sample == other.identity.sample
    }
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

/// Capture the impact before a replacement starts decoding.
#[derive(Debug)]
pub struct SamplerReplacement {
    stamp: SamplerStamp,
    affected: usize,
}

impl SamplerReplacement {
    pub fn affected_notes(&self) -> usize {
        self.affected
    }
}

/// Approval applies to this exact map and the number of affected notes shown.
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

fn key_counts(project: &Project, channel: u32) -> [usize; 128] {
    let mut keys = [0; 128];
    for note in project
        .patterns
        .iter()
        .flat_map(|p| &p.notes)
        .filter(|n| n.channel == channel)
    {
        keys[note.key as usize] += 1;
    }
    keys
}

/// Owned input for a background plan. Only the original bytes are shared.
/// Apply still rechecks the stamp and affected notes against the live session.
pub struct SamplerPlanSnapshot {
    stamp: SamplerStamp,
    row: Channel,
    source: Option<(crate::SampleFile, u32, u64)>,
    keys: [usize; 128],
}

/// Independent of the live session while the decode worker inspects a relink.
pub struct SamplerRelinkSnapshot {
    stamp: SamplerStamp,
    owner: std::sync::Weak<Mutex<Controller>>,
    row: Channel,
    budget: grooviq_engine::media_budget::MediaBudget,
}

pub struct PreparedRelink {
    stamp: SamplerStamp,
    owner: std::sync::Weak<Mutex<Controller>>,
    file: crate::SampleFile,
    sample: Arc<SampleBuf>,
    sides: [SampleEdit; 2],
    bank: Option<RenderedBank>,
}

/// Only an accepted Whole edit which needs its own PCM gets a render job.
pub struct SamplerRender {
    row: Channel,
    sample: Arc<SampleBuf>,
    budget: grooviq_engine::media_budget::MediaBudget,
}

pub struct RenderedBank {
    source: std::sync::Weak<SampleBuf>,
    recipe: SamplerEdit,
    bank: Arc<sampler::RegionBank>,
}

impl SamplerRender {
    pub fn render(self, cancelled: &dyn Fn() -> bool) -> Result<RenderedBank, SessionError> {
        if cancelled() {
            return Err(stale());
        }
        let bank = crate::compile::prepare_bank_cancellable(
            &self.row,
            Some(&self.sample),
            &self.budget,
            cancelled,
        )
        .map_err(mixer_error);
        if cancelled() {
            return Err(stale());
        }
        Ok(RenderedBank {
            source: Arc::downgrade(&self.sample),
            recipe: self.row.recipe().expect("render has a recipe").clone(),
            bank: bank?,
        })
    }
}

impl SamplerRelinkSnapshot {
    pub fn edited(&self) -> bool {
        self.row.sampler_edit.is_some()
    }

    pub fn prepare(
        mut self,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<PreparedRelink, SessionError> {
        let sides = SampleEdit::relink_sides(&self.row, &file, cancelled);
        if cancelled() {
            return Err(stale());
        }
        let sides = sides.map_err(relink_error)?;
        sides[1]
            .restore(&mut self.row, Some(&file), Some(&sample))
            .map_err(relink_error)?;
        let bank = if self.row.recipe().is_some_and(|e| e.buffer_bytes() > 0) {
            Some(
                SamplerRender {
                    row: self.row,
                    sample: sample.clone(),
                    budget: self.budget,
                }
                .render(cancelled)?,
            )
        } else {
            None
        };
        Ok(PreparedRelink {
            stamp: self.stamp,
            owner: self.owner,
            file,
            sample,
            sides,
            bank,
        })
    }
}

/// Count this channel's notes across all patterns when the key assignment
/// changes or a trim cuts off or restores a hit. Direct mute and level edits
/// leave the assignment intact and take effect without confirmation.
fn affected(keys: &[usize; 128], row: &Channel, next: Option<&SamplerEdit>) -> usize {
    let old = row.recipe();
    let mode = old.map_or(Playback::Whole, |e| e.mode);
    if row.sampler_quarantined() || mode != next.map_or(Playback::Whole, |e| e.mode) {
        return keys.iter().sum();
    }
    let (Some(old), Some(new)) = (old, next) else {
        return 0;
    };
    match mode {
        Playback::Whole => 0,
        Playback::One(id) => {
            let playable = |e: &SamplerEdit| {
                e.map
                    .slices()
                    .iter()
                    .find(|s| s.id == id)
                    .is_some_and(|s| e.map.range_for_key(s.key).is_some())
            };
            if playable(old) == playable(new) {
                0
            } else {
                keys.iter().sum()
            }
        }
        Playback::Slices => {
            let assignments = |e: &SamplerEdit| {
                let mut keys = [None; 128];
                for slice in e.map.slices() {
                    keys[slice.key as usize] =
                        Some((slice.id, e.map.range_for_key(slice.key).is_some()));
                }
                keys
            };
            let (before, after) = (assignments(old), assignments(new));
            if before == after {
                return 0;
            }
            (0..128)
                .filter(|&i| before[i] != after[i])
                .map(|i| keys[i])
                .sum()
        }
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
        })
    }

    fn check_sampler(&self, stamp: &SamplerStamp) -> Result<&Channel, SessionError> {
        self.same_project(stamp.identity.generation)?;
        if self.trim_identity(stamp.channel)? != stamp.identity {
            return Err(stale());
        }
        Ok(&self.project.channels[self.channel_index(stamp.channel)?])
    }

    fn check_decision(
        &self,
        stamp: &SamplerStamp,
        recipe: Option<&SamplerEdit>,
        previewed: usize,
        decision: SamplerDecision,
    ) -> Result<Option<&Channel>, SessionError> {
        if decision == SamplerDecision::Discard {
            return Ok(None);
        }
        let row = self.check_sampler(stamp)?;
        if affected(&key_counts(&self.project, row.id), row, recipe) != previewed {
            return Err(invalid("The notes changed. Check the sound again."));
        }
        if previewed != 0 && decision != SamplerDecision::Confirm {
            return Err(invalid("Confirm how existing notes will play first."));
        }
        Ok(Some(row))
    }

    pub fn plan_sampler_edit(
        &self,
        stamp: &SamplerStamp,
        change: SamplerChange,
    ) -> Result<SamplerPlan, SessionError> {
        self.sampler_plan_snapshot(stamp)?.plan(change)
    }

    pub fn sampler_plan_snapshot(
        &self,
        stamp: &SamplerStamp,
    ) -> Result<SamplerPlanSnapshot, SessionError> {
        let row = self.check_sampler(stamp)?;
        let source = self
            .files
            .get(&row.id)
            .zip(self.decoded.get(&row.id))
            .map(|(file, pcm)| (file.clone(), pcm.rate as u32, pcm.len() as u64));
        Ok(SamplerPlanSnapshot {
            stamp: stamp.clone(),
            row: row.clone(),
            source,
            keys: key_counts(&self.project, row.id),
        })
    }
}

impl SamplerPlanSnapshot {
    pub fn plan(self, change: SamplerChange) -> Result<SamplerPlan, SessionError> {
        self.plan_cancellable(change, &|| false)
    }

    pub fn plan_cancellable(
        self,
        change: SamplerChange,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<SamplerPlan, SessionError> {
        let row = &self.row;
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
                    let (file, rate, frames) = self
                        .source
                        .ok_or_else(|| invalid("Relink this sample first."))?;
                    let mut edit = SamplerEdit::new_cancellable(&file, rate, frames, cancelled)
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
                    let used = self.keys[60..124]
                        .iter()
                        .enumerate()
                        .fold(0u64, |mask, (i, &count)| mask | (u64::from(count > 0) << i));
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
        let affected = affected(&self.keys, row, recipe.as_ref());
        Ok(SamplerPlan {
            stamp: self.stamp,
            recipe,
            mono,
            label,
            affected,
        })
    }
}

impl Session {
    pub fn sampler_render(
        &self,
        plan: &SamplerPlan,
    ) -> Result<Option<SamplerRender>, SessionError> {
        let Some(edit) = plan.recipe().filter(|e| e.buffer_bytes() != 0) else {
            return Ok(None);
        };
        let current = self.check_sampler(&plan.stamp)?;
        if current.recipe() == Some(edit) {
            return Ok(None);
        }
        let mut row = current.clone();
        row.sampler_edit = Some(Box::new(edit.clone().into()));
        let sample = self.sample(row.id).ok_or_else(stale)?;
        Ok(Some(SamplerRender {
            row,
            sample,
            budget: self.media_budget(),
        }))
    }

    pub fn apply_sampler_edit(
        &mut self,
        plan: SamplerPlan,
        decision: SamplerDecision,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        self.apply_sampler_edit_with_bank(plan, decision, now, None)
    }

    pub fn apply_sampler_edit_with_bank(
        &mut self,
        plan: SamplerPlan,
        decision: SamplerDecision,
        now: Instant,
        bank: Option<RenderedBank>,
    ) -> Result<ProjectView, SessionError> {
        let Some(row) =
            self.check_decision(&plan.stamp, plan.recipe.as_ref(), plan.affected, decision)?
        else {
            return Ok(self.view());
        };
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
        self.commit_sample(row.id, [before, after], now, bank)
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
        bank: Option<RenderedBank>,
    ) -> Result<ProjectView, SessionError> {
        self.arrangement_stamp(self.generation, self.arrangement_revision)
            .map_err(SessionError::InvalidValue)?;
        self.commit_control_with_bank(Control::Sample(channel, Box::new(sides)), bank)?;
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
        let prepared = self
            .sampler_relink_snapshot(stamp)?
            .prepare(file, sample, &|| false)?;
        self.apply_sampler_relink(prepared, path, now)
    }

    pub fn sampler_relink_snapshot(
        &self,
        stamp: &SamplerStamp,
    ) -> Result<SamplerRelinkSnapshot, SessionError> {
        Ok(SamplerRelinkSnapshot {
            row: self.check_sampler(stamp)?.clone(),
            stamp: stamp.clone(),
            owner: Arc::downgrade(&self.controller),
            budget: self.media_budget(),
        })
    }

    pub fn apply_sampler_relink(
        &mut self,
        prepared: PreparedRelink,
        path: &Path,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let PreparedRelink {
            stamp,
            owner,
            file,
            sample,
            sides: [old, new],
            bank,
        } = prepared;
        if !owner.ptr_eq(&Arc::downgrade(&self.controller)) {
            return Err(stale());
        }
        let row = self.check_sampler(&stamp)?;
        if row.sampler_edit.is_none()
            && self
                .files
                .get(&row.id)
                .is_some_and(|old| old.bytes != file.bytes)
        {
            let plan = self.plan_sampler_replacement(&stamp)?;
            return self.replace_sampler_sound(
                plan,
                SamplerDecision::Apply,
                path,
                file,
                sample,
                now,
            );
        }
        let before = self.sample_version(row, SampleAction::Relink, old);
        let after =
            SampleVersion::new_source(row.id, SampleAction::Relink, path, file, sample, new);
        self.commit_sample(row.id, [before, after], now, bank)
    }

    pub fn plan_sampler_replacement(
        &self,
        stamp: &SamplerStamp,
    ) -> Result<SamplerReplacement, SessionError> {
        let row = self.check_sampler(stamp)?;
        Ok(SamplerReplacement {
            stamp: stamp.clone(),
            affected: affected(&key_counts(&self.project, row.id), row, None),
        })
    }

    /// Explicit replacement clears sound-relative edits and markers in one step.
    pub fn replace_sampler_sound(
        &mut self,
        plan: SamplerReplacement,
        decision: SamplerDecision,
        path: &Path,
        file: crate::SampleFile,
        sample: Arc<SampleBuf>,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let Some(row) = self.check_decision(&plan.stamp, None, plan.affected, decision)? else {
            return Ok(self.view());
        };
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
        self.commit_sample(row.id, [before, after], now, None)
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
        prepared: Option<RenderedBank>,
    ) -> Result<(), SessionError> {
        self.next_trim_epoch()?;
        let index = self.channel_index(id)?;
        let current = &self.project.channels[index];
        let instance = self.trim_identity(id)?.instance;
        let channel = &mut candidate.channels[index];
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
        let bank = if let Some(rendered) = prepared {
            if channel.recipe() != Some(&rendered.recipe)
                || media
                    .decoded
                    .as_ref()
                    .is_none_or(|pcm| !rendered.source.ptr_eq(&Arc::downgrade(pcm)))
            {
                return Err(stale());
            }
            self.media_budget
                .sample(rendered.bank.audio())
                .map_err(|e| invalid(&e.to_string()))?;
            Some(rendered.bank)
        } else if channel.recipe().is_some() {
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
        // A live drag is a preview, not part of this history step. Only
        // publish the controls owned by this operation. When removing a bank,
        // restore both legacy markers even if its displayed trim was identical.
        let mut previous = sampler_values(current);
        // Restoring silence uses Replace(None), which resets these markers
        // even on Undo of a relink. Keep non-default positions for Redo.
        if matches!(change, Publication::Replace(None)) {
            for i in [sampler::START, sampler::END, sampler::LOOP_START] {
                previous[i] = sampler::SPEC[i].2;
            }
        }
        let restore_trim = current.sampler_edit.is_some() && channel.sampler_edit.is_none();
        let changes: Vec<_> = sampler_values(channel)
            .into_iter()
            .enumerate()
            .filter(|&(i, value)| {
                value != previous[i]
                    || version.params.iter().any(|&(at, _)| at == i)
                    || (restore_trim && matches!(i, sampler::START | sampler::END))
            })
            .map(|(i, value)| (i as u32, value))
            .collect();
        self.admit_media(&files, &decoded)?;
        crate::validate_save(candidate, &files).map_err(SessionError::Save)?;
        if let Some(validate) = &self.precommit {
            validate(candidate).map_err(SessionError::InvalidValue)?;
        }
        self.prepare_song_with(candidate, &decoded)?;
        lock(&self.controller).publish_sampler(ChannelId(id), instance, change, bank, &changes)?;
        self.files = files;
        self.decoded = decoded;
        self.media_peaks = peaks;
        Ok(())
    }
}

#[test]
fn admission_uses_the_rendered_bank_itself() {
    let (controller, _processor) = grooviq_engine::engine(grooviq_engine::EngineConfig {
        sample_rate: 48000.,
    });
    let controller = Arc::new(Mutex::new(controller));
    let mut s = Session::new(controller.clone());
    let file = crate::SampleFile {
        name: "blip.flac".into(),
        bytes: Arc::new(include_bytes!("../../../engine/tests/data/blip.flac").to_vec()),
    };
    let pcm = grooviq_engine::decode_sample(&file.bytes, Some("flac"), 600.).unwrap();
    let now = Instant::now();
    let id = s
        .add_channel(Path::new("blip.flac"), file.clone(), Arc::new(pcm), now)
        .unwrap()
        .channels[0]
        .id;
    let change = SamplerChange::Settings(vec![(
        0,
        SliceSettings {
            reverse: true,
            ..Default::default()
        },
    )]);
    let plan = s
        .plan_sampler_edit(&s.sampler_stamp(id).unwrap(), change)
        .unwrap();
    let rendered = s
        .sampler_render(&plan)
        .unwrap()
        .unwrap()
        .render(&|| false)
        .unwrap();
    let expected = Arc::downgrade(&rendered.bank);
    s.apply_sampler_edit_with_bank(plan, SamplerDecision::Apply, now, Some(rendered))
        .unwrap();
    let admitted = || {
        let c = lock(&controller);
        Arc::downgrade(c.state().channels[0].instrument.sampler_revision().unwrap())
    };
    assert!(expected.ptr_eq(&admitted()));

    let pcm = grooviq_engine::decode_sample(&file.bytes, Some("flac"), 600.).unwrap();
    let relink = s
        .sampler_relink_snapshot(&s.sampler_stamp(id).unwrap())
        .unwrap()
        .prepare(file, Arc::new(pcm), &|| false)
        .unwrap();
    let expected = Arc::downgrade(&relink.bank.as_ref().unwrap().bank);
    s.apply_sampler_relink(relink, Path::new("other/blip.flac"), now)
        .unwrap();
    assert!(expected.ptr_eq(&admitted()));
}
