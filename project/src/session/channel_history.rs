use super::*;
use crate::arrangement_history::{Change, ChannelRemoval, Histories, MediaVersion};

impl Session {
    pub(super) fn remove_channel(&mut self, channel: u32) -> Result<(), SessionError> {
        let (candidate, change) = self.stage_channel_removal(channel, crate::undo::next_order())?;
        let mut histories = self.staged_histories();
        histories.clear_redo();
        self.publish_channel_history(candidate, change, histories, false)
    }

    pub(super) fn stage_channel_removal(
        &self,
        channel: u32,
        order: u64,
    ) -> Result<(Project, Change), SessionError> {
        let row = self.channel_index(channel)?;
        // Persisted automation must remain valid even while Song mode is inactive.
        if self.project.arrangement.clips.iter().any(|clip| {
            matches!(&clip.content, crate::ClipContent::Automation { target, .. }
                if match target {
                    crate::AutomationTarget::ChannelVolume { channel: target }
                    | crate::AutomationTarget::ChannelPan { channel: target }
                    | crate::AutomationTarget::InstrumentParam { channel: target, .. } => *target == channel,
                })
        }) {
            return Err(SessionError::InvalidValue(
                "Remove this channel's automation clips before removing the channel.".into(),
            ));
        }
        let mut candidate = self.project.clone();
        let removal =
            ChannelRemoval::take(&mut candidate, row).map_err(SessionError::InvalidValue)?;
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
                removal: Some(Arc::new(removal)),
                media,
                order,
                ..Change::default()
            },
        ))
    }

    pub(super) fn publish_channel_history(
        &mut self,
        candidate: Project,
        change: Change,
        mut histories: Histories,
        undo: bool,
    ) -> Result<(), SessionError> {
        let channel = change.removal.as_ref().unwrap().channel();
        let epoch = self.next_trim_epoch()?;
        let notes_changed = change.notes() > 0;
        let (mut files, mut decoded, mut peaks) = (
            self.files.clone(),
            self.decoded.clone(),
            self.media_peaks.clone(),
        );
        for (before, after) in &change.media {
            let version = if undo { before } else { after };
            version.install(&mut files, &mut decoded, &mut peaks);
        }
        if !undo {
            self.suspend_channel_trim(channel, &mut histories.trim);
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
        let note_floor = undo.then(NoteId::live);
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
