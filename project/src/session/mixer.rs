use super::*;
use crate::compile::channel_setups;
use crate::mixer::{Level, Mode, Track};
use crate::mixer_compile::{compile_live, track_gain};
use crate::mixer_edit::{FaderMove, IdRef, MixerAck, MixerEdit, MixerView, valid_fader};
use grooviq_engine::mixer::MixSetup;
use grooviq_engine::{SongData, SourceEdit};

impl Session {
    pub(super) fn publish_prepared_candidate(
        &mut self,
        candidate: &Project,
        song: SongData,
        decoded: Option<&HashMap<u32, Arc<SampleBuf>>>,
    ) -> Result<(), SessionError> {
        // Preserve the return ramp even when the next edit removes a channel
        // before the neutral Master install reaches the audio thread.
        let routed = candidate.mixer.mode == Mode::LegacyDirect
            && (!self.live_faders.is_empty() || lock(&self.controller).master_ramp_pending());
        let (mut mix, gates) = compile_live(candidate, routed).map_err(mixer_error)?;
        if !self.live_faders.is_empty()
            && let MixSetup::Controlled { mix, .. } = &mut mix
        {
            for (track, gain) in candidate.mixer.tracks.iter().zip(&mut mix.gains) {
                if let Some(held) = self.live_faders.get(&track.id) {
                    let (level, pan) = held.target(track);
                    *gain = track_gain(track.id, level, pan);
                }
            }
        }
        let before: HashSet<_> = self.project.channels.iter().map(|c| c.id).collect();
        let after: HashSet<_> = candidate.channels.iter().map(|c| c.id).collect();
        let remove = self
            .project
            .channels
            .iter()
            .filter(|c| !after.contains(&c.id))
            .map(|c| ChannelId(c.id))
            .collect();
        let mut add = if after.is_subset(&before) {
            Vec::new()
        } else {
            channel_setups(candidate, decoded.unwrap_or(&self.decoded))
                .into_iter()
                .filter(|c| !before.contains(&c.id.0))
                .collect()
        };
        crate::compile::prepare_samplers(candidate, &mut add, Some(&self.media_budget), None)
            .map_err(mixer_error)?;
        {
            let mut controller = lock(&self.controller);
            mix.check_sample_rate(controller.sample_rate())
                .map_err(|e| SessionError::InvalidValue(e.to_string()))?;
            let edit = SourceEdit {
                remove,
                add,
                timeline: Some(Self::timeline(candidate, song.clone())),
                mix,
            };
            if candidate.mixer.tracks.len() != self.project.mixer.tracks.len()
                && (!edit.add.is_empty() || !edit.remove.is_empty())
            {
                controller.set_sources_with_channel_strips(edit)?;
            } else {
                controller.set_sources_and_mix(edit)?;
            }
        }
        self.previews.retain(|(id, _), _| after.contains(id));
        self.live_faders.retain(|id, hold| {
            hold.retry = false;
            hold.active() && candidate.mixer.tracks.iter().any(|t| t.id == *id)
        });
        self.channel_gates = gates;
        self.compiled_song = song;
        self.song_error = None;
        Ok(())
    }
}

impl Session {
    /// The generation and revision of the mixer view, without cloning its contents.
    pub fn mixer_stamp(&self) -> (u64, u64) {
        (self.generation, self.arrangement_revision)
    }

    pub fn mixer_view(&self) -> MixerView {
        let (generation, revision) = self.mixer_stamp();
        let mut mixer = self.project.mixer.clone();
        let channels: HashMap<_, _> = self.project.channels.iter().map(|c| (c.id, c)).collect();
        for track in &mut mixer.tracks {
            if let Some(channel) = track.auto_channel.and_then(|id| channels.get(&id)) {
                track.follow(channel);
            }
        }
        MixerView {
            generation,
            revision,
            mixer,
        }
    }

    pub fn edit_mixer(
        &mut self,
        generation: u64,
        revision: u64,
        ops: Vec<MixerEdit>,
        now: Instant,
    ) -> Result<MixerAck, SessionError> {
        // SetFader carries a pair even when just one field was edited. An
        // explicit reset to the stored pair ends both previews.
        let mut previous = BTreeMap::new();
        for op in &ops {
            if let MixerEdit::SetFader {
                track: IdRef::Id(id),
                level,
                pan,
            } = op
                && let Some(held) = self.live_faders.get_mut(id)
                && let Some(track) = self.project.mixer.tracks.iter().find(|t| t.id == *id)
            {
                previous.entry(*id).or_insert(*held);
                let level_changed = *level != track.level;
                let pan_changed = *pan != track.pan;
                if level_changed || !pan_changed {
                    held.level = Field::Idle;
                }
                if pan_changed || !level_changed {
                    held.pan = Field::Idle;
                }
            }
        }
        let result = self.apply_mixer(generation, revision, ops, now);
        match &result {
            Err(_) => self.live_faders.extend(previous),
            Ok(ack) if !ack.changed => {
                for id in previous.into_keys() {
                    let held = self.live_faders[&id];
                    self.restore_fader(id, held)?;
                }
            }
            Ok(_) => {}
        }
        result
    }

