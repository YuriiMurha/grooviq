//! A channel in the graph: its instrument (a sampler or the synth), its mix (with 5 ms gain
//! ramps), its choke group and the notes waiting for its next block.
//!
//! Built by the controller on its own thread ([`ChannelNode::new`] allocates); everything else
//! runs on the audio thread.

use crate::BLOCK;
use crate::graph::Ramp;
use crate::state::{ChannelId, ChannelMix, ChannelSetup, Instrument};
use grooviq_dsp::sampler::{RegionBank, SampleBuf, Sampler};
use grooviq_dsp::synth::Synth;
use grooviq_dsp::{Device, NoteEvent};
use std::sync::Arc;

/// Note events one channel takes per block. When full, a note-on is dropped and a note-off
/// waits in the queue for the next block.
pub(crate) const CHANNEL_EVENTS: usize = 128;

const NO_EVENT: NoteEvent = NoteEvent {
    offset: 0,
    key: 0,
    velocity: 0.0,
    on: false,
    slide: false,
    id: 0,
};

/// The channel's instrument.
#[allow(
    clippy::large_enum_variant,
    reason = "the node lives in a Box already; the synth is boxed for its size alone"
)]
enum Source {
    Sampler(Sampler),
    Synth(Box<Synth>),
    #[cfg(test)]
    Recording(Box<dyn Device>),
}

impl Source {
    fn device(&mut self) -> &mut dyn Device {
        match self {
            Self::Sampler(s) => s,
            Self::Synth(s) => &mut **s,
            #[cfg(test)]
            Self::Recording(s) => &mut **s,
        }
    }
}

pub(crate) struct ChannelNode {
    host: Option<grooviq_dsp::HostTransport>,
    id: ChannelId,
    pub(crate) instance: u64,
    source: Source,
    mix: ChannelMix,
    base_params: Vec<f32>,
    parameter_automated: Vec<bool>,
    kind: crate::InstrumentKind,
    automated: bool,
    /// Choke group (0: none).
    choke: u8,
    /// Left and right gain: volume, pan law and mute/solo together.
    gain: [Ramp; 2],
    ramp_len: u32,
    /// Output gain while fading out; the device resets when it reaches 0.
    fade: Option<Ramp>,
    // Last device output before channel gain. Replacement needs no old PCM.
    last_sample: [f32; 2],
    swap_tail: Option<[Ramp; 2]>,
    /// Removed: fading out, then silent until the graph hands it to the trash queue.
    leaving: bool,
    /// A silent sampler or synth skips blocks without events. A skipped synth still advances
    /// its LFO, smoothers and meters through [`Synth::advance_silent`].
    idle: bool,
    events: [NoteEvent; CHANNEL_EVENTS],
    count: usize,
    /// Test switch: render every block, to compare with the skipping path.
    #[cfg(test)]
    never_skip: bool,
}

impl ChannelNode {
    /// A channel from a checked `setup`, its gains already at their targets for `any_solo`
    /// (allocates: call it off the audio thread).
    pub(crate) fn new(
        sample_rate: f32,
        ramp_len: u32,
        setup: &ChannelSetup,
        any_solo: bool,
    ) -> Self {
        let mut source = match &setup.instrument {
            Instrument::Sampler { sample, .. } | Instrument::EditedSampler { sample, .. } => {
                let mut sampler = Sampler::new(sample_rate);
                sampler.set_sample(sample.clone());
                if let Some(bank) = setup.instrument.sampler_revision() {
                    sampler.set_revision(bank.clone());
                }
                Source::Sampler(sampler)
            }
            Instrument::Synth { .. } => Source::Synth(Box::new(Synth::new(sample_rate))),
        };
        let device = source.device();
        for (index, &value) in (0u32..).zip(setup.instrument.params()) {
            device.set_param(index, value);
        }
        let [l, r] = setup.mix.gains(setup.mix.audible(any_solo));
        let idle = matches!(source, Source::Sampler(_));
        Self {
            host: None,
            id: setup.id,
            instance: 0,
            source,
            mix: setup.mix,
            base_params: setup
                .instrument
                .spec()
                .iter()
                .enumerate()
                .map(|(i, &(_, _, d))| setup.instrument.params().get(i).copied().unwrap_or(d))
                .collect(),
            parameter_automated: vec![false; setup.instrument.spec().len()],
            kind: setup.instrument.kind(),
            automated: false,
            choke: setup.choke,
            gain: [Ramp::at(l), Ramp::at(r)],
            ramp_len,
            fade: None,
            last_sample: [0.; 2],
            swap_tail: None,
            leaving: false,
            idle,
            events: [NO_EVENT; CHANNEL_EVENTS],
            count: 0,
            #[cfg(test)]
            never_skip: false,
        }
    }

