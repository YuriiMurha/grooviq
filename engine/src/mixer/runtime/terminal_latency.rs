use super::*;

pub(in crate::mixer) struct TerminalFade {
    site: RemovalSite,
    adding: bool,
    binding: Option<Binding>,
    warm: usize,
    remaining: usize,
    duration: usize,
    old_tap: [[f32; crate::BLOCK]; 2],
    old_sum: [[f32; crate::BLOCK]; 2],
}

struct Binding {
    edited: usize,
    terminal_slot: usize,
    terminal_bypass: Option<usize>,
    master_feed: usize,
}

impl TerminalFade {
    pub(in crate::mixer) fn new(site: RemovalSite, adding: bool, rate: f32) -> Self {
        let duration = ramp_len(rate) as usize;
        Self {
            site,
            adding,
            binding: None,
            warm: 0,
            remaining: duration,
            duration,
            old_tap: [[0.0; crate::BLOCK]; 2],
            old_sum: [[0.0; crate::BLOCK]; 2],
        }
    }

    pub(in crate::mixer) fn stop(&mut self) {
        self.warm = 0;
        self.remaining = 0;
    }

    pub(in crate::mixer) fn done(&self) -> bool {
        self.warm == 0 && self.remaining == 0
    }

    pub(super) fn bind(
        &mut self,
        new: &PreparedMixer,
        old: &PreparedMixer,
        survivors: &[InsertId],
    ) -> bool {
        let Some((binding, warm)) = self.checked_binding(new, old, survivors) else {
            return false;
        };
        self.binding = Some(binding);
        self.warm = warm;
        true
    }

