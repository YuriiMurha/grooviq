use super::*;
use crate::compile::channel_setups;
use crate::mixer_compile::compile_with_gates;
use crate::mixer_edit::{MixerAck, MixerEdit, MixerView};
use grooviq_engine::{SongData, SourceEdit};

impl Session {
    pub(super) fn publish_prepared_candidate(
        &mut self,
        candidate: &Project,
        song: SongData,
        decoded: Option<&HashMap<u32, Arc<SampleBuf>>>,
    ) -> Result<(), SessionError> {
        let (mix, gates) = compile_with_gates(candidate).map_err(mixer_error)?;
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
