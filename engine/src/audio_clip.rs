//! Fixed-second audio. Voices borrow the immutable bank by index; only SongData owns buffers.
use crate::{BLOCK, ControlError, MAX_SONG_TICKS, SampleBuf, SongLoop};
use std::sync::Arc;
pub const MAX_AUDIO_VOICES: usize = 256;
#[derive(Clone, Debug, PartialEq)]
pub struct AudioAsset {
    pub id: u32,
    pub source_rate: u32,
    pub source_frames: u64,
    pub decoded: Option<Arc<SampleBuf>>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AudioClip {
    pub id: u32,
    pub asset: u32,
    pub start_tick: u64,
    pub source_start: u64,
    pub source_end: u64,
    pub gain: f32,
    pub reverse: bool,
    pub fade_in: u64,
    pub fade_out: u64,
}
impl AudioClip {
    fn origin(self) -> (u32, bool, u64) {
        let start = if self.reverse {
            self.source_end
        } else {
            self.source_start
        };
        (self.asset, self.reverse, start)
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioDiagnostic {
    pub asset: u32,
    pub message: &'static str,
}
#[derive(Clone, Debug, PartialEq)]
struct Entry {
    clip: AudioClip,
    asset: usize,
}
#[derive(Clone, Debug, Default, PartialEq)]
struct Bank {
    assets: Vec<AudioAsset>,
    entries: Vec<Entry>,
    ends: Vec<f64>,
    leaves: usize,
}
/// The immutable bank plus a playlist-track route per entry, kept outside the bank: a
/// track-only move replaces the routes and keeps the bank (and so every voice's progress).
#[derive(Clone, Debug, Default)]
pub struct AudioSchedule {
    bank: Arc<Bank>,
    /// Aligned to the bank's entries, or empty: no clip has a track.
    routes: Arc<Vec<Option<u64>>>,
    exchange: Option<Arc<Exchange>>,
}

// Transient control-side metadata is not part of the musical schedule.
impl PartialEq for AudioSchedule {
    fn eq(&self, other: &Self) -> bool {
        self.bank == other.bank && self.routes == other.routes
    }
}

#[derive(Debug)]
struct Exchange {
    // Weak keeps the allocation identity unique without retaining the audio.
    previous: std::sync::Weak<Bank>,
    revision: u64,
    positions: Vec<u32>,
    // Only new or extended entries can need a start. A tempo change alone
    // can put a naturally finished clip back under the playhead.
    resume_since: Vec<u64>,
}

impl AudioSchedule {
    fn revision(&self) -> u64 {
        self.exchange.as_ref().map_or(0, |x| x.revision)
    }

    pub(crate) fn prepare_exchange(&mut self, old: &Self) {
        if self.shares_bank(old) {
            self.exchange.clone_from(&old.exchange);
            return;
        }
        let revision = old.revision() + 1;
        let mut positions = vec![u32::MAX; old.bank.entries.len()];
        let mut resume_since = vec![revision; self.bank.entries.len()];
        let mut prior = old.bank.entries.iter().enumerate().peekable();
        let key = |entry: &Entry| (entry.clip.start_tick, entry.clip.id);
        for (j, b) in self.bank.entries.iter().enumerate() {
            while prior.peek().is_some_and(|(_, a)| key(a) < key(b)) {
                prior.next();
            }
            let Some((i, a)) = prior.next_if(|(_, a)| key(a) == key(b)) else {
                continue;
            };
            let left = &old.bank.assets[a.asset];
            let right = &self.bank.assets[b.asset];
            if a.clip.origin() == b.clip.origin()
                && left.source_rate == right.source_rate
                && matches!((&left.decoded, &right.decoded), (Some(l), Some(r)) if Arc::ptr_eq(l,r))
            {
                positions[i] = j as u32;
                if b.clip.source_end - b.clip.source_start
                    <= a.clip.source_end - a.clip.source_start
                {
                    resume_since[j] = old.exchange.as_ref().map_or(0, |x| x.resume_since[i]);
                }
            }
        }
        self.exchange = Some(Arc::new(Exchange {
            previous: Arc::downgrade(&old.bank),
            revision,
            positions,
            resume_since,
        }));
    }

    /// Whether clones retain the same immutable runtime bank.
    pub fn shares_bank(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.bank, &other.bank)
    }

    /// Future onsets are excluded from a region export; existing sources retain fixed seconds.
    pub(crate) fn before_tick(&self, end: u64) -> Result<Self, ControlError> {
        Self::build(
            self.bank.assets.clone(),
            self.bank
                .entries
                .iter()
                .filter(|e| e.clip.start_tick < end)
                .map(|e| e.clip)
                .collect(),
        )
        .and_then(|(schedule, _)| schedule.with_tracks(&self.tracks()))
    }

    /// The same bank (shared, not copied) with each clip routed to the playlist track
    /// `tracks` names for its ID; clips it does not name have no route (unheard when routed;
    /// LegacyDirect ignores routes). Two entries for one clip are `Rejected`. Off-thread.
    pub fn with_tracks(&self, tracks: &[(u32, u64)]) -> Result<Self, ControlError> {
        let mut sorted = tracks.to_vec();
        sorted.sort_unstable();
        if sorted.windows(2).any(|w| w[0].0 == w[1].0) {
            return Err(ControlError::Rejected);
        }
        let routes = self
            .bank
            .entries
            .iter()
            .map(|e| {
                sorted
                    .binary_search_by_key(&e.clip.id, |t| t.0)
                    .ok()
                    .map(|at| sorted[at].1)
            })
            .collect();
        Ok(Self {
            bank: Arc::clone(&self.bank),
            routes: Arc::new(routes),
            exchange: self.exchange.clone(),
        })
    }

    /// `(clip, track)` for every routed clip, in entry order.
    pub fn tracks(&self) -> Vec<(u32, u64)> {
        self.bank
            .entries
            .iter()
            .zip(self.routes.iter())
            .filter_map(|(e, t)| t.map(|t| (e.clip.id, t)))
            .collect()
    }

    /// Each entry's playlist track, in entry order.
    pub(crate) fn entry_routes(&self) -> impl Iterator<Item = Option<u64>> + '_ {
        (0..self.bank.entries.len()).map(|entry| self.route(entry))
    }