    pub(crate) fn capture_automation(
        &self,
        output: &crate::automation_meter::AutomationMeterShared,
        frames: u64,
        seek: u64,
    ) {
        let targets = match &self.source {
            Source::Sampler(s) => s.parameter_targets(),
            Source::Synth(s) => s.parameter_targets(),
            #[cfg(test)]
            Source::Recording(_) => return,
        };
        output.publish(
            self.instance,
            frames,
            seek,
            self.kind,
            targets,
            &self.parameter_automated,
        );
    }

    pub(crate) fn synth_meter(&self) -> Option<crate::SynthMeter> {
        let Source::Synth(synth) = &self.source else {
            return None;
        };
        let mut meter = crate::SynthMeter {
            instance: self.instance,
            frames: 0, // Stamped by the processor at capture.
            motion: std::array::from_fn(|i| synth.meter(7 + i as u32)),
            levels: std::array::from_fn(|i| synth.meter(i as u32)),
            scope: [0.0; crate::SYNTH_SCOPE_LEN],
        };
        if meter.levels[2] > 0.0 {
            synth.meter_array(6, &mut meter.scope);
        } else {
            meter.levels = [0.0; 6];
        }
        Some(meter)
    }

    pub(crate) fn automate(
        &mut self,
        schedule: &crate::AutomationSchedule,
        tick: Option<f64>,
        any_solo: bool,
    ) {
        use crate::AutomationTarget as T;
        let volume = tick.and_then(|t| schedule.value_at(T::ChannelVolume(self.id), t));
        let pan = tick.and_then(|t| schedule.value_at(T::ChannelPan(self.id), t));
        let mut active = volume.is_some() || pan.is_some();
        for (param, &base) in self.base_params.iter().enumerate() {
            let value = tick.and_then(|t| {
                schedule.value_at(
                    T::InstrumentParam {
                        channel: self.id,
                        instrument: self.kind,
                        param: param as u32,
                    },
                    t,
                )
            });
            active |= value.is_some();
            if let Some(value) = value {
                self.source.device().set_param(param as u32, value);
            } else if self.parameter_automated[param] {
                self.source.device().set_param(param as u32, base);
            }
            self.parameter_automated[param] = value.is_some();
        }
        if active || self.automated {
            let effective = ChannelMix {
                volume: volume.unwrap_or(self.mix.volume),
                pan: pan.unwrap_or(self.mix.pan),
                ..self.mix
            };
            for (ramp, target) in self
                .gain
                .iter_mut()
                .zip(effective.gains(effective.audible(any_solo)))
            {
                if ramp.target() != target {
                    ramp.start(target, self.ramp_len);
                }
            }
        }
        self.automated = active;
    }

    pub(crate) fn set_host(&mut self, host: Option<grooviq_dsp::HostTransport>) {
        self.host = host;
    }

    pub(crate) fn id(&self) -> ChannelId {
        self.id
    }

    pub(crate) fn solo(&self) -> bool {
        self.mix.solo
    }

    pub(crate) fn choke_group(&self) -> u8 {
        self.choke
    }

    pub(crate) fn set_choke_group(&mut self, group: u8) {
        self.choke = group;
    }

    /// Stores the mix; [`Self::retarget`] then starts the ramps (solo depends on every
    /// channel).
    pub(crate) fn set_mix(&mut self, mix: ChannelMix) {
        self.mix = mix;
    }

    /// Ramps the gains toward the mix's (when they change), for `any_solo`.
    pub(crate) fn retarget(&mut self, any_solo: bool) {
        let targets = self.mix.gains(self.mix.audible(any_solo));
        for (ramp, target) in self.gain.iter_mut().zip(targets) {
            if ramp.target() != target {
                ramp.start(target, self.ramp_len);
            }
        }
    }

    /// Puts the gains at their targets at once (for a graph being built).
    pub(crate) fn settle(&mut self, any_solo: bool) {
        let [l, r] = self.mix.gains(self.mix.audible(any_solo));
        self.gain = [Ramp::at(l), Ramp::at(r)];
    }

    /// Sets a parameter of the instrument, by its index in the instrument's own `SPEC`.
    pub(crate) fn set_param(&mut self, index: u32, value: f32) {
        if let Some(base) = self.base_params.get_mut(index as usize) {
            *base = value;
        }
        self.source.device().set_param(index, value);
    }