    fn apply_mixer(
        &mut self,
        generation: u64,
        revision: u64,
        ops: Vec<MixerEdit>,
        now: Instant,
    ) -> Result<MixerAck, SessionError> {
        self.arrangement_stamp(generation, revision)
            .map_err(SessionError::InvalidValue)?;
        let playlist_pages_unchanged = ops.iter().all(|op| {
            matches!(
                op,
                MixerEdit::SetFader { .. }
                    | MixerEdit::SetTrackMute { .. }
                    | MixerEdit::SetTrackSolo { .. }
            )
        });
        let mut candidate = self.project.clone();
        let created_ids =
            crate::mixer_edit::apply(&mut candidate, ops).map_err(SessionError::InvalidValue)?;
        let change = crate::arrangement_history::Change::between(&self.project, &candidate);
        if change.mixer.is_none() {
            return Ok(MixerAck {
                state: self.mixer_view(),
                created_ids: Vec::new(),
                changed: false,
            });
        }
        let mut histories = self.staged_histories();
        histories.clear_redo();
        histories.protected.insert(change.order);
        histories.arrangement.undo.push(change);
        self.admit_histories(&mut histories)?;

        self.publish_candidate(&candidate)?;
        self.project = candidate;
        self.install_histories(histories);
        if playlist_pages_unchanged {
            self.changed_without_playlist_pages(true, now);
        } else {
            self.changed(true, now);
        }
        Ok(MixerAck {
            state: self.mixer_view(),
            created_ids,
            changed: true,
        })
    }
}

/// A released value stays audible until its edit is admitted. A newer
/// gesture on that field supersedes it without disturbing its sibling.
#[derive(Clone, Copy, Default)]
enum Field<T> {
    #[default]
    Idle,
    Held(T),
    Released(T, Instant),
}