    fn checked_binding(
        &self,
        new: &PreparedMixer,
        old: &PreparedMixer,
        survivors: &[InsertId],
    ) -> Option<(Binding, usize)> {
        if new.max_frames != crate::BLOCK
            || old.max_frames != new.max_frames
            || new.track_nodes != old.track_nodes
            || new.sources != old.sources
            || new.gates.is_some() != old.gates.is_some()
            || !new.detector.is_empty()
            || !old.detector.is_empty()
            || new
                .inserts
                .iter()
                .chain(&old.inserts)
                .any(|s| s.delay.is_some())
            || new.validate_transfer(old, survivors, true).is_err()
        {
            return None;
        }
        let edited = new.track_index(self.site.track)? as usize;
        let master = new.nodes.len() - 1;
        if edited == master {
            return None;
        }
        let (wet, dry) = if self.adding { (new, old) } else { (old, new) };
        let wet_chain = wet.nodes[edited].inserts;
        let dry_chain = dry.nodes[edited].inserts;
        let terminal_slot = wet_chain.0 as usize + self.site.offset;
        if wet_chain.1 as usize != terminal_slot + 1
            || dry_chain.1 - dry_chain.0 != self.site.offset as u32
            || dry.inserts.len() != survivors.len()
            || wet.inserts.len() != survivors.len() + 1
        {
            return None;
        }
        let terminal = &wet.inserts[terminal_slot];
        if terminal.id != self.site.insert || terminal.latency == 0 {
            return None;
        }
        let terminal_bypass = wet
            .bypass
            .binary_search_by_key(&terminal_slot, |b| b.slot)
            .ok();
        if let Some(bypass) = terminal_bypass
            && wet.bypass[bypass].history.as_ref()?.frames() != terminal.latency as usize
        {
            return None;
        }
        // Every other insert must be the same actual slot in the same chain, including
        // the sparse dry bypass state that will move with its surviving device.
        for (i, (a, b)) in new.nodes.iter().zip(&old.nodes).enumerate() {
            let prefix = |(start, end): (u32, u32), includes_terminal| {
                (start, end - u32::from(includes_terminal))
            };
            let a = prefix(a.inserts, i == edited && self.adding);
            let b = prefix(b.inserts, i == edited && !self.adding);
            let a_chain = span(&new.inserts, a);
            let b_chain = span(&old.inserts, b);
            if a_chain.len() != b_chain.len()
                || a_chain
                    .iter()
                    .zip(b_chain)
                    .enumerate()
                    .any(|(offset, (a_slot, b_slot))| {
                        a_slot.id != b_slot.id
                            || !matching_bypass(
                                new,
                                a.0 as usize + offset,
                                old,
                                b.0 as usize + offset,
                            )
                    })
            {
                return None;
            }
        }

        let new_master = new.master_gather()?;
        let old_master = old.master_gather()?;
        if !new
            .delays
            .terminal_histories(&old.delays, new_master, old_master)
        {
            return None;
        }
        let gather_shift = new_master as i64 - old_master as i64;
        let slot_shift = i64::from(terminal.latency) * if self.adding { 1 } else { -1 };
        let pre = (edited * 4 * new.max_frames) as u32;
        let post = pre + (2 * new.max_frames) as u32;
        let mut master_feed = None;
        let mut warm = 0;
        let mut pending = 0;
        for (i, (a, b)) in new.nodes.iter().zip(&old.nodes).enumerate() {
            let feeds = span(&new.audible, a.audible);
            let previous = span(&old.audible, b.audible);
            if feeds.len() != previous.len()
                || !same_gate_ids(
                    new.gates.as_ref().map(|g| span(&g.audible, a.audible)),
                    old.gates.as_ref().map(|g| span(&g.audible, b.audible)),
                )
            {
                return None;
            }
            for (offset, (feed, prior)) in feeds.iter().zip(previous).enumerate() {
                let terminal_feed = match (feed.input, prior.input) {
                    (
                        FeedInput::Tap { at, gain },
                        FeedInput::Tap {
                            at: from,
                            gain: before,
                        },
                    ) if at == from && gain.to_bits() == before.to_bits() => {
                        if at == pre || at == post {
                            if i != master || at != post || master_feed.replace(offset).is_some() {
                                return None;
                            }
                            true
                        } else {
                            false
                        }
                    }
                    (
                        FeedInput::Source { index, gain },
                        FeedInput::Source {
                            index: before,
                            gain: g,
                        },
                    ) if index == before && gain.to_bits() == g.to_bits() => false,
                    _ => return None,
                };
                let arriving = new.delays.frames(feed.delay);
                let outgoing = old.delays.frames(prior.delay);
                let expected = if i == master {
                    gather_shift - if terminal_feed { slot_shift } else { 0 }
                } else {
                    0
                };
                if arriving as i64 - outgoing as i64 != expected {
                    return None;
                }
                if terminal_feed || arriving != outgoing {
                    warm = warm.max(
                        arriving
                            + if terminal_feed && self.adding {
                                terminal.latency as usize
                            } else {
                                0
                            },
                    );
                    pending = pending.max(
                        outgoing
                            + if terminal_feed && !self.adding {
                                terminal.latency as usize
                            } else {
                                0
                            },
                    );
                }
            }
        }
        if (!self.adding && warm != 0) || pending > warm + self.duration - 1 {
            return None;
        }
        Some((
            Binding {
                edited,
                terminal_slot,
                terminal_bypass,
                master_feed: master_feed?,
            },
            warm,
        ))
    }

    pub(super) fn render<'a>(
        &'a mut self,
        old: &'a mut PreparedMixer,
        frames: usize,
    ) -> Option<TerminalRender<'a>> {
        let binding = self.binding.as_ref()?;
        let warm = self.warm.min(frames);
        let fade = (frames - warm).min(self.remaining.saturating_sub(1));
        let first_step = self.duration - self.remaining + 1;
        self.warm -= warm;
        self.remaining = self.remaining.saturating_sub(frames - warm);
        if warm + fade == 0 {
            return None;
        }
        let master = old.nodes.last()?;
        let removed = (!self.adding).then(|| {
            (
                &mut old.inserts[binding.terminal_slot],
                binding.terminal_bypass.map(|i| &mut old.bypass[i]),
            )
        });
        Some(TerminalRender {
            edited: binding.edited,
            adding: self.adding,
            master_feed: binding.master_feed,
            old_feeds: span(&old.audible, master.audible),
            old_delays: old.delays.render_span(master.delays),
            removed,
            duration: self.duration,
            warm,
            first_step,
            active: warm + fade,
            old_tap: &mut self.old_tap,
            old_sum: &mut self.old_sum,
        })
    }
}