    /// The playlist track of entry `entry`, if routed. Real-time safe.
    pub(crate) fn route(&self, entry: usize) -> Option<u64> {
        self.routes.get(entry).copied().flatten()
    }
    pub fn is_empty(&self) -> bool {
        self.bank.entries.is_empty()
    }
    pub fn build(
        mut assets: Vec<AudioAsset>,
        mut clips: Vec<AudioClip>,
    ) -> Result<(Self, Vec<AudioDiagnostic>), ControlError> {
        if assets.len() > 4096 || clips.len() > 100000 {
            return Err(ControlError::Rejected);
        }
        assets.sort_by_key(|a| a.id);
        let mut warnings = Vec::new();
        let mut decoded_seen = std::collections::BTreeSet::new();
        let mut decoded_bytes = 0usize;
        for (i, a) in assets.iter().enumerate() {
            if i > 0 && assets[i - 1].id == a.id
                || !(8000..=384000).contains(&a.source_rate)
                || a.source_frames == 0
                || a.source_frames > u64::from(a.source_rate) * 600
            {
                return Err(ControlError::Rejected);
            }
            match &a.decoded {
                None => warnings.push(AudioDiagnostic {
                    asset: a.id,
                    message: "Audio unavailable. Choose Find file… for the original audio.",
                }),
                Some(b) => {
                    if !b.rate.is_finite()
                        || !(8000.0..=384000.0).contains(&b.rate)
                        || b.l.len() != b.r.len()
                        || b.len() as f64 > f64::from(b.rate) * 600.0
                    {
                        return Err(ControlError::Rejected);
                    }
                    if decoded_seen.insert(Arc::as_ptr(b) as usize) {
                        decoded_bytes = decoded_bytes
                            .checked_add(b.len().checked_mul(8).ok_or(ControlError::Rejected)?)
                            .ok_or(ControlError::Rejected)?;
                        if decoded_bytes > 2 * 1024 * 1024 * 1024
                            || b.l.iter().chain(&b.r).any(|x| !x.is_finite())
                        {
                            return Err(ControlError::Rejected);
                        }
                    }
                    if b.rate != a.source_rate as f32 || b.len() as u64 != a.source_frames {
                        warnings.push(AudioDiagnostic{asset:a.id,message:"Decoded geometry differs; saved source time retained, unavailable frames silent"});
                    }
                }
            }
        }
        clips.sort_by_key(|c| c.id);
        if clips.windows(2).any(|w| w[0].id == w[1].id) {
            return Err(ControlError::Rejected);
        }
        clips.sort_by_key(|c| (c.start_tick, c.id));
        let mut bank = Bank {
            assets,
            entries: Vec::with_capacity(clips.len()),
            ends: Vec::new(),
            leaves: 0,
        };
        for c in clips {
            let a = bank
                .assets
                .binary_search_by_key(&c.asset, |a| a.id)
                .map_err(|_| ControlError::Rejected)?;
            let asset = &bank.assets[a];
            if c.start_tick > MAX_SONG_TICKS
                || c.source_start >= c.source_end
                || c.source_end > asset.source_frames
                || !c.gain.is_finite()
                || !(0.0..=2.0).contains(&c.gain)
                || c.fade_in > c.source_end - c.source_start
                || c.fade_out > c.source_end - c.source_start
            {
                return Err(ControlError::Rejected);
            }
            let seconds = (c.source_end - c.source_start) as f64 / f64::from(asset.source_rate);
            // The bank has no tempo: refuse only placements impossible even at 20 BPM.
            // The project compiler admits its actual current-tempo horizon separately.
            let minimum_ticks = (seconds * 20.0 * 16.0).ceil() as u64;
            if c.start_tick
                .checked_add(minimum_ticks)
                .is_none_or(|end| end > MAX_SONG_TICKS)
            {
                return Err(ControlError::Rejected);
            }

            bank.entries.push(Entry { clip: c, asset: a });
        }
        bank.leaves = bank.entries.len().max(1).next_power_of_two();
        bank.ends = vec![0.0; bank.leaves * 2];
        for (i, e) in bank.entries.iter().enumerate() {
            bank.ends[bank.leaves + i] = e.clip.start_tick as f64
                + (e.clip.source_end - e.clip.source_start) as f64
                    / f64::from(bank.assets[e.asset].source_rate)
                    * 6400.0
                + 0.8;
        }
        for i in (1..bank.leaves).rev() {
            bank.ends[i] = bank.ends[i * 2].max(bank.ends[i * 2 + 1]);
        }
        let schedule = Self {
            bank: Arc::new(bank),
            routes: Arc::default(),
            exchange: None,
        };
        schedule.validate_loop(None)?;
        Ok((schedule, warnings))
    }
    /// Conservative circular overlap bound: one extra instance per clip plus complete loop periods.
    /// Includes carry from before a loop change. Refuse rather than steal any voice.
    pub fn validate_loop(&self, region: Option<SongLoop>) -> Result<(), ControlError> {
        if region.is_some_and(|r| r.start_tick >= r.end_tick || r.end_tick > MAX_SONG_TICKS) {
            return Err(ControlError::Rejected);
        }
        let mut events = Vec::with_capacity(self.bank.entries.len() * 2);
        let mut carry = 0usize;
        for e in &self.bank.entries {
            let c = e.clip;
            let duration = (c.source_end - c.source_start) as f64
                / f64::from(self.bank.assets[e.asset].source_rate);
            events.push((c.start_tick as f64, 1i32));
            // One frame at the lowest admitted rate covers onset/end quantization.
            events.push((c.start_tick as f64 + (duration + 1.0 / 8000.0) * 6400.0, -1));
            if let Some(r) = region
                && c.start_tick < r.end_tick
                && c.start_tick as f64 + (duration + 1.0 / 8000.0) * 6400.0 > r.start_tick as f64
            {
                carry = carry.saturating_add(
                    ((duration + 1.0 / 8000.0) * 6400.0 / (r.end_tick - r.start_tick) as f64).ceil()
                        as usize
                        + 1,
                );
            }
        }
        events.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut active = 0i32;
        let mut peak = 0usize;
        for (_, d) in events {
            active += d;
            peak = peak.max(active as usize);
        }
        if peak.saturating_add(carry) > MAX_AUDIO_VOICES {
            Err(ControlError::AudioVoiceLimit)
        } else {
            Ok(())
        }
    }
    pub(crate) fn valid_horizon(&self, end_tick: u64) -> bool {
        self.bank
            .entries
            .last()
            .is_none_or(|e| e.clip.start_tick < end_tick)
    }
    pub fn end_frame(&self, bpm: f32, rate: f32) -> u64 {
        self.bank
            .entries
            .iter()
            .map(|e| {
                let c = e.clip;
                crate::ticks_to_frames(c.start_tick as f64, bpm, rate)
                    + ((c.source_end - c.source_start) as f64 * f64::from(rate)
                        / f64::from(self.bank.assets[e.asset].source_rate))
                    .ceil() as u64
            })
            .max()
            .unwrap_or(0)
    }
}
#[derive(Clone, Copy, Default)]
struct Voice {
    entry: usize,
    cycle: u64,
    seconds: f64,
    frames: u64,
    rate: f32,
    active: bool,
    serial: u64,
}
impl Voice {
    fn position(&self, c: AudioClip, a: &AudioAsset) -> (f64, f64) {
        let elapsed = if self.rate > 0. {
            self.frames as f64 / f64::from(self.rate)
        } else {
            0.
        };
        let progress = (self.seconds + elapsed) * f64::from(a.source_rate);
        let source = if c.reverse {
            c.source_end as f64 - 1. - progress
        } else {
            c.source_start as f64 + progress
        };
        (progress, source)
    }

