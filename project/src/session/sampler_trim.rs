//! Sampler-only pair transactions. The inverse retains marker bits, never a stale parameter bank.
use super::*;

#[derive(Clone, Debug)]
pub(crate) struct TrimChange {
    pub channel: u32,
    pub order: u64,
    stamp: Option<TrimIdentity>,
    before: [Option<f32>; 2],
    after: [Option<f32>; 2],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct TrimIdentity {
    pub(super) generation: u64,
    pub(super) instance: u64,
    pub(super) sample: u64,
    edit: u64,
}

impl std::fmt::Display for TrimIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}:{}:{}:{}",
            self.generation, self.instance, self.sample, self.edit
        )
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct TrimHistory {
    pub undo: Vec<TrimChange>,
    pub redo: Vec<TrimChange>,
}
impl TrimHistory {
    pub fn bytes(&self) -> usize {
        (self.undo.capacity() + self.redo.capacity()) * std::mem::size_of::<TrimChange>()
    }
}
#[derive(Clone, Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TrimView {
    pub stamp: String,
    pub start: f32,
    pub end: f32,
    #[cfg_attr(
        feature = "ipc-contract",
        doc = " JSON range: 0 through 600 * (2^32 - 1) decoded frames, or null.",
        ts(type = "number | null")
    )]
    pub frames: Option<usize>,
    pub undo: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
pub struct TrimAck {
    pub state: TrimView,
    pub changed: bool,
}
impl Session {
    pub(super) fn require_legacy_trim(&self, channel: u32) -> Result<(), SessionError> {
        if self.project.channels[self.channel_index(channel)?]
            .sampler_edit
            .is_some()
        {
            return Err(SessionError::InvalidValue(
                "Trim is part of the sampler edit.".into(),
            ));
        }
        Ok(())
    }

    pub(super) fn next_trim_epoch(&self) -> Result<u64, SessionError> {
        self.trim_epoch.checked_add(1).ok_or_else(|| {
            SessionError::InvalidValue("Trim identities exhausted; reopen project".into())
        })
    }
    /// Identity of a rack drop target across swaps, relinks, trim repairs and restoration.
    /// The editor also tracks marker drags, which do not replace the sound.
    pub fn sample_revision(&self, channel: u32) -> String {
        let sample = self.trim_identities.get(&channel).map_or(0, |pair| pair.0);
        format!("{}:{channel}:{sample}", self.generation)
    }

    pub(super) fn invalidate_trim(&mut self, channel: u32, sample: bool) {
        // Every caller checked exhaustion before irreversible engine admission.
        self.trim_epoch += 1;
        let entry = self.trim_identities.entry(channel).or_default();
        if sample {
            entry.0 = self.trim_epoch;
        }
        entry.1 = self.trim_epoch;
        // A stale local reset button loses its capability. The global inverse
        // remains ordered behind the marker or sample edit that invalidated it.
    }
    pub(super) fn trim_identity(&self, channel: u32) -> Result<TrimIdentity, SessionError> {
        let i = self.channel_index(channel)?;
        if self.project.channels[i].instrument != InstrumentKind::Sampler {
            return Err(SessionError::InvalidValue("Not a sampler channel".into()));
        }
        let instance = lock(&self.controller)
            .channel_instance(ChannelId(channel))
            .ok_or(SessionError::InvalidValue("Channel removed".into()))?;
        let (sample, edit) = self
            .trim_identities
            .get(&channel)
            .copied()
            .unwrap_or_default();
        Ok(TrimIdentity {
            generation: self.generation,
            instance,
            sample,
            edit,
        })
    }
    pub(super) fn suspend_channel_trim(&self, channel: u32, history: &mut TrimHistory) {
        let identity = self.trim_identity(channel).ok();
        for step in history.undo.iter_mut().chain(&mut history.redo) {
            if step.channel == channel && identity.is_some() && step.stamp == identity {
                step.stamp = None;
            }
        }
    }

    pub(super) fn rebind_channel_trim(
        &mut self,
        channel: u32,
        epoch: u64,
        history: &mut TrimHistory,
    ) {
        self.trim_epoch = epoch;
        let Some(instance) = lock(&self.controller).channel_instance(ChannelId(channel)) else {
            return;
        };
        if self
            .project
            .channels
            .iter()
            .any(|c| c.id == channel && c.instrument == InstrumentKind::Sampler)
        {
            self.trim_identities.insert(channel, (epoch, epoch));
            // Old UI stamp strings no longer authorize the retained authored inverse.
            let stamp = TrimIdentity {
                generation: self.generation,
                instance,
                sample: epoch,
                edit: epoch,
            };
            for step in history
                .undo
                .iter_mut()
                .chain(&mut history.redo)
                .filter(|c| c.channel == channel && c.stamp.is_none())
            {
                step.stamp = Some(stamp);
            }
        }
    }

