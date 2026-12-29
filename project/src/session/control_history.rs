//! Small exact inverses for committed controls. A running parameter gesture
//! reaches the engine via param_live and contributes only its final edit here.
use super::*;
use crate::arrangement_history::{Change, Histories, MediaVersion};
use crate::sampler_edit::SampleEdit;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SampleAction {
    Edit(&'static str),
    Relink,
    Replace,
}

#[derive(Debug)]
pub(crate) struct SampleVersion {
    pub(super) action: SampleAction,
    pub(super) params: Box<[(usize, Option<f32>)]>,
    pub(super) reference: Option<SampleRef>,
    pub(super) media: MediaVersion,
    pub(super) edit: SampleEdit,
}

#[derive(Debug)]
pub(crate) struct Patch {
    name: Option<String>,
    values: Vec<(String, f32)>,
}

#[derive(Debug)]
pub(crate) struct ParamChange {
    at: usize,
    values: [Option<f32>; 2],
}

#[derive(Debug)]
pub(crate) enum Control {
    Mix(u32, [ChannelMix; 2]),
    Params(u32, InstrumentKind, Box<[ParamChange]>),
    Preset(u32, [Patch; 2]),
    Choke(u32, [u8; 2]),
    Tempo([f32; 2]),
    Rename(u32, [String; 2]),
    Swing(u32, [f32; 2]),
    Key([Option<ProjectKey>; 2]),
    Sample(u32, Box<[SampleVersion; 2]>),
}

impl Control {
    pub(crate) fn pattern(&self) -> Option<u32> {
        match self {
            Self::Swing(id, _) | Self::Rename(id, _) => Some(*id),
            _ => None,
        }
    }

    pub(crate) fn bytes(&self) -> usize {
        let extra = match self {
            Self::Params(_, _, changes) => std::mem::size_of_val(changes.as_ref()),
            Self::Preset(_, patches) => patches
                .iter()
                .map(|p| {
                    p.name.as_ref().map_or(0, String::capacity)
                        + p.values.capacity() * std::mem::size_of::<(String, f32)>()
                        + p.values.iter().map(|(k, _)| k.capacity()).sum::<usize>()
                })
                .sum(),
            Self::Sample(_, versions) => {
                std::mem::size_of_val(versions.as_ref())
                    + versions
                        .iter()
                        .map(|v| {
                            v.reference.as_ref().map_or(0, |r| {
                                r.path.capacity() + r.file.as_ref().map_or(0, String::capacity)
                            }) + v.media.file.as_ref().map_or(0, |f| f.name.capacity())
                                + v.edit.retained_bytes()
                                + std::mem::size_of_val(v.params.as_ref())
                        })
                        .sum::<usize>()
            }
            Self::Rename(_, names) => names.iter().map(String::capacity).sum(),
            Self::Key(keys) => keys.iter().flatten().map(|k| k.scale.capacity()).sum(),
            _ => 0,
        };
        std::mem::size_of::<Self>() + extra
    }

    pub(super) fn target_value(&self, undo: bool) -> Option<HistoryValue> {
        let side = usize::from(!undo);
        Some(match self {
            Self::Params(_, kind, changes) => HistoryValue::Instrument {
                instrument: match kind {
                    InstrumentKind::Synth => ChannelKind::Synth,
                    InstrumentKind::Sampler => ChannelKind::Sampler,
                },
                values: changes
                    .iter()
                    .map(|change| InstrumentParam {
                        param: parameter(*kind, change.at).into(),
                        value: change.values[side].unwrap_or(kind.spec()[change.at].2),
                    })
                    .collect(),
            },
            Self::Mix(_, values) => {
                let v = values[side];
                HistoryValue::Mix {
                    volume: v.volume,
                    pan: v.pan,
                    mute: v.mute,
                    solo: v.solo,
                }
            }
            Self::Tempo(values) => HistoryValue::Tempo { bpm: values[side] },
            Self::Swing(_, values) => HistoryValue::Swing {
                swing: values[side],
            },
            Self::Key(values) => HistoryValue::Key {
                key: values[side].clone(),
            },
            Self::Choke(_, values) => HistoryValue::Choke {
                group: values[side],
            },
            Self::Preset(_, values) => HistoryValue::Preset {
                name: values[side].name.clone(),
            },
            Self::Rename(_, values) => HistoryValue::Rename {
                name: values[side].clone(),
            },
            Self::Sample(..) => return None,
        })
    }

    pub(crate) fn label(&self, project: &Project) -> (String, Option<u32>) {
        let (id, what) = match self {
            Self::Mix(id, [old, new]) => (
                *id,
                match (
                    old.volume != new.volume,
                    old.pan != new.pan,
                    old.mute != new.mute,
                    old.solo != new.solo,
                ) {
                    (true, false, false, false) => "Volume",
                    (false, true, false, false) => "Pan",
                    (false, false, true, false) => {
                        if new.mute {
                            "Mute"
                        } else {
                            "Unmute"
                        }
                    }
                    (false, false, false, true) => {
                        if new.solo {
                            "Solo"
                        } else {
                            "Unsolo"
                        }
                    }
                    _ => "Mix",
                }
                .to_owned(),
            ),
            Self::Params(id, kind, changes) => {
                let mut name = parameter(*kind, changes[0].at).replace('_', " ");
                name[..1].make_ascii_uppercase();
                (*id, name)
            }
            Self::Sample(id, sides) => {
                let name = match sides[1].action {
                    SampleAction::Edit(name) => name,
                    SampleAction::Relink => "Relink sample",
                    SampleAction::Replace => "Replace sample",
                };
                (*id, name.into())
            }
            Self::Preset(id, _) => (*id, "Preset".into()),
            Self::Choke(id, _) => (*id, "Choke group".into()),
            Self::Tempo([_, bpm]) => return (format!("Tempo {bpm}"), None),
            Self::Swing(_, [_, swing]) => return (format!("Swing {:.0}%", swing * 100.0), None),
            Self::Rename(_, [old, new]) => return (format!("Rename {old} to {new}"), None),
            Self::Key(_) => return ("Project key".into(), None),
        };
        let name = project
            .channels
            .iter()
            .find(|c| c.id == id)
            .map_or("channel", |c| c.name.as_str());
        let label = if matches!(what.as_str(), "Mute" | "Unmute" | "Solo" | "Unsolo") {
            format!("{what} {name}")
        } else {
            format!("{what} of {name}")
        };
        (label, Some(id))
    }
}

fn parameter(kind: InstrumentKind, index: usize) -> &'static str {
    match kind {
        InstrumentKind::Synth => synth::PARAM_IDS[index],
        InstrumentKind::Sampler => PARAM_IDS[index],
    }
}