    fn finished(&self, c: AudioClip, a: &AudioAsset) -> bool {
        self.position(c, a).0 >= (c.source_end - c.source_start) as f64
    }

    fn frame(&mut self, c: AudioClip, a: &AudioAsset, rate: f32) -> Option<[f32; 2]> {
        if self.rate != rate {
            if self.rate > 0.0 {
                self.seconds += self.frames as f64 / f64::from(self.rate);
            }
            self.frames = 0;
            self.rate = rate;
        }
        let (progress, source) = self.position(c, a);
        let length = (c.source_end - c.source_start) as f64;
        if progress >= length {
            self.active = false;
            return None;
        }
        let fade_in = if c.fade_in == 0 {
            1.0
        } else {
            (progress / c.fade_in as f64).min(1.0)
        };
        let fade_out = if c.fade_out == 0 {
            1.0
        } else {
            ((length - progress) / c.fade_out as f64).min(1.0)
        };
        let gain = c.gain * (fade_in * fade_out) as f32;

        self.frames += 1;
        let b = a.decoded.as_ref()?;
        let pos = source * f64::from(b.rate) / f64::from(a.source_rate);
        let lo = c.source_start as f64 * f64::from(b.rate) / f64::from(a.source_rate);
        let hi = c.source_end as f64 * f64::from(b.rate) / f64::from(a.source_rate);
        Some([
            read(&b.l, pos, lo, hi) * gain,
            read(&b.r, pos, lo, hi) * gain,
        ])
    }
}

// Slots stay in voice order until the next render. A matched trim can still
// be undone. Only a lost mapping needs samples before the old bank leaves.
#[derive(Clone, Copy)]
struct Release {
    original: Option<(AudioClip, Option<u64>)>,
    source: f64,
    samples: [[f32; 2]; BLOCK],
    len: usize,
}

impl Release {
    fn capture(&mut self, mut voice: Voice, clip: AudioClip, asset: &AudioAsset, rate: f32) {
        self.source = voice.position(clip, asset).1;
        for frame in self
            .samples
            .iter_mut()
            .take(crate::graph::ramp_len(rate) as usize)
        {
            let Some(sample) = voice.frame(clip, asset, rate) else {
                break;
            };
            *frame = sample;
            self.len += 1;
        }
    }