    pub fn sampler_trim_view(&self, channel: u32) -> Result<TrimView, SessionError> {
        let stamp = self.trim_identity(channel)?;
        let c = &self.project.channels[self.channel_index(channel)?];
        let values = sampler_values(c);
        Ok(TrimView {
            undo: self
                .trim_history
                .undo
                .iter()
                .rev()
                .find(|c| c.channel == channel && c.stamp == Some(stamp))
                .map(|c| c.order.to_string()),
            stamp: stamp.to_string(),
            start: values[3],
            end: values[4],
            frames: self.decoded.get(&channel).map(|s| s.len()),
        })
    }
    fn check_trim_stamp(&self, channel: u32, stamp: &str) -> Result<TrimIdentity, SessionError> {
        let identity = self.trim_identity(channel)?;
        if identity.to_string() != stamp {
            return Err(SessionError::InvalidValue(
                "Sample or trim changed; reload trim".into(),
            ));
        }
        Ok(identity)
    }
    pub fn sampler_trim_reset(
        &mut self,
        channel: u32,
        stamp: &str,
        now: Instant,
    ) -> Result<TrimAck, SessionError> {
        self.require_legacy_trim(channel)?;
        let identity = self.check_trim_stamp(channel, stamp)?;
        let view = self.sampler_trim_view(channel)?;
        if view.frames.is_none_or(|n| n == 0) {
            return Err(SessionError::InvalidValue(
                "No decoded sample to repair".into(),
            ));
        }
        if view.start == 0.0 && view.end == 1.0 {
            return Ok(TrimAck {
                state: view,
                changed: false,
            });
        }
        let index = self.channel_index(channel)?;
        let map = &self.project.channels[index].sampler;
        let before = [map.get("start").copied(), map.get("end").copied()];
        let epoch = self.next_trim_epoch()?;
        let mut h = self.staged_histories();
        h.clear_redo();
        let order = crate::undo::next_order();
        h.protected.insert(order);
        h.trim.undo.push(TrimChange {
            channel,
            order,
            stamp: Some(TrimIdentity {
                sample: epoch,
                edit: epoch,
                ..identity
            }),
            before,
            after: [Some(0.0), Some(1.0)],
        });
        self.commit_trim(channel, [Some(0.0), Some(1.0)], epoch, h, now)?;
        Ok(TrimAck {
            state: self.sampler_trim_view(channel)?,
            changed: true,
        })
    }
    pub fn sampler_trim_undo(
        &mut self,
        channel: u32,
        stamp: &str,
        token: &str,
        now: Instant,
    ) -> Result<TrimAck, SessionError> {
        let identity = self.check_trim_stamp(channel, stamp)?;
        let order = self
            .trim_history
            .undo
            .iter()
            .find(|c| {
                c.channel == channel && c.stamp == Some(identity) && c.order.to_string() == token
            })
            .map(|c| c.order)
            .ok_or_else(|| {
                SessionError::InvalidValue("Undo reset is no longer available".into())
            })?;
        self.step_trim_history(channel, order, true, now)?;
        Ok(TrimAck {
            state: self.sampler_trim_view(channel)?,
            changed: true,
        })
    }
    pub(super) fn step_trim_history(
        &mut self,
        channel: u32,
        order: u64,
        undo: bool,
        now: Instant,
    ) -> Result<(), SessionError> {
        let mut h = self.staged_histories();
        let source = if undo {
            &mut h.trim.undo
        } else {
            &mut h.trim.redo
        };
        let at = source
            .iter()
            .position(|c| c.channel == channel && c.order == order)
            .ok_or_else(|| SessionError::InvalidValue("Trim history evicted".into()))?;
        let mut change = source.remove(at);
        let identity = self.trim_identity(channel)?;
        if Some(identity) != change.stamp {
            // A direct reset undo must pass its exact stamp above. Only the
            // chronological head can replay after a newer edit was undone.
            let map = &self.project.channels[self.channel_index(channel)?].sampler;
            let current = [map.get("start").copied(), map.get("end").copied()];
            let expected = if undo { change.after } else { change.before };
            if self
                .next_entry(undo)
                .is_none_or(|entry| entry.order != order)
                || current != expected
            {
                return Err(SessionError::InvalidValue(
                    "Sample or trim changed; reload trim".into(),
                ));
            }
        }
        let values = if undo { change.before } else { change.after };
        let epoch = self.next_trim_epoch()?;
        change.stamp = Some(TrimIdentity {
            sample: epoch,
            edit: epoch,
            ..identity
        });
        if undo {
            h.trim.redo.push(change);
        } else {
            h.trim.undo.push(change);
        }
        h.protected.insert(order);
        h.trim.undo.sort_by_key(|c| c.order);
        h.trim.redo.sort_by_key(|c| std::cmp::Reverse(c.order));
        self.commit_trim(channel, values, epoch, h, now)?;
        Ok(())
    }
    fn commit_trim(
        &mut self,
        channel: u32,
        values: [Option<f32>; 2],
        epoch: u64,
        mut histories: crate::arrangement_history::Histories,
        now: Instant,
    ) -> Result<(), SessionError> {
        self.require_legacy_trim(channel)?;
        self.arrangement_stamp(self.generation, self.arrangement_revision)
            .map_err(SessionError::InvalidValue)?;
        let index = self.channel_index(channel)?;
        let mut candidate = self.project.clone();
        for (name, value) in ["start", "end"].into_iter().zip(values) {
            if let Some(value) = value {
                candidate.channels[index].sampler.insert(name.into(), value);
            } else {
                candidate.channels[index].sampler.remove(name);
            }
        }
        self.admit_histories(&mut histories)?;
        self.admit(&candidate)?;
        let params: [f32; grooviq_dsp::sampler::SPEC.len()] =
            sampler_values(&candidate.channels[index])
                .try_into()
                .expect("sampler SPEC length");
        let mut controller = lock(&self.controller);
        let instance = controller
            .channel_instance(ChannelId(channel))
            .ok_or(SessionError::InvalidValue("Channel removed".into()))?;
        controller.send_at(
            0,
            Command::SetSamplerTrim {
                channel: ChannelId(channel),
                instance,
                params,
            },
        )?;
        drop(controller);
        self.project = candidate;
        self.install_histories(histories);
        self.trim_epoch = epoch;
        self.trim_identities.insert(channel, (epoch, epoch));
        self.changed(false, now);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rig() -> (Session, u32) {
        let (c, _) = grooviq_engine::engine(grooviq_engine::EngineConfig {
            sample_rate: 48000.0,
        });
        let mut s = Session::new(Arc::new(Mutex::new(c)));
        let id = s
            .add_channel(
                Path::new("tiny.wav"),
                crate::SampleFile {
                    name: "tiny.wav".into(),
                    bytes: Arc::new(vec![]),
                },
                Arc::new(SampleBuf {
                    rate: 48000.0,
                    l: vec![0.5],
                    r: vec![0.5],
                }),
                Instant::now(),
            )
            .unwrap()
            .channels[0]
            .id;
        (s, id)
    }
    #[test]
    fn exact_absent_default_inverse_unknown_sample_and_counter_exhaustion() {
        let (mut s, id) = rig();
        s.project.channels[0].sampler.remove("start");
        s.project.channels[0].sampler.insert("end".into(), 0.7);
        let before = s.project.channels[0].sampler.clone();
        let v = s.sampler_trim_view(id).unwrap();
        let ack = s.sampler_trim_reset(id, &v.stamp, Instant::now()).unwrap();
        s.sampler_trim_undo(
            id,
            &ack.state.stamp,
            ack.state.undo.as_ref().unwrap(),
            Instant::now(),
        )
        .unwrap();
        assert_eq!(s.project.channels[0].sampler, before);
        let v = s.sampler_trim_view(id).unwrap();
        s.trim_epoch = u64::MAX;
        let old = s.project.clone();
        let usage = s.history_usage();
        assert!(s.sampler_trim_reset(id, &v.stamp, Instant::now()).is_err());
        assert_eq!(s.project, old);
        assert_eq!(s.history_usage(), usage);
        s.trim_epoch = 1;
        s.decoded.remove(&id);
        assert!(s.sampler_trim_reset(id, &v.stamp, Instant::now()).is_err());
        assert_eq!(s.project, old);
    }
}
