use super::*;
use crate::compile::channel_setups;
use crate::mixer::{Level, Mixer, Mode, Track};
use crate::mixer_compile::{compile_live, track_gain};
use crate::mixer_edit::{
    FaderMove, FaderRelease, FaderRetry, IdRef, MixerAck, MixerEdit, MixerView, valid_fader,
};
use grooviq_engine::mixer::{ChannelGates, MixSetup, MixerControls, RoutedMix};
use grooviq_engine::{SongData, SourceEdit};

// A control-only edit cannot change the playback schedule. Check both the
// stored delta and the actual routed graph, including live preview overlays.
fn controls_only(before: &Mixer, after: &Mixer, previous: &MixSetup, next: &MixSetup) -> bool {
    let Mixer {
        mode,
        tracks,
        sends,
        sidechains,
        sources,
        next_track_id,
        next_insert_id,
        next_send_id,
    } = before;
    if *mode != Mode::Routed
        || after.mode != *mode
        || *sends != after.sends
        || *sidechains != after.sidechains
        || *sources != after.sources
        || *next_track_id != after.next_track_id
        || *next_insert_id != after.next_insert_id
        || *next_send_id != after.next_send_id
        || tracks.len() != after.tracks.len()
    {
        return false;
    }
    if !tracks.iter().zip(&after.tracks).all(|(track, new)| {
        let Track {
            id,
            name,
            auto_channel,
            color,
            output,
            inserts,
            level: _,
            pan: _,
            mute: _,
            solo: _,
        } = track;
        *id == new.id
            && *name == new.name
            && *auto_channel == new.auto_channel
            && *color == new.color
            && *output == new.output
            && *inserts == new.inserts
    }) {
        return false;
    }
    let MixSetup::Controlled {
        mix: RoutedMix {
            mixer,
            devices,
            gains: _,
        },
        controls:
            MixerControls {
                bypass,
                muted_detectors,
                muted_tracks: _,
                soloed_tracks: _,
            },
    } = previous
    else {
        return false;
    };
    let MixSetup::Controlled { mix, controls } = next else {
        return false;
    };
    *mixer == mix.mixer
        && *devices == mix.devices
        && *bypass == controls.bypass
        && *muted_detectors == controls.muted_detectors
}

impl Session {
    fn candidate_mix(&self, candidate: &Project) -> Result<(MixSetup, ChannelGates), SessionError> {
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
        Ok((mix, gates))
    }

    fn accept_mix(&mut self, candidate: &Project, gates: ChannelGates) {
        self.live_faders.retain(|id, hold| {
            hold.retry = false;
            hold.active() && candidate.mixer.tracks.iter().any(|t| t.id == *id)
        });
        self.channel_gates = gates;
    }

    // Only the mixer edit path and a proven mixer-only history step enter here.
    pub(super) fn publish_mixer(&mut self, candidate: &Project) -> Result<(), SessionError> {
        if self.song_error.is_some()
            || self.compiled_song.arrangement.notes.len() > self.song_note_limit
            || self.project.mixer.mode != Mode::Routed
            || candidate.mixer.mode != Mode::Routed
        {
            return self.publish_candidate(candidate);
        }
        self.arrangement_stamp(self.generation, self.arrangement_revision)
            .map_err(SessionError::InvalidValue)?;
        self.validate_candidate(candidate)?;
        let (mix, gates) = self.candidate_mix(candidate)?;
        let mut controller = lock(&self.controller);
        // The edit cannot change notes or clips. Check the installed bank by
        // identity so the controller lock never covers a walk over decoded PCM.
        let state = controller.state();
        if !controls_only(&self.project.mixer, &candidate.mixer, &state.mix, &mix)
            || !state.song.audio.shares_bank(&self.compiled_song.audio)
            || state.bpm != candidate.bpm
        {
            drop(controller);
            let song = self.prepare_song(candidate)?;
            return self.publish_prepared_candidate(candidate, song, None);
        }
        mix.check_sample_rate(controller.sample_rate())
            .map_err(|e| SessionError::InvalidValue(e.to_string()))?;
        controller.set_mix(mix)?;
        drop(controller);
        self.accept_mix(candidate, gates);
        Ok(())
    }