    fn mix(&self, out: &mut impl AudioOut) {
        let Some((_, track)) = self.original else {
            return;
        };
        let last = self.len.saturating_sub(1);
        for (i, &[l, r]) in self.samples[..last].iter().enumerate() {
            let gain = (last - i) as f32 / last as f32;
            out.add(track, i, l * gain, r * gain);
        }
    }
}

pub(crate) struct Releases {
    rate: f32,
    slots: Box<[Release]>,
    #[cfg(test)]
    comparisons: usize,
}

impl Releases {
    pub(crate) fn new(rate: f32) -> Self {
        let empty = Release {
            original: None,
            source: 0.,
            samples: [[0.; 2]; BLOCK],
            len: 0,
        };
        Self {
            rate,
            slots: vec![empty; MAX_AUDIO_VOICES].into_boxed_slice(),
            #[cfg(test)]
            comparisons: 0,
        }
    }
}

#[derive(Clone)]
pub(crate) struct AudioRuntime {
    voices: [Voice; MAX_AUDIO_VOICES],
    used: usize,
    #[cfg(test)]
    resume_comparisons: usize,
    edited_since: Option<u64>,
    next: usize,
    cycle: u64,
    seek: bool,
    serial: u64,
}
impl Default for AudioRuntime {
    fn default() -> Self {
        Self {
            voices: [Voice::default(); MAX_AUDIO_VOICES],
            used: 0,
            #[cfg(test)]
            resume_comparisons: 0,
            edited_since: None,
            next: 0,
            cycle: 0,
            seek: true,
            serial: 0,
        }
    }
}
impl AudioRuntime {
    pub(crate) fn reset(&mut self) {
        *self = Self::default();
    }
    pub(crate) fn active(&self) -> bool {
        self.voices.iter().any(|v| v.active)
    }
    pub(crate) fn edited(&self) -> bool {
        self.edited_since.is_some()
    }
    pub(crate) fn exchange(
        &mut self,
        old: &AudioSchedule,
        next: &AudioSchedule,
        budget: &mut crate::song::RemapBudget,
        releases: &mut Releases,
    ) {
        if self.seek || old.shares_bank(next) {
            return;
        }
        // A refused message leaves the graph behind the controller. Never
        // interpret an entry number using a different bank's table.
        let Some(map) = next.exchange.as_ref().filter(|map| {
            map.previous.as_ptr() == Arc::as_ptr(&old.bank) && map.revision == old.revision() + 1
        }) else {
            self.reset();
            return;
        };
        if !budget.reserve(self.used) {
            self.reset();
            return;
        }
        let first = !self.edited();
        self.edited_since.get_or_insert(old.revision());
        for (v, release) in self.voices[..self.used].iter_mut().zip(&mut releases.slots) {
            if first {
                release.len = 0;
                release.original = v
                    .active
                    .then(|| (old.bank.entries[v.entry].clip, old.route(v.entry)));
            }
            if v.active {
                let position = map.positions[v.entry];
                v.active = position != u32::MAX;
                if !v.active
                    && let Some((clip, _)) = release.original
                {
                    let asset = &old.bank.assets[old.bank.entries[v.entry].asset];
                    release.capture(*v, clip, asset, releases.rate);
                }
                v.entry = position as usize;
            }
        }
    }