impl<T> Field<T> {
    fn value(self, stored: T) -> T {
        match self {
            Self::Idle => stored,
            Self::Held(v) | Self::Released(v, _) => v,
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct LiveFader {
    level: Field<Level>,
    pan: Field<f32>,
    retry: bool,
}

impl LiveFader {
    fn active(self) -> bool {
        !matches!((self.level, self.pan), (Field::Idle, Field::Idle))
    }

    fn target(self, track: &Track) -> (Level, f32) {
        (self.level.value(track.level), self.pan.value(track.pan))
    }

    fn change(&mut self, movement: FaderMove) {
        match movement {
            FaderMove::Level(value) => self.level = value.map_or(Field::Idle, Field::Held),
            FaderMove::Pan(value) => self.pan = value.map_or(Field::Idle, Field::Held),
        }
    }
}

fn temporary(error: &ControlError) -> bool {
    matches!(
        error,
        ControlError::Busy | ControlError::Full | ControlError::MixerMemoryBusy { .. }
    )
}

impl Session {
    fn fader_track(&self, id: u32) -> Result<&Track, SessionError> {
        self.project
            .mixer
            .tracks
            .iter()
            .find(|t| t.id == id)
            .ok_or_else(|| SessionError::InvalidValue(format!("Unknown mixer track {id}")))
    }

    /// Move one field, or restore its stored value on cancellation.
    pub fn fader_live(
        &mut self,
        generation: u64,
        id: u32,
        movement: FaderMove,
    ) -> Result<(), SessionError> {
        self.same_project(generation)?;
        let track = self.fader_track(id)?;
        let mut held = self.live_faders.get(&id).copied().unwrap_or_default();
        held.change(movement);
        let (level, pan) = held.target(track);
        if !valid_fader(level, pan) {
            return Err(SessionError::InvalidValue(
                "Invalid mixer level or pan".into(),
            ));
        }
        self.send_fader(id, held)
    }

    fn send_fader(&mut self, id: u32, mut held: LiveFader) -> Result<(), SessionError> {
        let (level, pan) = held.target(self.fader_track(id)?);
        let direct = self.project.mixer.mode == Mode::LegacyDirect;
        let mut controller = lock(&self.controller);
        let promote = matches!(controller.state().mix, MixSetup::LegacyDirect);
        let restore = direct && !held.active();
        // Direct projects need a neutral routing graph on the first move and
        // an acknowledged neutral install on cancellation. Moves between
        // them are ordinary ramp commands.
        let result = if promote && restore {
            Ok(())
        } else {
            let ready = if promote || restore {
                let (mix, _) = compile_live(&self.project, true).map_err(mixer_error)?;
                controller.set_mix(mix).map(|_| ())
            } else {
                Ok(())
            };
            ready.and_then(|()| {
                if restore {
                    Ok(())
                } else {
                    controller.send_at(0, Command::SetTrackGain(track_gain(id, level, pan)))
                }
            })
        };
        match result {
            Ok(()) => held.retry = false,
            Err(error) if temporary(&error) => held.retry = true,
            Err(error) => return Err(error.into()),
        }
        if held.active() || held.retry {
            self.live_faders.insert(id, held);
        } else {
            self.live_faders.remove(&id);
        }
        Ok(())
    }

    fn restore_fader(&mut self, id: u32, held: LiveFader) -> Result<(), SessionError> {
        if held.active() {
            self.live_faders.insert(id, held);
        } else {
            self.live_faders.remove(&id);
        }
        self.send_fader(id, held)
    }

    /// The page that owned these gestures is gone. Keep accepted releases
    /// waiting for engine admission, and retry restores on the ordinary poll.
    pub fn cancel_fader_previews(&mut self) {
        let ids: Vec<_> = self.live_faders.keys().copied().collect();
        for id in ids {
            let mut held = self.live_faders[&id];
            if matches!(held.level, Field::Held(_)) {
                held.level = Field::Idle;
            }
            if matches!(held.pan, Field::Held(_)) {
                held.pan = Field::Idle;
            }
            let _ = self.restore_fader(id, held);
        }
    }

    pub(super) fn retry_faders(&mut self) {
        let retry: Vec<_> = self
            .live_faders
            .iter()
            .filter(|(_, h)| {
                h.retry
                    || matches!(h.level, Field::Released(..))
                    || matches!(h.pan, Field::Released(..))
            })
            .map(|(&id, &h)| (id, h))
            .collect();
        for (id, held) in retry {
            if let Field::Released(level, now) = held.level {
                let _ = self.release_fader(self.generation, id, FaderMove::Level(Some(level)), now);
            }
            if let Field::Released(pan, now) = held.pan {
                let _ = self.release_fader(self.generation, id, FaderMove::Pan(Some(pan)), now);
            }
            // Either successful edit already published all outstanding moves.
            if let Some(&current) = self.live_faders.get(&id)
                && current.retry
            {
                let _ = self.send_fader(id, current);
            }
        }
    }

    /// The release is the latest edit, independent of the revision at pointer-down.
    /// Use the stored sibling for history and keep any sibling preview live.
    /// On temporary pressure the acknowledgement describes the unchanged
    /// project. The ordinary poll commits the release once the engine accepts it.
    pub fn release_fader(
        &mut self,
        generation: u64,
        id: u32,
        movement: FaderMove,
        now: Instant,
    ) -> Result<MixerAck, SessionError> {
        self.same_project(generation)?;
        let track = self.fader_track(id)?;
        let previous = self.live_faders.get(&id).copied();
        let mut held = previous.unwrap_or_default();
        let mut owed = held;
        let values = match movement {
            FaderMove::Level(value) => {
                held.level = Field::Idle;
                value.map(|level| {
                    owed.level = Field::Released(level, now);
                    (level, track.pan)
                })
            }
            FaderMove::Pan(value) => {
                held.pan = Field::Idle;
                value.map(|pan| {
                    owed.pan = Field::Released(pan, now);
                    (track.level, pan)
                })
            }
        };
        owed.retry |= previous.is_none_or(|old| old.target(track) != owed.target(track));
        if previous.is_some() {
            self.live_faders.insert(id, held);
        }
        let result = match values {
            None => Err(SessionError::InvalidValue("Missing fader value".into())),
            Some((level, pan)) => self.apply_mixer(
                generation,
                self.arrangement_revision,
                vec![MixerEdit::SetFader {
                    track: IdRef::Id(id),
                    level,
                    pan,
                }],
                now,
            ),
        };
        match &result {
            Ok(ack) if ack.changed => {}
            Err(SessionError::Engine(error)) if temporary(error) => {
                self.live_faders.insert(id, owed);
                return Ok(MixerAck {
                    state: self.mixer_view(),
                    created_ids: Vec::new(),
                    changed: false,
                });
            }
            _ if previous.is_some() => {
                // A failed restore must not replace the original refusal or
                // leave an inactive hold behind. send_fader retains queued retries.
                let restore = self.restore_fader(id, held);
                if result.is_ok() {
                    restore?;
                }
            }
            _ => {}
        }
        result
    }
}