fn matching_bypass(new: &PreparedMixer, a: usize, old: &PreparedMixer, b: usize) -> bool {
    let a = new.bypass.binary_search_by_key(&a, |state| state.slot).ok();
    let b = old.bypass.binary_search_by_key(&b, |state| state.slot).ok();
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            let a = &new.bypass[a];
            let b = &old.bypass[b];
            a.blend.target.to_bits() == b.blend.target.to_bits()
                && match (&a.history, &b.history) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.same_storage(b),
                    _ => false,
                }
        }
        _ => false,
    }
}

impl PreparedMixer {
    fn master_gather(&self) -> Option<u64> {
        let suffix: u64 = span(&self.inserts, self.nodes.last()?.inserts)
            .iter()
            .map(|slot| u64::from(slot.latency))
            .sum();
        self.master_latency?.checked_sub(suffix)
    }

    pub(super) fn carry_terminal_controls(&mut self, old: &mut Self) {
        if let (Some(new), Some(old)) = (&mut self.gates, &old.gates) {
            new.master = old.master;
            for (new, old) in new.audible.iter_mut().zip(&old.audible) {
                new.gain = old.gain;
            }
        }
        for bypass in &mut self.bypass {
            let id = self.inserts[bypass.slot].id;
            if let Ok(slot) = find(&old.keys, id)
                && let Ok(i) = old.bypass.binary_search_by_key(&slot, |b| b.slot)
            {
                bypass.transfer_from(&mut old.bypass[i], self.fader_samples);
            }
        }
    }
}

pub(super) enum TerminalNode {
    Edited,
    Master,
}

pub(super) struct TerminalRender<'a> {
    pub(super) edited: usize,
    pub(super) adding: bool,
    master_feed: usize,
    old_feeds: &'a [Feed],
    old_delays: DelaySpan<'a>,
    removed: Option<(&'a mut InsertSlot, Option<&'a mut BypassState>)>,
    duration: usize,
    warm: usize,
    first_step: usize,
    active: usize,
    old_tap: &'a mut [[f32; crate::BLOCK]; 2],
    old_sum: &'a mut [[f32; crate::BLOCK]; 2],
}