    /// Sets a sampler parameter; a synth channel ignores it.
    pub(crate) fn set_sampler_param(&mut self, index: u32, value: f32) {
        if let Source::Sampler(sampler) = &mut self.source {
            if let Some(base) = self.base_params.get_mut(index as usize) {
                *base = value;
            }
            sampler.set_param(index, value);
        }
    }

    /// Swaps a sampler's sample (silencing the voices) and returns the old one, to be freed
    /// elsewhere. A synth channel takes none and hands `sample` back.
    pub(crate) fn set_sample(&mut self, sample: Option<Arc<SampleBuf>>) -> Option<Arc<SampleBuf>> {
        match &mut self.source {
            Source::Sampler(sampler) => {
                self.swap_tail = None;
                self.last_sample = [0.; 2];
                sampler.set_sample(sample)
            }
            Source::Synth(_) => sample,
            #[cfg(test)]
            Source::Recording(_) => sample,
        }
    }

    pub(crate) fn publish_sampler(&mut self, update: &mut crate::command::SamplerUpdate) {
        let Source::Sampler(sampler) = &mut self.source else {
            return;
        };
        update.sample = if update.replace {
            // Earlier note-ons must not trigger the replacement. Later ones
            // already see its complete parameter and bank snapshot.
            self.count = 0;
            if !self.idle {
                self.swap_tail = Some(self.last_sample.map(|value| {
                    let mut ramp = Ramp::at(value);
                    ramp.start(0., self.ramp_len);
                    ramp
                }));
            }
            sampler.set_sample(update.sample.take())
        } else {
            sampler.use_original(update.sample.take())
        };
        update.bank = update
            .bank
            .take()
            .and_then(|bank| sampler.set_revision(bank));
        for (i, change) in update.changes.iter().enumerate() {
            if let Some(value) = change {
                self.base_params[i] = *value;
                if !self.parameter_automated[i] {
                    sampler.set_param(i as u32, *value);
                }
            }
        }
    }

    pub(crate) fn take_retired_revision(&mut self) -> Option<Arc<RegionBank>> {
        match &mut self.source {
            Source::Sampler(sampler) => sampler.take_retired_revision(),
            _ => None,
        }
    }

    pub(crate) fn events_full(&self) -> bool {
        self.count == CHANNEL_EVENTS
    }

    /// Queues a note for the next render, in offset order (after every queued event at the
    /// same offset, so arrival order holds there); false (and dropped) if the buffer is full.
    /// Preview notes and sequenced ones arrive separately, so this keeps the block sorted.
    pub(crate) fn push_event(&mut self, event: NoteEvent) -> bool {
        if self.count == CHANNEL_EVENTS {
            return false;
        }
        let mut i = self.count;
        while i > 0 && self.events[i - 1].offset > event.offset {
            self.events[i] = self.events[i - 1];
            i -= 1;
        }
        self.events[i] = event;
        self.count += 1;
        true
    }