    pub(crate) fn render(
        &mut self,
        s: &AudioSchedule,
        region: Option<SongLoop>,
        clock: &crate::transport::TransportClock,
        f0: u64,
        releases: &mut Releases,
        out: &mut impl AudioOut,
    ) {
        if !clock.playing() {
            self.edited_since = None;
            return;
        }
        let entries = &s.bank.entries;
        // Resume and frame-zero onsets can reuse or grow the old voice prefix.
        let serial = self.serial;
        let pending = &mut releases.slots[..if self.edited() { self.used } else { 0 }];
        if self.edited() {
            for (v, release) in self.voices.iter_mut().zip(pending.iter_mut()) {
                if v.active
                    && let Some((clip, _)) = release.original
                {
                    let e = &entries[v.entry];
                    let a = &s.bank.assets[e.asset];
                    if v.finished(e.clip, a) {
                        release.capture(*v, clip, a, clock.sample_rate());
                        v.active = false;
                    }
                }
            }
            // Covered ticks leave rounded frame-zero onsets for the normal start loop.
            let shift = region.map_or(0, |r| self.cycle * (r.end_tick - r.start_tick));
            let from = clock.covered().saturating_sub(shift);
            self.next = entries.partition_point(|e| e.clip.start_tick < from);
            if region.is_none_or(|r| from < r.end_tick) {
                self.resume(s, clock.tick_at(f0) - shift as f64, clock.bpm());
            }
            self.edited_since = None;
        }
        if entries.is_empty() {
            for release in pending.iter() {
                release.mix(out);
            }
            self.reset();
            return;
        }
        if self.seek {
            self.seek = false;
            let tick = clock.tick_at(f0);
            self.cycle = region.map_or(0, |r| {
                if tick >= r.end_tick as f64 {
                    (tick as u64 - r.start_tick) / (r.end_tick - r.start_tick)
                } else {
                    0
                }
            });
            let shift = region.map_or(0, |r| self.cycle * (r.end_tick - r.start_tick));
            let within = tick - shift as f64;
            self.next = entries.partition_point(|e| (e.clip.start_tick as f64) < within);
            self.resume(s, within, clock.bpm());
        }
        for offset in 0..crate::BLOCK {
            let mut started = offset == 0;
            let frame = f0 + offset as u64;
            // Retire half-open intervals before admitting same-frame onsets.
            for v in &mut self.voices {
                if v.active {
                    let e = &entries[v.entry];
                    let a = &s.bank.assets[e.asset];
                    if v.finished(e.clip, a) {
                        v.active = false;
                    }
                }
            }
            if let Some(region) = region {
                while clock.frame_of(
                    (region.end_tick + self.cycle * (region.end_tick - region.start_tick)) as f64,
                ) <= frame
                {
                    self.cycle += 1;
                    self.next = entries.partition_point(|e| e.clip.start_tick < region.start_tick);
                    self.resume(s, region.start_tick as f64, clock.bpm());
                    started = true;
                }
            }
            loop {
                let hi = region.map_or(entries.len(), |r| {
                    entries.partition_point(|e| e.clip.start_tick < r.end_tick)
                });
                if self.next >= hi {
                    break;
                }
                let shift = region.map_or(0, |r| self.cycle * (r.end_tick - r.start_tick));
                if clock.frame_of((entries[self.next].clip.start_tick + shift) as f64) > frame {
                    break;
                }
                self.start(self.next, 0.0);
                self.next += 1;
                started = true;
            }
            if offset == 0 && !pending.is_empty() {
                // Include onsets at frame zero. A later onset cannot fill the gap before it.
                for v in &self.voices[..self.used] {
                    if !v.active || v.serial < serial {
                        continue;
                    }
                    let e = &entries[v.entry];
                    let source = v.position(e.clip, &s.bank.assets[e.asset]).1;
                    if let Some(tail) = pending
                        .iter_mut()
                        .filter(|t| {
                            #[cfg(test)]
                            {
                                releases.comparisons += 1;
                            }
                            t.len > 0
                                && t.original.is_some_and(|(c, _)| {
                                    c.asset == e.clip.asset && c.reverse == e.clip.reverse
                                })
                                && (t.source - source).abs() <= 1.
                        })
                        .min_by_key(|t| t.original.and_then(|(_, track)| track) != s.route(v.entry))
                    {
                        tail.len = 0;
                    }
                }
                for release in pending.iter() {
                    release.mix(out);
                }
            }
            if started {
                self.voices.sort_unstable_by_key(|v| {
                    (
                        !v.active,
                        if v.active {
                            entries[v.entry].clip.id
                        } else {
                            0
                        },
                        v.serial,
                    )
                });
            }
            // Stable clip-id summation followed by repeated-instance creation order.
            for v in &mut self.voices {
                if !v.active {
                    continue;
                }
                let e = &entries[v.entry];
                let c = e.clip;
                let a = &s.bank.assets[e.asset];
                if let Some([l, r]) = v.frame(c, a, clock.sample_rate()) {
                    out.add(s.route(v.entry), offset, l, r);
                }
            }
        }
        while self.used > 0 && !self.voices[self.used - 1].active {
            self.used -= 1;
        }
    }
    fn resume(&mut self, s: &AudioSchedule, tick: f64, bpm: f32) {
        fn visit(
            runtime: &mut AudioRuntime,
            schedule: &AudioSchedule,
            node: usize,
            range: (usize, usize),
            tick: f64,
            bpm: f32,
        ) {
            let bank = &schedule.bank;
            let (lo, hi) = range;
            if lo >= bank.entries.len()
                || bank.ends[node] <= tick
                || bank.entries[lo].clip.start_tick as f64 >= tick
            {
                return;
            }
            if hi - lo == 1 {
                if let Some(revision) = runtime.edited_since
                    && (lo >= runtime.next
                        || schedule
                            .exchange
                            .as_ref()
                            .is_some_and(|x| x.resume_since[lo] <= revision))
                {
                    return;
                }
                let e = &bank.entries[lo];
                let a = &bank.assets[e.asset];
                let seconds = (tick - e.clip.start_tick as f64) * 60.0 / (f64::from(bpm) * 960.0);
                if seconds
                    < (e.clip.source_end - e.clip.source_start) as f64 / f64::from(a.source_rate)
                {
                    // An extension keeps the existing source clock. A voice carried
                    // from an earlier pass cannot stand in for the current pass.
                    if runtime.edited()
                        && runtime.voices[..runtime.used].iter().any(|v| {
                            #[cfg(test)]
                            {
                                runtime.resume_comparisons += 1;
                            }
                            v.active && v.entry == lo && v.cycle == runtime.cycle
                        })
                    {
                        return;
                    }
                    runtime.start(lo, seconds);
                }
            } else {
                let mid = (lo + hi) / 2;
                visit(runtime, schedule, node * 2, (lo, mid), tick, bpm);
                visit(runtime, schedule, node * 2 + 1, (mid, hi), tick, bpm);
            }
        }
        if !s.is_empty() {
            visit(self, s, 1, (0, s.bank.leaves), tick, bpm);
        }
    }
    fn start(&mut self, entry: usize, seconds: f64) {
        if let Some((i, v)) = self.voices.iter_mut().enumerate().find(|(_, v)| !v.active) {
            self.used = self.used.max(i + 1);
            *v = Voice {
                entry,
                cycle: self.cycle,
                seconds,
                frames: 0,
                rate: 0.0,
                active: true,
                serial: self.serial,
            };
            self.serial = self.serial.wrapping_add(1);
        }
    }
}
/// Where the one ordered voice loop accumulates each voice's frame. Real-time safe.
pub(crate) trait AudioOut {
    fn add(&mut self, track: Option<u64>, offset: usize, l: f32, r: f32);
}

/// The LegacyDirect sum: every voice into one block, in voice order.
pub(crate) struct Direct<'a>(
    pub(crate) &'a mut [f32; crate::BLOCK],
    pub(crate) &'a mut [f32; crate::BLOCK],
);
impl AudioOut for Direct<'_> {
    fn add(&mut self, _: Option<u64>, offset: usize, l: f32, r: f32) {
        self.0[offset] += l;
        self.1[offset] += r;
    }
}