impl TerminalRender<'_> {
    pub(super) fn save_prefix(&mut self, l: &[f32], r: &[f32]) {
        self.old_tap[0][..self.active].copy_from_slice(&l[..self.active]);
        self.old_tap[1][..self.active].copy_from_slice(&r[..self.active]);
    }

    pub(super) fn render_removed(
        &mut self,
        transport: &HostTransport,
        l: &[f32],
        r: &[f32],
    ) -> bool {
        self.save_prefix(l, r);
        let Some((slot, bypass)) = &mut self.removed else {
            return false;
        };
        let n = self.active;
        let [wet_l, wet_r] = &mut *self.old_tap;
        let (wet_l, wet_r) = (&mut wet_l[..n], &mut wet_r[..n]);
        // The aligned dry bypass needs the same input that drives the retained device.
        let [dry_l, dry_r] = &mut *self.old_sum;
        let (dry_l, dry_r) = (&mut dry_l[..n], &mut dry_r[..n]);
        if let Some(state) = bypass.as_mut() {
            state.capture(wet_l, wet_r, dry_l, dry_r);
        }
        slot.device.set_transport(&HostTransport {
            frames: n as u32,
            ..*transport
        });
        slot.device.set_tempo(transport.bpm);
        slot.device.process(wet_l, wet_r, None, &[]);
        let wet_fault = wet_l.iter().chain(wet_r.iter()).any(|x| !x.is_finite());
        if let Some(state) = bypass {
            state.mix(self.duration as u32, wet_l, wet_r, dry_l, dry_r);
        }
        wet_fault
    }

    pub(super) fn apply_fader(
        &mut self,
        duration: u32,
        fader: &mut [FaderGain; 2],
        inputs: [&[f32]; 2],
        outputs: [&mut [f32]; 2],
    ) -> bool {
        let mut finite = true;
        for (((gain, input), output), old) in fader
            .iter_mut()
            .zip(inputs)
            .zip(outputs)
            .zip(self.old_tap.iter_mut())
        {
            for i in 0..self.active {
                let amount = gain.next(duration);
                output[i] = input[i] * amount;
                old[i] *= amount;
                finite &= old[i].is_finite();
            }
            gain.apply(duration, &input[self.active..], &mut output[self.active..]);
        }
        finite
    }

    pub(super) fn gather(
        &mut self,
        destination: &mut Destination<'_>,
        taps: &impl TapView,
        sources: &dyn SourceView,
        (left, right): (&mut [f32], &mut [f32]),
        duration: u32,
    ) {
        let n = left.len();
        let [old_l, old_r] = &mut *self.old_sum;
        old_l[..self.active].fill(0.0);
        old_r[..self.active].fill(0.0);
        for (offset, (feed, prior)) in destination.audible.iter().zip(self.old_feeds).enumerate() {
            let (l, r, gain) = match feed.input {
                FeedInput::Tap { at, gain } => {
                    let (l, r) = taps.block(at as usize, n);
                    (l, r, gain)
                }
                FeedInput::Source { index, gain } => {
                    let (l, r) = sources.block(index as usize);
                    (l, r, gain)
                }
            };
            let mut gate = destination
                .audible_gates
                .as_deref_mut()
                .map(|gates| &mut gates[offset].gain);
            let mut arriving = destination.delays.ring(feed.delay);
            let mut outgoing = self.old_delays.ring(prior.delay);
            let terminal = offset == self.master_feed;
            let shared = !terminal
                && arriving.as_ref().map(|ring| ring.frames())
                    == outgoing.as_ref().map(|ring| ring.frames());
            for i in 0..n {
                let [new_l, new_r] = exchange(&mut arriving, l[i], r[i]);
                let amount = gate.as_deref_mut().map_or(1.0, |gate| gate.next(duration));
                let gain = gain * amount;
                if i < self.active {
                    let [l, r] = if shared {
                        [new_l, new_r]
                    } else if terminal {
                        exchange(&mut outgoing, self.old_tap[0][i], self.old_tap[1][i])
                    } else {
                        exchange(&mut outgoing, l[i], r[i])
                    };
                    if amount != 0.0 {
                        old_l[i] += l * gain;
                        old_r[i] += r * gain;
                    }
                }
                if i >= self.warm && amount != 0.0 {
                    left[i] += new_l * gain;
                    right[i] += new_r * gain;
                }
            }
        }
        left[..self.warm].copy_from_slice(&old_l[..self.warm]);
        right[..self.warm].copy_from_slice(&old_r[..self.warm]);
        // Correlated offsets use a linear overlap without retiming. Effective latency
        // changes at the handoff, which can briefly attenuate opposing phases.
        for i in self.warm..self.active {
            let new = (self.first_step + i - self.warm) as f64 / self.duration as f64;
            let old = 1.0 - new;
            left[i] = (old * f64::from(old_l[i]) + new * f64::from(left[i])) as f32;
            right[i] = (old * f64::from(old_r[i]) + new * f64::from(right[i])) as f32;
        }
    }
}

fn exchange(ring: &mut Option<&mut Ring>, l: f32, r: f32) -> [f32; 2] {
    ring.as_deref_mut()
        .map_or([l, r], |ring| ring.exchange(l, r))
}