impl Session {
    pub(super) fn commit_control(&mut self, control: Control) -> Result<bool, SessionError> {
        self.commit_control_with_bank(control, None)
    }

    // The prepared audio is consumed on admission, never retained by Undo.
    pub(super) fn commit_control_with_bank(
        &mut self,
        control: Control,
        bank: Option<RenderedBank>,
    ) -> Result<bool, SessionError> {
        let control = Arc::new(control);
        let mut histories = self.staged_histories();
        histories.clear_redo_preserving_takes();
        let order = crate::undo::next_order();
        histories.protected.insert(order);
        histories.arrangement.undo.push(Change {
            control: Some(control.clone()),
            order,
            ..Change::default()
        });
        self.publish_control(&control, false, histories, bank)?;
        Ok(true)
    }

    pub(super) fn publish_control(
        &mut self,
        control: &Control,
        undo: bool,
        mut histories: Histories,
        bank: Option<RenderedBank>,
    ) -> Result<(), SessionError> {
        let side = usize::from(!undo);
        self.admit_histories(&mut histories)?;
        let mut candidate = self.project.clone();
        let mut trim = None;
        match control {
            Control::Mix(id, values) => {
                let mix = values[side];
                let c = &mut candidate.channels[self.channel_index(*id)?];
                (c.volume, c.pan, c.mute, c.solo) = (mix.volume, mix.pan, mix.mute, mix.solo);
                self.admit(&candidate)?;
                // Keep previews of untouched knobs out of the stored inverse.
                let mut controller = lock(&self.controller);
                let live = live_mix(&controller, *id)?;
                let mut heard = mix;
                let held = |field| {
                    self.previews
                        .get(&(*id, field))
                        .is_some_and(|p| !p.restoring)
                };
                if held(RestoreField::Volume) && values[0].volume == values[1].volume {
                    heard.volume = live.volume;
                }
                if held(RestoreField::Pan) && values[0].pan == values[1].pan {
                    heard.pan = live.pan;
                }
                controller.send_at(
                    0,
                    Command::SetChannelMix {
                        channel: ChannelId(*id),
                        mix: heard,
                    },
                )?;
            }
            Control::Params(id, kind, changes) => {
                let c = &mut candidate.channels[self.channel_index(*id)?];
                if c.instrument != *kind {
                    return Err(SessionError::UnknownChannel(*id));
                }
                let params = match kind {
                    InstrumentKind::Sampler => &mut c.sampler,
                    InstrumentKind::Synth => &mut c.synth,
                };
                let mut batch = Vec::with_capacity(changes.len());
                for change in changes {
                    let key = parameter(*kind, change.at);
                    let value = change.values[side];
                    if let Some(value) = value {
                        params.insert(key.into(), value);
                    } else {
                        params.remove(key);
                    }
                    if *kind == InstrumentKind::Sampler && matches!(key, "start" | "end") {
                        trim = Some((*id, false));
                    }
                    batch.push((change.at as u32, value.unwrap_or(kind.spec()[change.at].2)));
                }
                if trim.is_some() {
                    self.require_legacy_trim(*id)?;
                    self.next_trim_epoch()?;
                }
                self.admit(&candidate)?;
                lock(&self.controller).set_channel_params(ChannelId(*id), &batch)?;
            }
            Control::Choke(id, values) => {
                let group = values[side];
                candidate.channels[self.channel_index(*id)?].choke = group;
                self.admit(&candidate)?;
                self.send(Command::SetChoke {
                    channel: ChannelId(*id),
                    group,
                })?;
            }
            Control::Preset(id, patches) => {
                let c = &mut candidate.channels[self.channel_index(*id)?];
                let patch = &patches[side];
                c.synth = patch.values.iter().cloned().collect();
                c.preset.clone_from(&patch.name);
                let values: Vec<_> = (0u32..).zip(synth_values(c)).collect();
                self.admit(&candidate)?;
                lock(&self.controller).set_channel_params(ChannelId(*id), &values)?;
            }
            Control::Sample(id, versions) => {
                let version = &versions[side];
                self.publish_sample(&mut candidate, *id, version, bank)?;
                trim = Some((*id, !matches!(version.action, SampleAction::Edit(_))));
            }
            Control::Swing(id, values) => {
                let pattern = candidate
                    .patterns
                    .iter_mut()
                    .find(|p| p.id == *id)
                    .ok_or_else(|| {
                        SessionError::InvalidValue("The pattern no longer exists.".into())
                    })?;
                pattern.swing = values[side];
                pattern.revision = pattern.revision.checked_add(1).ok_or_else(|| {
                    SessionError::InvalidValue("Pattern revisions exhausted".into())
                })?;
                let song = self.admit(&candidate)?;
                lock(&self.controller).set_timeline(Self::timeline(&candidate, song.clone()))?;
                self.compiled_song = song;
                self.song_error = None;
            }
            Control::Rename(id, names) => {
                let pattern = candidate
                    .patterns
                    .iter_mut()
                    .find(|p| p.id == *id)
                    .ok_or_else(|| {
                        SessionError::InvalidValue("The pattern no longer exists.".into())
                    })?;
                pattern.name.clone_from(&names[side]);
                self.admit(&candidate)?;
                self.patterns_revision += 1;
            }
            Control::Tempo(values) => {
                candidate.bpm = values[side];
                crate::file::validate_scalar_edit(&candidate, &self.files)
                    .map_err(SessionError::Save)?;
                if let Some(validate) = &self.precommit {
                    validate(&candidate).map_err(SessionError::InvalidValue)?;
                }
                let song = self.prepare_song(&candidate)?;
                lock(&self.controller).set_timeline(Self::timeline(&candidate, song.clone()))?;
                self.compiled_song = song;
                self.song_error = None;
            }
            Control::Key(values) => {
                candidate.key.clone_from(&values[side]);
                self.admit(&candidate)?;
            }
        }
        self.project = candidate;
        self.install_histories(histories);
        if let Some((id, sample_changed)) = trim {
            self.invalidate_trim(id, sample_changed);
        }
        Ok(())
    }