    /// The offsets of the note-ons queued for the next block, in order. A note-on with
    /// velocity 0 is a note-off and is not one.
    pub(crate) fn note_on_offsets(&self) -> impl Iterator<Item = u32> + '_ {
        self.events[..self.count]
            .iter()
            .filter(|e| e.on && e.velocity > 0.0)
            .map(|e| e.offset)
    }

    /// Fades the channel out over 5 ms, then silences it (a note in those 5 ms fades too).
    pub(crate) fn fade_out(&mut self) {
        if self.fade.is_none() {
            let mut fade = Ramp::at(1.0);
            fade.start(0.0, self.ramp_len);
            self.fade = Some(fade);
        }
    }

    /// The channel is removed: it fades out (the notes queued so far play into the fade).
    pub(crate) fn leave(&mut self) {
        self.leaving = true;
        self.fade_out();
    }

    pub(crate) fn leaving(&self) -> bool {
        self.leaving
    }

    /// Removed and silent for good: ready for the trash queue.
    pub(crate) fn departed(&self) -> bool {
        self.leaving && self.fade.is_none()
    }

    /// Cuts every note (`AllSoundOff`): the note-ons queued so far are dropped (their note-offs
    /// stay, finding nothing) and the instrument chokes, its voices fading over 3 ms. Notes
    /// queued after the call play in full.
    pub(crate) fn choke_all(&mut self) {
        let mut kept = 0;
        for i in 0..self.count {
            let e = self.events[i];
            if !(e.on && e.velocity > 0.0) {
                self.events[kept] = e;
                kept += 1;
            }
        }
        self.count = kept;
        self.source.device().choke();
    }

    #[cfg(test)]
    fn render(&mut self, l: &mut [f32; BLOCK], r: &mut [f32; BLOCK], chokes: &[u32]) -> bool {
        self.render_with_preview(l, r, chokes, None, None)
    }

    /// Renders one block into `l`/`r` (overwritten) and clears the events. `chokes` are the
    /// offsets, sorted and distinct, at which other channels of its choke group start notes:
    /// the block renders in pieces split there, the instrument choking at each split (before
    /// this channel's own notes at that offset). Returns false, with `l`/`r` untouched, for a
    /// silent block (nothing sounds and no note arrives), so the caller can skip it.
    pub(crate) fn render_with_preview(
        &mut self,
        l: &mut [f32; BLOCK],
        r: &mut [f32; BLOCK],
        chokes: &[u32],
        preview: Option<&mut crate::sampler_preview::Player>,
        outgoing: Option<&mut crate::sampler_preview::Player>,
    ) -> bool {
        let here = |p: &&mut crate::sampler_preview::Player| {
            p.ticket.instance == self.instance && !p.silent()
        };
        let preview = preview.filter(here);
        let outgoing = outgoing.filter(here);
        let count = std::mem::take(&mut self.count);
        #[cfg(test)]
        let skip = !self.never_skip;
        #[cfg(not(test))]
        let skip = true;
        // A choke of a silent instrument does nothing.
        if skip && self.idle && count == 0 && preview.is_none() && outgoing.is_none() {
            if let Source::Synth(synth) = &mut self.source {
                // Keep the original span boundaries: each span decays the peak meters once.
                let mut start = 0;
                for end in chokes.iter().copied().chain(std::iter::once(BLOCK as u32)) {
                    if end > start {
                        let frames = end - start;
                        if let Some(host) = self.host {
                            synth.set_transport(&host.span(start, frames).unwrap());
                        }
                        synth.advance_silent(frames as usize);
                        start = end;
                    }
                }
            }
            // Everything that moves with time still moves, exactly as if the block of silence
            // were rendered: the gains (a mix change completes on time) and the fade (which
            // must end, not wait to fade the next note).
            for ramp in &mut self.gain {
                ramp.advance(BLOCK as u32);
            }
            if let Some(fade) = &mut self.fade {
                fade.advance(BLOCK as u32);
                if fade.done() {
                    self.reset();
                }
            }
            return false;
        }
        let device = self.source.device();
        let events = &mut self.events[..count];
        // Each piece gets the events in it, their offsets made relative to its start.
        let (mut start, mut first) = (0, 0);
        for &split in chokes {
            let split = split as usize;
            if split > start {
                let end = first + events[first..].partition_point(|e| (e.offset as usize) < split);
                for e in &mut events[first..end] {
                    e.offset -= start as u32;
                }
                if let Some(host) = self.host {
                    device.set_transport(&host.span(start as u32, (split - start) as u32).unwrap());
                }
                device.process(
                    &mut l[start..split],
                    &mut r[start..split],
                    None,
                    &events[first..end],
                );
                (start, first) = (split, end);
            }
            device.choke();
        }
        for e in &mut events[first..] {
            e.offset -= start as u32;
        }
        if let Some(host) = self.host {
            device.set_transport(&host.span(start as u32, (BLOCK - start) as u32).unwrap());
        }
        device.process(&mut l[start..], &mut r[start..], None, &events[first..]);
        if let Some(tail) = &mut self.swap_tail {
            for (a, b) in l.iter_mut().zip(r.iter_mut()) {
                *a += tail[0].tick();
                *b += tail[1].tick();
            }
            if tail[0].done() {
                self.swap_tail = None;
            }
        }
        self.last_sample = [l[BLOCK - 1], r[BLOCK - 1]];
        // Share the channel's route and gain ramps, never its choke or swap tail.
        if let Some(player) = outgoing {
            player.render(l, r);
        }
        if let Some(player) = preview {
            player.render(l, r);
        }
        for (a, b) in l.iter_mut().zip(r.iter_mut()) {
            *a *= self.gain[0].tick();
            *b *= self.gain[1].tick();
        }
        if let Some(fade) = &mut self.fade {
            for (a, b) in l.iter_mut().zip(r.iter_mut()) {
                let gain = fade.tick();
                *a *= gain;
                *b *= gain;
            }
            if fade.done() {
                // Every voice stops at once now that nothing can be heard.
                self.reset();
            }
        }
        self.idle = match &mut self.source {
            Source::Sampler(sampler) => {
                let idle = self.swap_tail.is_none() && sampler.active_voices() == 0;
                if idle {
                    // Settle output smoothing while preserving note-off ownership.
                    sampler.settle();
                }
                idle
            }
            Source::Synth(synth) => synth.is_silent(),
            #[cfg(test)]
            Source::Recording(_) => false,
        };
        true
    }

    pub(crate) fn reset_guarded(
        &mut self,
        preview: Option<&mut crate::sampler_preview::Player>,
        outgoing: Option<&mut crate::sampler_preview::Player>,
    ) {
        for player in [preview, outgoing].into_iter().flatten() {
            if player.ticket.instance == self.instance {
                player.abort();
            }
        }
        self.reset();
    }

    /// Silences every voice, keeping the sample, the parameters and the mix.
    pub(crate) fn reset(&mut self) {
        self.source.device().reset();
        self.swap_tail = None;
        self.last_sample = [0.; 2];
        self.fade = None;
        self.idle = match &self.source {
            Source::Sampler(_) => true,
            Source::Synth(synth) => synth.is_silent(),
            #[cfg(test)]
            Source::Recording(_) => false,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::ramp_len;
    use crate::state::ChannelMix;
    use grooviq_dsp::sampler::SPEC;

    const SR: f32 = 48_000.0;
    /// The sampler's gain parameter (dB).
    const GAIN: u32 = 12;

    fn node(never_skip: bool) -> ChannelNode {
        let l: Vec<f32> = (0..200).map(|i| 0.9 * libm::powf(0.97, i as f32)).collect();
        let sample = Arc::new(SampleBuf {
            rate: SR,
            r: l.clone(),
            l,
        });
        let params = SPEC.iter().map(|&(_, _, d)| d).collect();
        let setup =
            ChannelSetup::sampler(ChannelId(1), Some(sample), params, ChannelMix::default());
        let mut node = ChannelNode::new(SR, ramp_len(SR), &setup, false);
        node.never_skip = never_skip;
        node
    }

    fn note(offset: u32) -> NoteEvent {
        NoteEvent {
            offset,
            key: 60,
            velocity: 0.9,
            on: true,
            slide: false,
            id: 60,
        }
    }

    #[test]
    fn events_queue_in_offset_order_and_keep_arrival_order_at_one_offset() {
        let mut n = node(true);
        let ev = |offset, key, on| NoteEvent {
            offset,
            key,
            velocity: 0.5,
            on,
            slide: false,
            id: u64::from(key),
        };
        for e in [
            ev(10, 1, true),
            ev(40, 2, true),
            ev(10, 1, false),
            ev(5, 3, false),
            ev(40, 2, false),
            ev(63, 4, true),
            ev(0, 5, true),
        ] {
            assert!(n.push_event(e));
        }
        let got: Vec<(u32, u8, bool)> = n.events[..n.count]
            .iter()
            .map(|e| (e.offset, e.key, e.on))
            .collect();
        assert_eq!(
            got,
            [
                (0, 5, true),
                (5, 3, false),
                (10, 1, true),
                (10, 1, false),
                (40, 2, true),
                (40, 2, false),
                (63, 4, true)
            ]
        );
        while n.push_event(ev(1, 9, true)) {}
        assert!(n.events_full());
        assert!(!n.push_event(ev(0, 9, false)));
    }

    /// Skipping silent blocks renders exactly what rendering them would: notes, fades that
    /// outlive their voice, fades started while silent, and mix changes while silent.
    #[test]
    fn skipping_silent_blocks_never_changes_the_output() {
        let (mut skip, mut full) = (node(false), node(true));
        let half = ChannelMix {
            volume: 0.5,
            pan: -0.3,
            ..ChannelMix::default()
        };
        let mut skipped = 0;
        for block in 0..200 {
            for n in [&mut skip, &mut full] {
                match block {
                    // A one-shot, faded out before it ends by itself.
                    0 => assert!(n.push_event(note(0))),
                    2 => n.fade_out(),
                    // Long after: plays in full.
                    75 => assert!(n.push_event(note(10))),
                    // AllSoundOff while silent, then a note inside its 5 ms.
                    100 => n.fade_out(),
                    101 => assert!(n.push_event(note(3))),
                    // A mix change while silent, then a note after its ramp.
                    140 => {
                        n.set_mix(half);
                        n.retarget(false);
                    }
                    141 => assert!(n.push_event(note(0))),
                    // A gain change while a note sounds; the note ends long before the gain
                    // settles, and a note after many silent blocks starts at the new gain.
                    160 => assert!(n.push_event(note(0))),
                    161 => n.set_param(GAIN, -20.0),
                    185 => assert!(n.push_event(note(0))),
                    _ => {}
                }
            }
            let (mut sl, mut sr) = ([0.0; BLOCK], [0.0; BLOCK]);
            let (mut fl, mut fr) = ([0.0; BLOCK], [0.0; BLOCK]);
            if !skip.render(&mut sl, &mut sr, &[]) {
                skipped += 1;
                sl = [0.0; BLOCK];
                sr = [0.0; BLOCK];
            }
            assert!(full.render(&mut fl, &mut fr, &[]));
            assert!(sl == fl && sr == fr, "block {block}");
        }
        assert!(skipped > 150, "the skip ran: {skipped}");
    }

    #[test]
    fn skipping_silent_synth_blocks_preserves_audio_and_meters() {
        use grooviq_dsp::synth::{PARAM_IDS, SPEC};

        let param = |name| PARAM_IDS.iter().position(|&id| id == name).unwrap() as u32;
        let setup = ChannelSetup::synth(
            ChannelId(1),
            SPEC.iter().map(|&(_, _, d)| d).collect(),
            ChannelMix::default(),
        );
        for with_host in [false, true] {
            let mut skip = ChannelNode::new(SR, ramp_len(SR), &setup, false);
            let mut full = ChannelNode::new(SR, ramp_len(SR), &setup, false);
            full.never_skip = true;
            let mut clock = crate::transport::TransportClock::new(SR, 140.0);
            clock.start(0, None);
            let mut skipped = 0;
            for block in 0..460 {
                let frame = block * BLOCK as u64;
                if block == 130 {
                    clock.set_bpm(frame, 82.0);
                }
                let host = with_host.then(|| clock.host(frame, 0, 0, false, None));
                for node in [&mut skip, &mut full] {
                    node.set_host(host);
                    match block {
                        0 => {
                            node.set_param(param("lfo_amount"), 0.85);
                            node.set_param(param("lfo_target"), 1.0);
                            node.set_param(param("amp_release"), 18.0);
                        }
                        72 => {
                            node.set_param(param("lfo_rate"), 17.0);
                            node.set_mix(ChannelMix {
                                volume: 0.5,
                                pan: -0.3,
                                ..ChannelMix::default()
                            });
                            node.retarget(false);
                        }
                        73 => assert!(node.push_event(note(0))),
                        80 => assert!(node.push_event(NoteEvent {
                            on: false,
                            ..note(11)
                        })),
                        82 => node.set_param(param("master"), -20.0),
                        180 => assert!(node.push_event(note(63))),
                        270 => node.fade_out(),
                        350 => assert!(node.push_event(note(17))),
                        360 => node.reset(),
                        450 => assert!(node.push_event(note(1))),
                        _ => {}
                    }
                }

                // A group peer's chokes split silent blocks while the previous note's peaks
                // decay. The note at frame 63 of block 180 exposes those peaks again.
                let chokes: &[u32] = match block {
                    110..=149 | 182 | 183 | 240 => &[0, 11, 37, 63],
                    _ => &[],
                };
                let sentinel = [1.0; BLOCK];
                let (mut sl, mut sr) = (sentinel, sentinel);
                let (mut fl, mut fr) = ([0.0; BLOCK], [0.0; BLOCK]);
                let rendered = skip.render(&mut sl, &mut sr, chokes);
                assert!(full.render(&mut fl, &mut fr, chokes));
                if !rendered {
                    skipped += 1;
                    assert_eq!((sl, sr), (sentinel, sentinel), "block {block}");
                    sl.fill(0.0);
                    sr.fill(0.0);
                }
                assert_eq!(sl.map(f32::to_bits), fl.map(f32::to_bits), "left {block}");
                assert_eq!(sr.map(f32::to_bits), fr.map(f32::to_bits), "right {block}");
                let (a, b) = (skip.synth_meter().unwrap(), full.synth_meter().unwrap());
                assert_eq!(
                    a.motion.map(f32::to_bits),
                    b.motion.map(f32::to_bits),
                    "motion {block}"
                );
                assert_eq!(
                    a.levels.map(f32::to_bits),
                    b.levels.map(f32::to_bits),
                    "levels {block}"
                );
                assert_eq!(
                    a.scope.map(f32::to_bits),
                    b.scope.map(f32::to_bits),
                    "scope {block}"
                );
                if matches!(block, 81 | 182 | 359) {
                    assert!(rendered && b.levels[2] > 0.0, "active tail/voice {block}");
                    assert!(fl.iter().any(|&x| x != 0.0), "audible block {block}");
                }
                if matches!(block, 72 | 110..=149 | 240 | 270 | 274 | 360) {
                    assert!(!rendered, "silent block {block} must skip");
                }
            }
            assert!(skipped > 350, "the skip ran: {skipped}");
        }
    }
}

#[cfg(test)]
mod automation_tests {
    use super::*;
    use crate::*;
    fn schedule() -> AutomationSchedule {
        AutomationSchedule::build(
            vec![AutomationClip {
                target: AutomationTarget::ChannelVolume(ChannelId(7)),
                priority: 1,
                start_tick: 0,
                offset_tick: 0,
                length_ticks: 960,
                points: vec![
                    AutomationPoint {
                        tick: 0,
                        value: 0.0,
                        segment: AutomationSegment::Linear,
                    },
                    AutomationPoint {
                        tick: 960,
                        value: 2.0,
                        segment: AutomationSegment::Hold,
                    },
                ],
            }],
            &[ChannelSetup::sampler(
                ChannelId(7),
                None,
                vec![],
                ChannelMix::default(),
            )],
        )
        .unwrap()
    }
    #[test]
    fn publication_changes_only_the_base_while_automation_owns_start() {
        use grooviq_dsp::sampler::{SPEC, START};
        let id = ChannelId(1);
        let mut pcm = vec![0.; 1024];
        pcm[256] = 0.25;
        pcm[512] = 0.5;
        let sample = Arc::new(SampleBuf {
            rate: 48000.,
            r: pcm.clone(),
            l: pcm,
        });
        let mut params = SPEC.map(|(_, _, d)| d);
        params[14] = 0.;
        let setup = ChannelSetup::sampler(
            id,
            Some(sample.clone()),
            params.to_vec(),
            ChannelMix::default(),
        );
        let mut node = ChannelNode::new(48000., 240, &setup, false);
        let schedule = AutomationSchedule::build(
            vec![AutomationClip {
                target: AutomationTarget::InstrumentParam {
                    channel: id,
                    instrument: InstrumentKind::Sampler,
                    param: START as u32,
                },
                priority: 1,
                start_tick: 0,
                offset_tick: 0,
                length_ticks: 960,
                points: vec![AutomationPoint {
                    tick: 0,
                    value: 0.5,
                    segment: AutomationSegment::Hold,
                }],
            }],
            &[setup],
        )
        .unwrap();
        node.automate(&schedule, Some(0.), false);
        let mut changes = [None; SPEC.len()];
        changes[START] = Some(0.25);
        node.publish_sampler(&mut crate::command::SamplerUpdate {
            preview: None,
            channel: id,
            instance: node.instance,
            replace: true,
            sample: Some(sample),
            bank: None,
            changes,
        });
        let hit = |node: &mut ChannelNode, id| {
            assert!(node.push_event(NoteEvent {
                offset: 0,
                key: 60,
                velocity: 1.,
                on: true,
                slide: false,
                id
            }));
            let mut l = [0.; BLOCK];
            assert!(node.render(&mut l, &mut [0.; BLOCK], &[]));
            l[0]
        };
        // Render before the next automation pass can reapply the overlay.
        assert_eq!(hit(&mut node, 1), 0.5);
        node.automate(&schedule, None, false);
        assert_eq!(hit(&mut node, 2), 0.25);
    }

    #[test]
    fn delivered_targets_and_latest_base_restoration() {
        let setup = ChannelSetup::sampler(ChannelId(7), None, vec![], ChannelMix::default());
        let mut node = ChannelNode::new(48000.0, 240, &setup, false);
        let schedule = schedule();
        for (tick, value) in [(0.0, 0.0), (240.0, 0.5), (480.0, 1.0), (720.0, 1.5)] {
            node.automate(&schedule, Some(tick), false);
            assert_eq!(node.gain[0].target(), value);
            assert_eq!(node.mix.volume, 1.0);
        }
        node.set_mix(ChannelMix {
            volume: 0.25,
            ..ChannelMix::default()
        });
        node.automate(&schedule, Some(800.0), false);
        node.automate(&schedule, None, false);
        assert_eq!(node.gain[0].target(), 0.25);
        node.automate(&schedule, Some(960.0), false);
        assert_eq!(node.gain[0].target(), 0.25);
    }
}

#[cfg(test)]
mod transport_tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    struct Recorder {
        pending: Option<grooviq_dsp::HostTransport>,
        seen: Arc<Mutex<Vec<grooviq_dsp::HostTransport>>>,
    }
    impl Device for Recorder {
        fn set_param(&mut self, _: u32, _: f32) {}
        fn reset(&mut self) {}
        fn set_transport(&mut self, h: &grooviq_dsp::HostTransport) {
            assert!(self.pending.replace(*h).is_none());
        }
        fn process(
            &mut self,
            l: &mut [f32],
            r: &mut [f32],
            _: Option<(&[f32], &[f32])>,
            _: &[NoteEvent],
        ) {
            let h = self.pending.take().expect("host facts precede every span");
            assert_eq!(h.frames as usize, l.len());
            self.seen.lock().unwrap().push(h);
            l.fill(0.0);
            r.fill(0.0);
        }
    }
    struct Parameters(Arc<Mutex<Vec<(u32, f32)>>>);
    impl Device for Parameters {
        fn reset(&mut self) {}
        fn set_param(&mut self, index: u32, value: f32) {
            self.0.lock().unwrap().push((index, value));
        }
        fn process(
            &mut self,
            _: &mut [f32],
            _: &mut [f32],
            _: Option<(&[f32], &[f32])>,
            _: &[NoteEvent],
        ) {
        }
    }
    #[test]
    fn recording_device_receives_native_targets_and_manual_base() {
        use crate::*;
        let setup = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
        let mut node = ChannelNode::new(48000.0, 240, &setup, false);
        let seen = Arc::new(Mutex::new(Vec::new()));
        node.source = Source::Recording(Box::new(Parameters(seen.clone())));
        let target = AutomationTarget::InstrumentParam {
            channel: ChannelId(1),
            instrument: InstrumentKind::Sampler,
            param: 1,
        };
        let schedule = AutomationSchedule::build(
            vec![AutomationClip {
                target,
                priority: 1,
                start_tick: 0,
                offset_tick: 0,
                length_ticks: 960,
                points: vec![
                    AutomationPoint {
                        tick: 0,
                        value: -24.0,
                        segment: AutomationSegment::Linear,
                    },
                    AutomationPoint {
                        tick: 960,
                        value: 24.0,
                        segment: AutomationSegment::Hold,
                    },
                ],
            }],
            &[setup],
        )
        .unwrap();
        for frame in [0, 64, 128, 192, 6000, 12000, 18000] {
            let tick = frame as f64 / (48000.0 * 60.0 / (120.0 * 960.0));
            let expected = (-24.0 + 48.0 * tick / 960.0) as f32;
            seen.lock().unwrap().clear();
            node.automate(&schedule, Some(tick), false);
            assert_eq!(
                seen.lock()
                    .unwrap()
                    .iter()
                    .find(|(i, _)| *i == 1)
                    .unwrap()
                    .1,
                expected
            );
        }
        node.set_param(1, 7.0);
        node.automate(&schedule, Some(800.0), false);
        seen.lock().unwrap().clear();
        node.automate(&schedule, None, false);
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .find(|(i, _)| *i == 1)
                .unwrap()
                .1,
            7.0
        );
    }
    #[test]
    fn every_actual_choke_span_receives_canonical_facts() {
        let setup = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
        let mut node = ChannelNode::new(8000.0, 40, &setup, false);
        let seen = Arc::new(Mutex::new(Vec::new()));
        node.source = Source::Recording(Box::new(Recorder {
            pending: None,
            seen: seen.clone(),
        }));
        node.idle = false;
        let mut clock = crate::transport::TransportClock::new(8000.0, 400.0);
        clock.start(0, None);
        let host = clock.host(
            0,
            9,
            2,
            true,
            Some(crate::SongLoop {
                start_tick: 0,
                end_tick: 1,
            }),
        );
        node.set_host(Some(host));
        node.render(&mut [0.0; BLOCK], &mut [0.0; BLOCK], &[0, 1, 17, 63]);
        let spans = seen.lock().unwrap();
        assert_eq!(
            spans.iter().map(|h| h.frames).collect::<Vec<_>>(),
            [1, 16, 46, 1]
        );
        let positions: Vec<_> = spans
            .iter()
            .flat_map(|h| (0..h.frames).map(|i| h.position_at(i).unwrap()))
            .collect();
        assert_eq!(
            positions,
            (0..64)
                .map(|i| host.position_at(i).unwrap())
                .collect::<Vec<_>>()
        );
        let edges: Vec<_> = spans
            .iter()
            .flat_map(|h| {
                h.edges()
                    .map(|e| (h.frame + u64::from(e.offset), e.iteration))
            })
            .collect();
        assert_eq!(
            edges,
            host.edges()
                .map(|e| (u64::from(e.offset), e.iteration))
                .collect::<Vec<_>>()
        );
    }
}

#[cfg(test)]
impl ChannelNode {
    pub(crate) fn gain_target(&self) -> f32 {
        self.gain[0].target()
    }
}
