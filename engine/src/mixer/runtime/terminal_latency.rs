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
    changed_slot: usize,
    changed_bypass: Option<usize>,
    shared_suffix: bool,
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
        let changed_slot = wet_chain.0 as usize + self.site.offset;
        let dry_suffix = dry_chain.0 as usize + self.site.offset;
        let suffix_len = (dry_chain.1 as usize).checked_sub(dry_suffix)?;
        if suffix_len > 2
            || wet_chain.1 as usize != changed_slot + 1 + suffix_len
            || dry.inserts.len() != survivors.len()
            || wet.inserts.len() != survivors.len() + 1
        {
            return None;
        }
        let changed = &wet.inserts[changed_slot];
        if changed.id != self.site.insert || changed.latency == 0 {
            return None;
        }
        let shared_suffix = suffix_len != 0;
        if wet.inserts[changed_slot + 1..wet_chain.1 as usize]
            .iter()
            .chain(&dry.inserts[dry_suffix..dry_chain.1 as usize])
            .any(|slot| slot.latency != 0)
        {
            return None;
        }
        let changed_bypass = wet
            .bypass
            .binary_search_by_key(&changed_slot, |b| b.slot)
            .ok();
        if let Some(bypass) = changed_bypass
            && wet.bypass[bypass].history.as_ref()?.frames() != changed.latency as usize
        {
            return None;
        }
        // Every other insert must be the same actual slot in the same chain, including
        // the sparse dry bypass state that will move with its surviving device.
        for (i, (a, b)) in wet.nodes.iter().zip(&dry.nodes).enumerate() {
            let wet_slots = a.inserts.0 as usize..a.inserts.1 as usize;
            let dry_slots = b.inserts.0 as usize..b.inserts.1 as usize;
            if wet_slots.len() != dry_slots.len() + usize::from(i == edited)
                || wet_slots
                    .filter(|&slot| slot != changed_slot)
                    .zip(dry_slots)
                    .any(|(a, b)| {
                        wet.inserts[a].id != dry.inserts[b].id || !matching_bypass(wet, a, dry, b)
                    })
            {
                return None;
            }
        }

        let new_master = new.master_gather()?;
        let old_master = old.master_gather()?;
        if dry.inserts[dry_suffix..dry_chain.1 as usize]
            .iter()
            .any(|slot| slot.stage_arrival.is_some())
            || (new_master != old_master && new.master_follows_stage_transport())
        {
            return None;
        }
        if !new
            .delays
            .terminal_histories(&old.delays, new_master, old_master)
        {
            return None;
        }
        let gather_shift = new_master as i64 - old_master as i64;
        let slot_shift = i64::from(changed.latency) * if self.adding { 1 } else { -1 };
        if shared_suffix && gather_shift != slot_shift {
            return None;
        }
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
                let edited_feed = match (feed.input, prior.input) {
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
                // Both gathers must see the current shared suffix output.
                if shared_suffix && edited_feed && (arriving != 0 || outgoing != 0) {
                    return None;
                }
                let expected = if i == master {
                    gather_shift - if edited_feed { slot_shift } else { 0 }
                } else {
                    0
                };
                if arriving as i64 - outgoing as i64 != expected {
                    return None;
                }
                if edited_feed || arriving != outgoing {
                    warm = warm.max(
                        arriving
                            + if edited_feed && self.adding {
                                changed.latency as usize
                            } else {
                                0
                            },
                    );
                    pending = pending.max(
                        outgoing
                            + if edited_feed && !self.adding {
                                changed.latency as usize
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
                changed_slot,
                changed_bypass,
                shared_suffix,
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
                &mut old.inserts[binding.changed_slot],
                binding.changed_bypass.map(|i| &mut old.bypass[i]),
            )
        });
        Some(TerminalRender {
            edited: binding.edited,
            adding: self.adding,
            offset: self.site.offset,
            shared_suffix: binding.shared_suffix,
            master_feed: binding.master_feed,
            old_feeds: span(&old.audible, master.audible),
            old_delays: old.delays.render_span(master.delays),
            removed,
            span: FadeSpan {
                duration: self.duration,
                warm,
                first_step,
                active: warm + fade,
            },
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

#[derive(Clone, Copy)]
pub(crate) struct MainFeedFade {
    /// None selects every Master feed, as they all move when the gather age moves.
    feed: Option<usize>,
    first: u64,
    duration: u64,
    gather: u64,
    incoming: bool,
}

impl MainFeedFade {
    pub(super) fn affects(self, offset: usize) -> bool {
        self.feed.is_none_or(|feed| feed == offset)
    }

    pub(super) fn carries_master_interval(self) -> bool {
        self.feed.is_some()
    }

    pub(crate) fn after_install(self, at: u64) -> Self {
        Self {
            first: at.saturating_add(self.gather),
            incoming: true,
            ..self
        }
    }

    pub(super) fn gain(self, frame: u64) -> f64 {
        let step = if frame < self.first {
            0
        } else {
            (frame - self.first + 1).min(self.duration)
        };
        let numerator = if self.incoming {
            step
        } else {
            self.duration - step
        };
        numerator as f64 / self.duration as f64
    }

    pub(super) fn finished(self, end: u64) -> bool {
        end >= self.first.saturating_add(self.duration)
    }
}

#[derive(Clone, Copy)]
pub(in crate::mixer) struct KeyedLatency {
    program: MixerTrackId,
    comp: InsertId,
    lookahead: u64,
}

impl KeyedLatency {
    pub(in crate::mixer) fn new(program: MixerTrackId, comp: InsertId, rate: f32) -> Option<Self> {
        let lookahead = u64::from(grooviq_dsp::max_latency_frames("limiter", rate)?);
        (lookahead != 0).then_some(Self {
            program,
            comp,
            lookahead,
        })
    }
}

enum CompensatedScope {
    StageTransport,
    FixedMaster { suffix_len: usize },
    Keyed(KeyedLatency),
}

pub(in crate::mixer) struct CompensatedFade {
    site: RemovalSite,
    adding: bool,
    scope: CompensatedScope,
    duration: u64,
    pub(in crate::mixer) incoming: Option<MainFeedFade>,
}

impl CompensatedFade {
    pub(in crate::mixer) fn new(
        site: RemovalSite,
        adding: bool,
        fixed_master_suffix_len: usize,
        rate: f32,
    ) -> Self {
        let scope = if fixed_master_suffix_len == 0 {
            CompensatedScope::StageTransport
        } else {
            CompensatedScope::FixedMaster {
                suffix_len: fixed_master_suffix_len,
            }
        };
        Self::with_scope(site, adding, scope, rate)
    }

    pub(in crate::mixer) fn keyed(
        site: RemovalSite,
        adding: bool,
        keyed: KeyedLatency,
        rate: f32,
    ) -> Self {
        Self::with_scope(site, adding, CompensatedScope::Keyed(keyed), rate)
    }

    fn with_scope(site: RemovalSite, adding: bool, scope: CompensatedScope, rate: f32) -> Self {
        Self {
            site,
            adding,
            scope,
            duration: u64::from(ramp_len(rate)),
            incoming: None,
        }
    }

    pub(in crate::mixer) fn arm(
        &self,
        new: &PreparedMixer,
        old: &PreparedMixer,
        survivors: &[InsertId],
        at: u64,
    ) -> Option<(MainFeedFade, u64)> {
        let (feed, gather) = match self.scope {
            CompensatedScope::StageTransport => self.bind_unkeyed(new, old, survivors, 0)?,
            CompensatedScope::FixedMaster { suffix_len } => {
                self.bind_unkeyed(new, old, survivors, suffix_len)?
            }
            CompensatedScope::Keyed(keyed) => {
                let next = new.keyed_main(self.site, self.adding, keyed)?;
                let prior = old.keyed_main(self.site, !self.adding, keyed)?;
                if next.feed != prior.feed
                    || next.gather != prior.gather
                    || !self.matching_topology(new, old, survivors, |_, _, _, _| true)
                    || !new
                        .delays
                        .same_histories_except(&old.delays, next.delays(), prior.delays())
                    || !old.delays.silent_history(prior.key_main)
                {
                    return None;
                }
                (Some(next.feed), next.gather)
            }
        };
        let install =
            at.saturating_add(self.duration.div_ceil(crate::BLOCK as u64) * crate::BLOCK as u64);
        Some((
            MainFeedFade {
                feed,
                first: install - self.duration,
                duration: self.duration,
                gather,
                incoming: false,
            },
            install,
        ))
    }

    fn bind_unkeyed(
        &self,
        new: &PreparedMixer,
        old: &PreparedMixer,
        survivors: &[InsertId],
        suffix_len: usize,
    ) -> Option<(Option<usize>, u64)> {
        let next = new.compensated_main(self.site, self.adding, suffix_len)?;
        let prior = old.compensated_main(self.site, !self.adding, suffix_len)?;
        let fixed_master = suffix_len != 0;
        let gather_moves = next.gather != prior.gather;
        if next.feed != prior.feed
            || (gather_moves && fixed_master)
            || (!fixed_master
                && !new.edit_suffix_follows_stage_transport(self.site, self.adding)
                && !(gather_moves && new.master_follows_stage_transport()))
            || !new
                .delays
                .terminal_histories(&old.delays, next.gather, prior.gather)
            || !self.matching_topology(new, old, survivors, |master, offset, a, b| {
                let next_depth = new.delays.frames(a.delay) as u64;
                let prior_depth = old.delays.frames(b.delay) as u64;
                if !master {
                    return next_depth == prior_depth;
                }
                // Compare the producer age before the added latency. A moving gather
                // changes the end of every Master interval.
                let edited = offset == next.feed;
                let next_added = if edited { next.latency } else { 0 };
                let prior_added = if edited { prior.latency } else { 0 };
                next.gather
                    .checked_sub(next_depth)
                    .and_then(|age| age.checked_sub(next_added))
                    .is_some_and(|age| {
                        Some(age)
                            == prior
                                .gather
                                .checked_sub(prior_depth)
                                .and_then(|age| age.checked_sub(prior_added))
                    })
            })
        {
            return None;
        }
        Some(((!gather_moves).then_some(next.feed), next.gather))
    }

    fn matching_topology(
        &self,
        new: &PreparedMixer,
        old: &PreparedMixer,
        survivors: &[InsertId],
        feed_matches: impl Fn(bool, usize, &Feed, &Feed) -> bool,
    ) -> bool {
        if new.track_nodes != old.track_nodes
            || new.sources != old.sources
            || new.gates.is_some() != old.gates.is_some()
            || new.validate_transfer(old, survivors, true).is_err()
        {
            return false;
        }
        let Some(edit) = new.track_index(self.site.track).map(|i| i as usize) else {
            return false;
        };
        let master = new.nodes.len() - 1;
        let (wet, dry) = if self.adding { (new, old) } else { (old, new) };
        let changed = wet.nodes[edit].inserts.0 as usize + self.site.offset;
        if dry.inserts.len() != survivors.len() || wet.inserts.len() != survivors.len() + 1 {
            return false;
        }
        for (i, ((a, b), (w, d))) in new
            .nodes
            .iter()
            .zip(&old.nodes)
            .zip(wet.nodes.iter().zip(&dry.nodes))
            .enumerate()
        {
            let wet_slots = w.inserts.0 as usize..w.inserts.1 as usize;
            let dry_slots = d.inserts.0 as usize..d.inserts.1 as usize;
            if wet_slots.len() != dry_slots.len() + usize::from(i == edit)
                || wet_slots
                    .filter(|&slot| slot != changed)
                    .zip(dry_slots)
                    .any(|(x, y)| {
                        wet.inserts[x].id != dry.inserts[y].id || !matching_bypass(wet, x, dry, y)
                    })
                || a.fader
                    .iter()
                    .zip(&b.fader)
                    .any(|(x, y)| x.target.to_bits() != y.target.to_bits())
            {
                return false;
            }
            let feeds = span(&new.audible, a.audible);
            let previous = span(&old.audible, b.audible);
            if feeds.len() != previous.len()
                || new
                    .gates
                    .as_ref()
                    .zip(old.gates.as_ref())
                    .is_some_and(|(x, y)| {
                        x.master.target.to_bits() != y.master.target.to_bits()
                            || span(&x.audible, a.audible)
                                .iter()
                                .zip(span(&y.audible, b.audible))
                                .any(|(x, y)| {
                                    x.id != y.id
                                        || x.gain.target.to_bits() != y.gain.target.to_bits()
                                })
                    })
            {
                return false;
            }
            for (offset, (a, b)) in feeds.iter().zip(previous).enumerate() {
                let same_input = match (a.input, b.input) {
                    (
                        FeedInput::Tap { at: a, gain },
                        FeedInput::Tap {
                            at: b,
                            gain: before,
                        },
                    )
                    | (
                        FeedInput::Source { index: a, gain },
                        FeedInput::Source {
                            index: b,
                            gain: before,
                        },
                    ) => a == b && gain.to_bits() == before.to_bits(),
                    _ => false,
                };
                if !same_input || !feed_matches(i == master, offset, a, b) {
                    return false;
                }
            }
        }
        true
    }
}

struct CompensatedMain {
    feed: usize,
    gather: u64,
    fifo: usize,
    latency: u64,
}

struct KeyedMain {
    gather: u64,
    feed: usize,
    key_main: DelayIndex,
    program_main: DelayIndex,
    stage: DelayIndex,
}

impl KeyedMain {
    fn delays(&self) -> [DelayIndex; 3] {
        [self.key_main, self.program_main, self.stage]
    }
}

fn settled_zero(gain: &FaderGain) -> bool {
    gain.remaining == 0 && gain.current == 0.0 && gain.target == 0.0
}

impl PreparedMixer {
    pub(in crate::mixer) fn supports_keyed_latency(
        &self,
        site: RemovalSite,
        wet: bool,
        keyed: KeyedLatency,
    ) -> bool {
        self.keyed_main(site, wet, keyed).is_some()
    }

    fn keyed_main(&self, site: RemovalSite, wet: bool, keyed: KeyedLatency) -> Option<KeyedMain> {
        if self.max_frames != crate::BLOCK || self.gates.as_ref().is_some_and(Gates::active) {
            return None;
        }
        let key = self.track_index(site.track)? as usize;
        let program = self.track_index(keyed.program)? as usize;
        let master = self.nodes.len().checked_sub(1)?;
        let gather = self.master_latency?;
        // Bound both the hold and the one-time scan of the old key Main ring.
        // The supported geometry has a fixed anchor no longer than two Limiters.
        if key >= program
            || program >= master
            || site.offset != 0
            || self.nodes[master].inserts.0 != self.nodes[master].inserts.1
            || gather <= keyed.lookahead
            || gather > 2 * keyed.lookahead
        {
            return None;
        }

        let key_node = self.nodes[key];
        let program_node = self.nodes[program];
        if !key_node.fader.iter().all(settled_zero)
            || [key_node, program_node].iter().any(|node| {
                span(&self.audible, node.audible).iter().any(|feed| {
                    feed.delay.is_some() || !matches!(feed.input, FeedInput::Source { .. })
                })
            })
        {
            return None;
        }
        let stage_age = if wet {
            let [limiter] = span(&self.inserts, key_node.inserts) else {
                return None;
            };
            if !self.settled_wet_slot(key_node.inserts.0, limiter, site.insert, "limiter")
                || limiter.delay.is_some()
                || limiter.stage_arrival.is_some()
                || u64::from(limiter.latency) != keyed.lookahead
            {
                return None;
            }
            u64::from(limiter.latency)
        } else {
            if key_node.inserts.0 != key_node.inserts.1 {
                return None;
            }
            0
        };
        let [comp] = span(&self.inserts, program_node.inserts) else {
            return None;
        };
        if !self.settled_wet_slot(program_node.inserts.0, comp, keyed.comp, "comp")
            || comp.latency != 0
            || comp.stage_arrival.is_some()
            || !self.delays.matches_interval(
                comp.delay,
                PdcPoint::Stage {
                    track: keyed.program,
                    insert: keyed.comp,
                },
                None,
                0,
                stage_age,
            )
        {
            return None;
        }

        let pre = |node| (4 * node * self.max_frames) as u32;
        let post = |node| pre(node) + (2 * self.max_frames) as u32;
        let [detector] = self.detector.as_slice() else {
            return None;
        };
        if comp.detector != (0, 1)
            || detector.delay.is_some()
            || !matches!(detector.input, FeedInput::Tap { at, gain } if at == pre(key) && gain == 1.0)
        {
            return None;
        }

        let mut key_feed = None;
        let mut program_feed = None;
        let mut fixed = false;
        for (destination, node) in self.nodes.iter().enumerate() {
            for (offset, feed) in span(&self.audible, node.audible).iter().enumerate() {
                let FeedInput::Tap { at, gain } = feed.input else {
                    continue;
                };
                let (from, selected) = if at == post(key) {
                    (site.track, &mut key_feed)
                } else if at == post(program) {
                    (keyed.program, &mut program_feed)
                } else if at == pre(key) || at == pre(program) {
                    return None;
                } else {
                    fixed |= destination == master && feed.delay.is_none();
                    continue;
                };
                if destination != master
                    || gain != 1.0
                    || selected.replace((offset, feed.delay)).is_some()
                    || !self.delays.matches_interval(
                        feed.delay,
                        PdcPoint::Audible {
                            track: MASTER,
                            input: InputId::Main(from),
                        },
                        Some((from, Tap::PostFader)),
                        stage_age,
                        gather,
                    )
                {
                    return None;
                }
            }
        }
        let (_, key_main) = key_feed?;
        let (feed, program_main) = program_feed?;
        fixed.then_some(KeyedMain {
            gather,
            feed,
            key_main,
            program_main,
            stage: comp.delay,
        })
    }

    fn settled_wet_slot(&self, index: u32, slot: &InsertSlot, id: InsertId, kind: &str) -> bool {
        slot.id == id
            && super::super::live::insert_kinds().get(slot.identity.kind as usize) == Some(&kind)
            && self
                .bypass
                .binary_search_by_key(&(index as usize), |bypass| bypass.slot)
                .ok()
                .is_none_or(|i| settled_zero(&self.bypass[i].blend))
    }

    pub(in crate::mixer) fn supports_fixed_master_fade(
        &self,
        site: RemovalSite,
        adding: bool,
        suffix_len: usize,
    ) -> bool {
        (1..=2).contains(&suffix_len)
            && self
                .compensated_main(site, adding, suffix_len)
                .is_some_and(|binding| {
                    // Limiter latency is fixed by sample rate, independent of parameters.
                    adding
                        || grooviq_dsp::max_latency_frames("limiter", self.sample_rate)
                            .is_some_and(|frames| frames != 0 && binding.fifo >= frames as usize)
                })
    }

    pub(in crate::mixer) fn needs_stage_transport_fade(
        &self,
        site: RemovalSite,
        adding: bool,
    ) -> bool {
        let suffix = self.edit_suffix_follows_stage_transport(site, adding);
        if !suffix && !self.master_follows_stage_transport() {
            return false;
        }
        let Some(binding) = self.compensated_main(site, adding, 0) else {
            return false;
        };
        if suffix {
            return true;
        }
        if !adding {
            // The outgoing device's actual latency is only available to the exact bind.
            return true;
        }
        // If another canonical feed already fixes this arrival, Master will hear
        // the same age on both sides. The existing overlap still applies there.
        !span(&self.audible, self.nodes.last().unwrap().audible)
            .iter()
            .enumerate()
            .any(|(i, feed)| i != binding.feed && feed.delay.is_none())
    }

    fn edit_suffix_follows_stage_transport(&self, site: RemovalSite, adding: bool) -> bool {
        self.track_index(site.track).is_some_and(|edited| {
            span(&self.inserts, self.nodes[edited as usize].inserts)
                .get(site.offset + usize::from(adding)..)
                .is_some_and(|suffix| suffix.iter().any(|slot| slot.stage_arrival.is_some()))
        })
    }

    fn master_follows_stage_transport(&self) -> bool {
        span(&self.inserts, self.nodes.last().unwrap().inserts)
            .iter()
            .any(|slot| slot.stage_arrival.is_some())
    }

    fn compensated_main(
        &self,
        site: RemovalSite,
        wet: bool,
        fixed_master_suffix_len: usize,
    ) -> Option<CompensatedMain> {
        if self.max_frames != crate::BLOCK
            || !self.detector.is_empty()
            || self.inserts.iter().any(|slot| slot.delay.is_some())
        {
            return None;
        }
        let edited = self.track_index(site.track)? as usize;
        let master = self.nodes.len().checked_sub(1)?;
        if edited == master {
            return None;
        }
        let chain = span(&self.inserts, self.nodes[edited].inserts);
        let kind = |slot: &InsertSlot| {
            super::super::live::insert_kinds()
                .get(slot.identity.kind as usize)
                .copied()
        };
        let suffix = chain.get(site.offset..)?;
        let fixed_master = fixed_master_suffix_len != 0;
        let (latency, retained) = if wet {
            let (changed, retained) = suffix.split_first()?;
            if changed.id != site.insert || changed.latency == 0 {
                return None;
            }
            if fixed_master && kind(changed) != Some("limiter") {
                return None;
            }
            (u64::from(changed.latency), retained)
        } else {
            (0, suffix)
        };
        if fixed_master
            && (retained.len() != fixed_master_suffix_len
                || retained.iter().any(|slot| {
                    slot.latency != 0 || slot.stage_arrival.is_some() || kind(slot) != Some("delay")
                }))
        {
            return None;
        }
        let pre = (4 * edited * self.max_frames) as u32;
        let post = pre + (2 * self.max_frames) as u32;
        let mut feed = None;
        let mut fixed = false;
        for (node, destination) in self.nodes.iter().enumerate() {
            for (offset, input) in span(&self.audible, destination.audible).iter().enumerate() {
                if matches!(input.input, FeedInput::Tap { at, .. } if at == post || at == pre) {
                    let id = self
                        .gates
                        .as_ref()
                        .map(|gates| span(&gates.audible, destination.audible)[offset].id);
                    if node != master
                        || !matches!(input.input, FeedInput::Tap { at, .. } if at == post)
                        || id.is_some_and(|id| id != InputId::Main(site.track))
                        || feed
                            .replace((offset, self.delays.frames(input.delay)))
                            .is_some()
                    {
                        return None;
                    }
                } else if node == master && input.delay.is_none() {
                    fixed = true;
                }
            }
        }
        let (feed, fifo) = feed?;
        if fixed_master && (!fixed || (!wet && fifo == 0)) {
            return None;
        }
        Some(CompensatedMain {
            feed,
            gather: self.master_gather()?,
            fifo,
            latency,
        })
    }

    /// Reject known ineligible incoming suffixes before reserving the optional fade.
    pub(in crate::mixer) fn supports_incoming_suffix(
        &self,
        edited_track: MixerTrackId,
        suffix: &[crate::mixer::Insert],
    ) -> bool {
        if suffix
            .iter()
            .any(|slot| self.insert_latency_frames(slot.id) != Some(0))
        {
            return false;
        }
        let Some(edited) = self.track_index(edited_track) else {
            return false;
        };
        let post = (4 * edited as usize + 2) * self.max_frames;
        self.nodes.last().is_some_and(|master| {
            span(&self.audible, master.audible).iter().any(|feed| {
                feed.delay.is_none()
                    && matches!(feed.input, FeedInput::Tap { at, .. } if at as usize == post)
            })
        })
    }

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
    pub(super) offset: usize,
    pub(super) shared_suffix: bool,
    master_feed: usize,
    old_feeds: &'a [Feed],
    old_delays: DelaySpan<'a>,
    removed: Option<(&'a mut InsertSlot, Option<&'a mut BypassState>)>,
    span: FadeSpan,
    old_tap: &'a mut [[f32; crate::BLOCK]; 2],
    old_sum: &'a mut [[f32; crate::BLOCK]; 2],
}

struct FadeSpan {
    duration: usize,
    warm: usize,
    first_step: usize,
    active: usize,
}

impl FadeSpan {
    fn blend(&self, new: &mut [f32], old: &[f32]) {
        new[..self.warm].copy_from_slice(&old[..self.warm]);
        // The overlap changes effective latency without retiming the source.
        for i in self.warm..self.active {
            let incoming = (self.first_step + i - self.warm) as f64 / self.duration as f64;
            let outgoing = 1.0 - incoming;
            new[i] = (outgoing * f64::from(old[i]) + incoming * f64::from(new[i])) as f32;
        }
    }
}

impl TerminalRender<'_> {
    pub(super) fn save_prefix(&mut self, l: &[f32], r: &[f32]) {
        let n = self.span.active;
        self.old_tap[0][..n].copy_from_slice(&l[..n]);
        self.old_tap[1][..n].copy_from_slice(&r[..n]);
    }

    pub(super) fn blend_slot_output(&self, l: &mut [f32], r: &mut [f32]) {
        self.span.blend(l, &self.old_tap[0]);
        self.span.blend(r, &self.old_tap[1]);
    }

    pub(super) fn render_removed(
        &mut self,
        transport: &HostTransport,
        stage_sources: StageSources<'_>,
        l: &[f32],
        r: &[f32],
    ) -> bool {
        self.save_prefix(l, r);
        let Some((slot, bypass)) = &mut self.removed else {
            return false;
        };
        let n = self.span.active;
        let [wet_l, wet_r] = &mut *self.old_tap;
        let (wet_l, wet_r) = (&mut wet_l[..n], &mut wet_r[..n]);
        // The aligned dry bypass needs the same input that drives the retained device.
        let [dry_l, dry_r] = &mut *self.old_sum;
        let (dry_l, dry_r) = (&mut dry_l[..n], &mut dry_r[..n]);
        if let Some(state) = bypass.as_mut() {
            state.capture(wet_l, wet_r, dry_l, dry_r);
        }
        let transport = HostTransport {
            frames: n as u32,
            ..*transport
        };
        slot.set_block_clock(&transport);
        slot.process_stage(&transport, stage_sources, (wet_l, wet_r), None);
        let wet_fault = wet_l.iter().chain(wet_r.iter()).any(|x| !x.is_finite());
        if let Some(state) = bypass {
            state.mix(self.span.duration as u32, wet_l, wet_r, dry_l, dry_r);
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
        let active = self.span.active;
        for (((gain, input), output), old) in fader
            .iter_mut()
            .zip(inputs)
            .zip(outputs)
            .zip(self.old_tap.iter_mut())
        {
            for i in 0..active {
                let amount = gain.next(duration);
                output[i] = input[i] * amount;
                old[i] *= amount;
                finite &= old[i].is_finite();
            }
            gain.apply(duration, &input[active..], &mut output[active..]);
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
        let active = self.span.active;
        let [old_l, old_r] = &mut *self.old_sum;
        old_l[..active].fill(0.0);
        old_r[..active].fill(0.0);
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
            let terminal = offset == self.master_feed && !self.shared_suffix;
            let shared = !terminal
                && arriving.as_ref().map(|ring| ring.frames())
                    == outgoing.as_ref().map(|ring| ring.frames());
            for i in 0..n {
                let [new_l, new_r] = exchange(&mut arriving, l[i], r[i]);
                let amount = gate.as_deref_mut().map_or(1.0, |gate| gate.next(duration));
                let gain = gain * amount;
                if i < active {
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
                if i >= self.span.warm && amount != 0.0 {
                    left[i] += new_l * gain;
                    right[i] += new_r * gain;
                }
            }
        }
        self.span.blend(left, old_l);
        self.span.blend(right, old_r);
    }
}

fn exchange(ring: &mut Option<&mut Ring>, l: f32, r: f32) -> [f32; 2] {
    ring.as_deref_mut()
        .map_or([l, r], |ring| ring.exchange(l, r))
}