    pub(super) fn publish_prepared_candidate(
        &mut self,
        candidate: &Project,
        song: SongData,
        decoded: Option<&HashMap<u32, Arc<SampleBuf>>>,
    ) -> Result<(), SessionError> {
        let (mix, gates) = self.candidate_mix(candidate)?;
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
        self.accept_mix(candidate, gates);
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
                    held.level = None;
                }
                if pan_changed || !level_changed {
                    held.pan = None;
                }
            }
        }
        let result = self.apply_mixer(generation, revision, ops, now);
        match &result {
            Err(_) => self.live_faders.extend(previous),
            Ok(ack) if !ack.changed => {
                for id in previous.into_keys() {
                    let held = self.live_faders[&id];
                    let _ = self.restore_fader(id, held);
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

        self.publish_mixer(&candidate)?;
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

#[derive(Clone, Copy, Default)]
pub(super) struct LiveFader {
    level: Option<Level>,
    pan: Option<f32>,
    retry: bool,
}

impl LiveFader {
    fn active(self) -> bool {
        self.level.is_some() || self.pan.is_some()
    }

    fn target(self, track: &Track) -> (Level, f32) {
        (
            self.level.unwrap_or(track.level),
            self.pan.unwrap_or(track.pan),
        )
    }

    fn change(&mut self, movement: FaderMove) {
        match movement {
            FaderMove::Level(value) => self.level = value,
            FaderMove::Pan(value) => self.pan = value,
        }
    }

    fn end_if_matching(&mut self, movement: FaderMove) -> bool {
        match movement {
            FaderMove::Level(Some(value)) if self.level == Some(value) => self.level = None,
            FaderMove::Pan(Some(value)) if self.pan == Some(value) => self.pan = None,
            _ => return false,
        }
        true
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

    pub fn cancel_fader_previews(&mut self) {
        let ids: Vec<_> = self.live_faders.keys().copied().collect();
        for id in ids {
            let _ = self.restore_fader(id, LiveFader::default());
        }
    }

    pub(super) fn retry_faders(&mut self) {
        let retry: Vec<_> = self
            .live_faders
            .iter()
            .filter(|(_, h)| h.retry)
            .map(|(&id, &h)| (id, h))
            .collect();
        for (id, held) in retry {
            let _ = self.send_fader(id, held);
        }
    }

    /// The deadline belongs to the command. Do not cancel a newer preview.
    pub fn expire_fader_release(&mut self, generation: u64, id: u32, movement: FaderMove) {
        if self.generation == generation
            && let Some(mut held) = self.live_faders.get(&id).copied()
            && held.end_if_matching(movement)
        {
            let _ = self.restore_fader(id, held);
        }
    }

    pub fn release_fader(
        &mut self,
        generation: u64,
        id: u32,
        movement: FaderMove,
        now: Instant,
    ) -> Result<FaderRelease, SessionError> {
        self.same_project(generation)?;
        let track = self.fader_track(id)?;
        let stored = match movement {
            FaderMove::Level(Some(_)) => FaderMove::Level(Some(track.level)),
            FaderMove::Pan(Some(_)) => FaderMove::Pan(Some(track.pan)),
            _ => return Err(SessionError::InvalidValue("Missing fader value".into())),
        };
        self.retry_fader_release(
            FaderRetry {
                generation,
                id,
                movement,
                stored,
            },
            now,
        )
    }

    pub fn retry_fader_release(
        &mut self,
        retry: FaderRetry,
        now: Instant,
    ) -> Result<FaderRelease, SessionError> {
        let FaderRetry {
            generation,
            id,
            movement,
            stored,
        } = retry;
        self.same_project(generation)?;
        let track = self.fader_track(id)?;
        let (level, pan, current) = match movement {
            FaderMove::Level(Some(value)) => {
                (value, track.pan, FaderMove::Level(Some(track.level)))
            }
            FaderMove::Pan(Some(value)) => (track.level, value, FaderMove::Pan(Some(track.pan))),
            _ => unreachable!("a retry carries a release value"),
        };
        if stored != current {
            self.expire_fader_release(generation, id, movement);
            return Ok(FaderRelease::Complete(MixerAck {
                state: self.mixer_view(),
                created_ids: Vec::new(),
                changed: false,
            }));
        }
        // Build history from stored values. A newer preview, including on
        // this same field, still overlays the candidate during publication.
        let previous = self.live_faders.get(&id).copied();
        let mut held = previous.unwrap_or_default();
        let ending = held.end_if_matching(movement);
        if ending {
            self.live_faders.insert(id, held);
        }
        let result = self.apply_mixer(
            generation,
            self.arrangement_revision,
            vec![MixerEdit::SetFader {
                track: IdRef::Id(id),
                level,
                pan,
            }],
            now,
        );
        match result {
            Err(SessionError::Engine(error)) if temporary(&error) => {
                if let Some(old) = previous {
                    self.live_faders.insert(id, old);
                }
                Ok(FaderRelease::NotYet(error, retry))
            }
            result => {
                if ending && !matches!(&result, Ok(ack) if ack.changed) {
                    let _ = self.restore_fader(id, held);
                }
                result.map(FaderRelease::Complete)
            }
        }
    }
}