/// Each voice into its clip's playlist-track source, in the same voice order; a clip
/// without a route, or a track the mixer does not name, is not heard.
pub(crate) struct Routed<'a> {
    pub(crate) sources: &'a mut crate::mixer::SourceBuffers,
}
impl AudioOut for Routed<'_> {
    fn add(&mut self, track: Option<u64>, offset: usize, l: f32, r: f32) {
        let Some(track) = track else {
            return;
        };
        let Some(index) = self
            .sources
            .index(crate::mixer::SourceId::AudioTrack(track))
        else {
            return;
        };
        let (bl, br) = self.sources.block_mut(index);
        bl[offset] += l;
        br[offset] += r;
    }
}

fn read(data: &[f32], pos: f64, lo: f64, hi: f64) -> f32 {
    if pos <= -1.0 || pos >= data.len() as f64 {
        return 0.0;
    }
    let i = libm::floor(pos) as i64;
    let sample = |i: i64| {
        if (i as f64) >= lo && (i as f64) < hi {
            usize::try_from(i)
                .ok()
                .and_then(|i| data.get(i))
                .copied()
                .unwrap_or(0.0)
        } else {
            0.0
        }
    };
    let a = sample(i);
    let b = sample(i + 1);
    a + (b - a) * (pos - i as f64) as f32
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::song::{PENDING, RemapBudget};

    fn bank(count: u32) -> AudioSchedule {
        let asset = AudioAsset {
            id: 1,
            source_rate: 48000,
            source_frames: 48000,
            decoded: None,
        };
        let clips = (1..=count)
            .map(|id| AudioClip {
                id,
                asset: 1,
                start_tick: 0,
                source_start: 0,
                source_end: 48000,
                gain: 1.,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
            })
            .collect();
        AudioSchedule::build(vec![asset], clips).unwrap().0
    }

    #[test]
    fn release_matching_budget_is_one_full_scan_per_resumed_voice() {
        let mut old = bank(MAX_AUDIO_VOICES as u32);
        Arc::make_mut(&mut old.bank).assets[0].decoded = Some(Arc::new(SampleBuf {
            rate: 48000.,
            l: vec![0.001; 48000],
            r: vec![0.; 48000],
        }));
        let mut next = old.clone();
        for e in &mut Arc::make_mut(&mut next.bank).entries {
            e.clip.source_start = 2;
        }
        next.prepare_exchange(&old);
        let mut runtime = AudioRuntime::default();
        let mut releases = Releases::new(48000.);
        let mut clock = crate::transport::TransportClock::new(48000., 120.);
        clock.start(0, None);
        let mut left = [0.; BLOCK];
        let mut right = [0.; BLOCK];
        runtime.render(
            &old,
            None,
            &clock,
            0,
            &mut releases,
            &mut Direct(&mut left, &mut right),
        );
        clock.mark_covered(BLOCK as u64);
        runtime.exchange(&old, &next, &mut RemapBudget::default(), &mut releases);
        for block in [1, 2] {
            left.fill(0.);
            runtime.render(
                &next,
                None,
                &clock,
                block * BLOCK as u64,
                &mut releases,
                &mut Direct(&mut left, &mut right),
            );
            clock.mark_covered((block + 1) * BLOCK as u64);
            assert_eq!(runtime.resume_comparisons, 65_536);
            assert_eq!(releases.comparisons, 65_536);
            assert!((left[0] - if block == 1 { 0.512 } else { 0.256 }).abs() < 0.00001);
        }
    }

    #[test]
    fn a_refused_bank_cannot_supply_indices_for_the_running_bank() {
        let running = bank(2);
        let refused = bank(1);
        let mut next = bank(1);
        next.prepare_exchange(&refused);
        let mut runtime = AudioRuntime {
            seek: false,
            ..Default::default()
        };
        runtime.start(1, 0.1);
        let mut budget = RemapBudget::default();
        runtime.exchange(&running, &next, &mut budget, &mut Releases::new(48000.));
        assert!(runtime.seek && !runtime.active());
        assert!(budget.reserve(PENDING));
    }

    #[test]
    fn returning_to_the_same_bank_does_not_validate_a_different_revision() {
        let running = bank(1);
        let mut revisited = running.clone();
        revisited.prepare_exchange(&bank(1));
        let mut next = bank(1);
        next.prepare_exchange(&revisited);
        let mut runtime = AudioRuntime {
            seek: false,
            ..Default::default()
        };
        runtime.start(0, 0.1);
        runtime.exchange(
            &running,
            &next,
            &mut RemapBudget::default(),
            &mut Releases::new(48000.),
        );
        assert!(runtime.seek && !runtime.active());
    }

    #[test]
    fn notes_and_audio_share_one_drain_budget() {
        let mut previous = bank(1);
        let mut budget = RemapBudget::default();
        assert!(budget.reserve(PENDING - 1));
        let mut runtime = AudioRuntime {
            seek: false,
            ..Default::default()
        };
        for last in [false, true] {
            runtime.start(0, 0.1);
            let mut next = bank(1);
            next.prepare_exchange(&previous);
            runtime.exchange(&previous, &next, &mut budget, &mut Releases::new(48000.));
            assert_eq!(runtime.seek, last);
            assert!(!budget.reserve(1));
            previous = next;
        }
    }
}
