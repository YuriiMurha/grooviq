use super::*;
use crate::arrangement_history::{Change, ChannelChange, ChannelSnapshot, Histories, MediaVersion};

impl Session {
    pub(super) fn publish_channel_addition(
        &mut self,
        candidate: Project,
        channel: u32,
        media: Option<(crate::SampleFile, Arc<SampleBuf>)>,
        now: Instant,
    ) -> Result<ProjectView, SessionError> {
        let order = crate::undo::next_order();
        let mut histories = self.staged_histories();
        // Later notes in the same take need their own step after the instrument exists.
        histories.clear_redo();
        histories.protected.insert(order);
        histories.arrangement.undo.push(Change {
            channel: Some(ChannelChange::Added(channel)),
            order,
            ..Change::default()
        });
        self.admit_histories(&mut histories)?;
        if let Some((file, sample)) = media {
            let mut files = self.files.clone();
            let mut decoded = self.decoded.clone();
            files.insert(channel, file);
            decoded.insert(channel, sample);
            self.publish_media_candidate(&candidate, &files, &decoded)?;
            self.files = files;
            self.decoded = decoded;
        } else {
            self.publish_candidate(&candidate)?;
        }
        self.project = candidate;
        self.install_histories(histories);
        self.changed(true, now);
        Ok(self.view())
    }

    pub(super) fn remove_channel(&mut self, channel: u32) -> Result<(), SessionError> {
        let (candidate, change) =
            self.stage_channel_absence(channel, crate::undo::next_order(), false)?;
        let mut histories = self.staged_histories();
        histories.clear_redo();
        self.publish_channel_history(candidate, change, histories, false)
    }

    pub(super) fn step_channel_history(
        &mut self,
        change: Change,
        histories: Histories,
        undo: bool,
    ) -> Result<(), SessionError> {
        let (candidate, change) = match (change.channel.as_ref().unwrap(), undo) {
            (ChannelChange::Added(channel), true) => {
                self.stage_channel_absence(*channel, change.order, true)?
            }
            (ChannelChange::Removed(snapshot), false) => {
                self.stage_channel_absence(snapshot.channel(), change.order, false)?
            }
            (ChannelChange::Removed(snapshot), true)
            | (ChannelChange::UndoneAdd(snapshot), false) => {
                let mut candidate = self.project.clone();
                snapshot
                    .restore(&mut candidate)
                    .map_err(SessionError::InvalidValue)?;
                if change.clips.iter().any(|delta| {
                    delta.after.as_ref().is_some_and(|(_, clip)| {
                        !candidate
                            .arrangement
                            .tracks
                            .iter()
                            .any(|track| track.id == clip.track)
                    })
                }) {
                    return Err(SessionError::InvalidValue(
                        "Restore the automation's Playlist track before restoring the channel."
                            .into(),
                    ));
                }
                change.apply(&mut candidate, false);
                (candidate, change)
            }
            _ => unreachable!("channel history entry on the wrong stack"),
        };
        self.publish_channel_history(candidate, change, histories, undo)
    }