    pub(super) fn commit_parameter(
        &mut self,
        channel: u32,
        param: String,
        value: f32,
        sampler_only: bool,
    ) -> Result<bool, SessionError> {
        let c = &self.project.channels[self.channel_index(channel)?];
        let kind = c.instrument;
        if sampler_only && kind != InstrumentKind::Sampler {
            return Err(SessionError::Engine(ControlError::WrongInstrument));
        }
        let at = param_index(kind, &param)?;
        let (min, max, _) = kind.spec()[at];
        let value = finite(value, &format!("{} value", device(kind)))?.clamp(min, max);
        self.commit_parameters(channel, &[InstrumentParam { param, value }])
    }

    pub(super) fn commit_parameters(
        &mut self,
        channel: u32,
        values: &[InstrumentParam],
    ) -> Result<bool, SessionError> {
        if !(1..=MAX_GESTURE_PARAMS).contains(&values.len()) {
            return Err(SessionError::InvalidValue(
                "A gesture needs one to eight parameters.".into(),
            ));
        }
        let c = &self.project.channels[self.channel_index(channel)?];
        let kind = c.instrument;
        let stored = match kind {
            InstrumentKind::Sampler => &c.sampler,
            InstrumentKind::Synth => &c.synth,
        };
        let mut changes = Vec::with_capacity(values.len());
        for (i, InstrumentParam { param, value }) in values.iter().enumerate() {
            let at = param_index(kind, param)?;
            let (min, max, _) = kind.spec()[at];
            if !(min..=max).contains(value) || values[..i].iter().any(|v| v.param == *param) {
                return Err(SessionError::InvalidValue(format!(
                    "Invalid or repeated parameter {param}."
                )));
            }
            let old = stored.get(param).copied();
            if old != Some(*value) {
                changes.push(ParamChange {
                    at,
                    values: [old, Some(*value)],
                });
            }
        }
        if changes.is_empty() {
            return Ok(false);
        }
        self.commit_control(Control::Params(channel, kind, changes.into_boxed_slice()))
    }

    pub(super) fn commit_preset(
        &mut self,
        channel: u32,
        preset: String,
    ) -> Result<bool, SessionError> {
        let c = &self.project.channels[self.channel_index(channel)?];
        if c.instrument != InstrumentKind::Synth {
            return Err(SessionError::InvalidValue(format!(
                "{} is not a synth channel.",
                c.name
            )));
        }
        let values = by_param_id(&synth_preset(&preset)?);
        if c.synth == values && c.preset.as_ref() == Some(&preset) {
            return Ok(false);
        }
        self.commit_control(Control::Preset(
            channel,
            [
                Patch {
                    name: c.preset.clone(),
                    values: c.synth.iter().map(|(k, v)| (k.clone(), *v)).collect(),
                },
                Patch {
                    name: Some(preset),
                    values: values.into_iter().collect(),
                },
            ],
        ))
    }
}