    fn stage_channel_absence(
        &self,
        channel: u32,
        order: u64,
        undo_add: bool,
    ) -> Result<(Project, Change), SessionError> {
        let row = self.channel_index(channel)?;
        let targets_channel = |clip: &crate::Clip| {
            matches!(&clip.content, crate::ClipContent::Automation { target, .. }
            if match target {
                crate::AutomationTarget::ChannelVolume { channel: target }
                | crate::AutomationTarget::ChannelPan { channel: target }
                | crate::AutomationTarget::InstrumentParam { channel: target, .. } => *target == channel,
            })
        };
        // A regular removal still requires the user to clear the channel's automation.
        if !undo_add && self.project.arrangement.clips.iter().any(targets_channel) {
            return Err(SessionError::InvalidValue(
                "Remove this channel's automation clips before removing the channel.".into(),
            ));
        }
        let mut candidate = self.project.clone();
        // Pattern pruning can leave an applied curve whose separate inverse was lost.
        // Capture those clips with the added channel, retaining their immutable points.
        let clips = if undo_add {
            let clips = candidate
                .arrangement
                .clips
                .iter()
                .enumerate()
                .filter(|(_, clip)| targets_channel(clip))
                .map(|(row, clip)| crate::arrangement_history::Delta {
                    before: None,
                    after: Some((row, clip.clone())),
                })
                .collect();
            candidate
                .arrangement
                .clips
                .retain(|clip| !targets_channel(clip));
            clips
        } else {
            Vec::new()
        };
        let snapshot = Arc::new(
            ChannelSnapshot::take(&mut candidate, row).map_err(SessionError::InvalidValue)?,
        );
        let before = self.media_version(channel);
        let media = if before.file.is_some() || before.decoded.is_some() || before.peaks.is_some() {
            vec![(
                before,
                MediaVersion {
                    id: channel,
                    file: None,
                    decoded: None,
                    peaks: None,
                },
            )]
        } else {
            Vec::new()
        };
        Ok((
            candidate,
            Change {
                channel: Some(if undo_add {
                    ChannelChange::UndoneAdd(snapshot)
                } else {
                    ChannelChange::Removed(snapshot)
                }),
                clips,
                media,
                order,
                ..Change::default()
            },
        ))
    }

    fn publish_channel_history(
        &mut self,
        candidate: Project,
        mut change: Change,
        mut histories: Histories,
        undo: bool,
    ) -> Result<(), SessionError> {
        let (channel, restoring) = match change.channel.as_ref().unwrap() {
            ChannelChange::Removed(snapshot) => (snapshot.channel(), undo),
            ChannelChange::UndoneAdd(snapshot) => (snapshot.channel(), !undo),
            ChannelChange::Added(_) => unreachable!("channel inverse needs a snapshot"),
        };
        let epoch = self.next_trim_epoch()?;
        let notes_changed = change.notes() > 0;
        let (mut files, mut decoded, mut peaks) = (
            self.files.clone(),
            self.decoded.clone(),
            self.media_peaks.clone(),
        );
        for (present, absent) in &change.media {
            let version = if restoring { present } else { absent };
            version.install(&mut files, &mut decoded, &mut peaks);
        }
        if !restoring {
            self.suspend_channel_trim(channel, &mut histories.trim);
        }
        if restoring && !undo {
            // Redo made the authored state live again. Capture it afresh on the next undo.
            change.channel = Some(ChannelChange::Added(channel));
            change.clips = Vec::new();
            change.media = Vec::new();
        }
        histories.protected.insert(change.order);
        if undo {
            histories.arrangement.redo.push(change);
        } else {
            histories.arrangement.undo.push(change);
        }
        self.admit_histories(&mut histories)?;
        // The channel is absent from the controller mirror before restore. Any old
        // events still in its recording FIFO carry a press below this boundary.
        let note_floor = restoring.then(NoteId::live);
        self.publish_media_candidate(&candidate, &files, &decoded)?;

        self.project = candidate;
        self.files = files;
        self.decoded = decoded;
        self.media_peaks = peaks;
        if let Some(floor) = note_floor {
            self.record_floors.insert(channel, floor);
            self.rebind_channel_trim(channel, epoch, &mut histories.trim);
        } else {
            self.record_floors.remove(&channel);
            self.recorder.forget_channel(channel);
            self.pending.retain(|(_, note)| note.channel != channel);
            self.live_presses
                .get_mut()
                .unwrap_or_else(PoisonError::into_inner)
                .retain(|press| press.channel != channel);
            self.trim_epoch = epoch;
            self.trim_identities.remove(&channel);
        }
        self.install_histories(histories);
        if notes_changed {
            self.patterns_revision += 1;
        }
        Ok(())
    }
}
