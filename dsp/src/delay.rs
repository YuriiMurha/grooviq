//! Stereo delay with tempo sync, ping-pong and filtered feedback.
//!
//! Time changes never click or pitch-bend: when the target time moves, a second read head is
//! started at the new time and further changes queue behind the 50 ms crossfade.
//! The fade uses constant-sum gains so correlated reads cannot boost feedback.
//! Reads use Hermite interpolation, so synced times land on
//! fractional samples exactly. The feedback path (and the wet output) runs through 12 dB/oct
//! low/high cuts and a soft safety limiter. Ping-pong feeds the mono input into the left line
//! and crosses the feedback, so echoes alternate L, R, L...
//!
//! Scalar meter 3 reports the active wet-path high cut in Hz, including log2 smoothing and the
//! sample-rate cap from [`crate::effective_high_cut`].

use crate::api::{Device, MAX_BLOCK, NoteEvent};
use crate::util::*;

/// `(min, max, default)` per parameter, `SPEC` index order.
pub const SPEC: [(f32, f32, f32); 9] = [
    (0.0, 1.0, 1.0),           // 0 sync
    (0.0, 8.0, 4.0),           // 1 division
    (1.0, 2000.0, 250.0),      // 2 time ms
    (0.0, 0.95, 0.35),         // 3 feedback
    (0.0, 1.0, 1.0),           // 4 ping-pong
    (20.0, 2000.0, 200.0),     // 5 low cut Hz
    (1000.0, 20000.0, 7000.0), // 6 high cut Hz
    (0.0, 1.0, 0.25),          // 7 mix
    (20.0, 400.0, 140.0),      // 8 bpm
];

/// Stable parameter ids in `SPEC` order.
pub const PARAM_IDS: [&str; 9] = [
    "sync",
    "division",
    "time_ms",
    "feedback",
    "ping_pong",
    "low_cut",
    "high_cut",
    "mix",
    "bpm",
];

/// Division lengths in quarter-note beats, `SPEC` index order.
pub const DIVISION_BEATS: [f32; 9] = [
    0.125,
    0.25,
    0.375,
    1.0 / 3.0,
    0.5,
    0.75,
    2.0 / 3.0,
    1.0,
    2.0,
];
const CTRL: u32 = 16;
const XFADE_MS: f32 = 50.0;
/// Longest delay: a half note at 20 BPM. The constructor adds the interpolation margin.
const MAX_MS: f32 = 6000.0;
const MAX_GAP_ADVANCE: u64 = 512;

#[derive(Clone, Copy)]
enum WetRecovery {
    Steady,
    FadeOut { from: f32, remaining: u32 },
    Filling,
    FadeIn { remaining: u32 },
}

pub struct Delay {
    sr: f32,
    buf: [DelayLine; 2],
    sync: bool,
    div: usize,
    time_ms: f32,
    bpm: f32,
    target: f32,
    ta: f32,
    tb: f32,
    x: f32,
    xfading: bool,
    xf_step: f32,
    fb: Smooth,
    pingpong: bool,
    lo: Smooth, // log2 Hz
    hi: Smooth,
    c_lo: Coefs,
    c_hi: Coefs,
    high_cut_hz: f32,
    st_lo: [Biquad; 2],
    st_hi: [Biquad; 2],
    dry_g: Smooth,
    wet_g: Smooth,
    ctr: u32,
    fresh: bool,
    gap_fade_frames: u32,
    gap_fade_remaining: u32,
    gap_feedback_remaining: u32,
    valid_history: usize,
    wet_recovery: WetRecovery,
    in_m: PeakMeter,
    out_m: PeakMeter,
}

/// Ring length at the (clamped) rate `sr`: the longest delay plus the read margin.
fn buffer_delay(sr: f32) -> usize {
    (MAX_MS * 0.001 * sr) as usize + 8
}

pub(crate) fn memory_payload(sr: f32) -> crate::insert_memory::Payload {
    let mut payload = crate::insert_memory::Payload::boxed::<Delay>();
    payload.delay_lines(buffer_delay(sr.clamp(8000.0, 384_000.0)), 2);
    payload
}

impl Delay {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.clamp(8000.0, 384_000.0);
        let max = buffer_delay(sr);
        let ctrl_rate = sr / CTRL as f32;
        let buf = [DelayLine::new(max), DelayLine::new(max)];
        let mut d = Self {
            sr,
            valid_history: buf[0].retained_frames(),
            buf,
            sync: true,
            div: 4,
            time_ms: 250.0,
            bpm: 140.0,
            target: 1.0,
            ta: 1.0,
            tb: 1.0,
            x: 0.0,
            xfading: false,
            xf_step: 1.0 / (XFADE_MS * 0.001 * sr),
            fb: Smooth::new(0.0, 15.0, sr),
            pingpong: true,
            lo: Smooth::new(7.6, 15.0, ctrl_rate),
            hi: Smooth::new(12.8, 15.0, ctrl_rate),
            c_lo: Coefs::IDENTITY,
            c_hi: Coefs::IDENTITY,
            high_cut_hz: 0.0,
            st_lo: [Biquad::default(); 2],
            st_hi: [Biquad::default(); 2],
            dry_g: Smooth::new(1.0, 15.0, sr),
            wet_g: Smooth::new(0.0, 15.0, sr),
            ctr: 0,
            fresh: true,
            gap_fade_frames: (sr * 0.005).round() as u32,
            gap_fade_remaining: 0,
            gap_feedback_remaining: 0,
            wet_recovery: WetRecovery::Steady,
            in_m: PeakMeter::default(),
            out_m: PeakMeter::default(),
        };
        for (i, s) in SPEC.iter().enumerate() {
            d.set_param(i as u32, s.2);
        }
        d
    }

    /// Effective delay time in ms.
    pub fn effective_ms(&self) -> f32 {
        if self.sync {
            DIVISION_BEATS[self.div] * 60_000.0 / self.bpm
        } else {
            self.time_ms
        }
    }

    fn update_target(&mut self) {
        let max = self.buf[0].max_delay() as f32 - 4.0;
        self.target = (self.effective_ms() * 0.001 * self.sr).clamp(1.0, max);
        if self.fresh {
            self.ta = self.target;
            self.tb = self.target;
            self.xfading = false;
        }
    }

    fn update_filters(&mut self) {
        let sr = self.sr as f64;
        let q = std::f64::consts::FRAC_1_SQRT_2;
        self.c_lo = Coefs::highpass(libm::exp2f(self.lo.next()) as f64, q, sr);
        let high_cut_hz = effective_high_cut(libm::exp2f(self.hi.next()) as f64, sr);
        self.c_hi = Coefs::lowpass(high_cut_hz, q, sr);
        self.high_cut_hz = high_cut_hz as f32;
    }

    fn snap_all(&mut self) {
        self.fb.snap();
        self.lo.snap();
        self.hi.snap();
        self.dry_g.snap();
        self.wet_g.snap();
        self.update_filters();
    }
}

impl Device for Delay {
    fn set_param(&mut self, index: u32, value: f32) {
        let Some(v) = clamp_param(&SPEC, index, value) else {
            return;
        };
        match index {
            0 => self.sync = v >= 0.5,
            1 => self.div = (v.round() as usize).min(DIVISION_BEATS.len() - 1),
            2 => self.time_ms = v,
            3 => self.fb.set(v),
            4 => self.pingpong = v >= 0.5,
            5 => self.lo.set(libm::log2f(v)),
            6 => self.hi.set(libm::log2f(v)),
            7 => {
                let a = v * std::f32::consts::FRAC_PI_2;
                self.dry_g.set(libm::cosf(a));
                self.wet_g.set(libm::sinf(a));
            }
            _ => self.bpm = v,
        }
        if matches!(index, 0 | 1 | 2 | 8) {
            self.update_target();
        }
        if self.fresh {
            self.snap_all();
        }
    }

    fn set_tempo(&mut self, bpm: f32) {
        self.set_param(8, bpm);
    }

    fn advance_input_gap(&mut self, frames: u64) {
        if frames == 0 {
            return;
        }
        if frames > MAX_GAP_ADVANCE {
            self.begin_wet_recovery();
            return;
        }
        for line in &mut self.buf {
            line.taper_recent_to_zero(self.gap_fade_frames as usize, self.valid_history);
        }
        // The first feedback write meets the tapered end of the old history.
        self.gap_feedback_remaining = self.gap_fade_frames;
        self.gap_fade_remaining = 0;
        // Advance the read heads, filters and feedback with zero external input.
        // The missed interval's output has already been replaced by mixer recovery.
        let mut left = [0.0; MAX_BLOCK];
        let mut right = [0.0; MAX_BLOCK];
        let mut remaining = frames as usize;
        self.fresh = false;
        while remaining != 0 {
            let count = remaining.min(MAX_BLOCK);
            left[..count].fill(0.0);
            right[..count].fill(0.0);
            self.process_gap_span(&mut left[..count], &mut right[..count]);
            remaining -= count;
        }
        self.gap_fade_remaining = self.gap_fade_frames;
    }

    fn process(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
        _sc: Option<(&[f32], &[f32])>,
        _ev: &[NoteEvent],
    ) {
        let n = l.len().min(r.len());
        self.fresh = false;
        let pin = self.process_gap_span(&mut l[..n], &mut r[..n]);
        self.in_m.update(pin, n, self.sr);
        self.out_m
            .update(peak_of(&l[..n]).max(peak_of(&r[..n])), n, self.sr);
    }

    fn reset(&mut self) {
        self.invalidate_history();
        self.wet_recovery = WetRecovery::Steady;
        self.ta = self.target;
        self.tb = self.target;
        self.xfading = false;
        self.ctr = 0;
        self.gap_fade_remaining = 0;
        self.gap_feedback_remaining = 0;
        self.snap_all();
        self.in_m = PeakMeter::default();
        self.out_m = PeakMeter::default();
        self.fresh = true;
    }

    /// 0–1: input/output peaks in dB. 2: effective delay time in ms.
    /// 3: active wet-path high cut in Hz.
    fn meter(&self, index: u32) -> f32 {
        match index {
            0 => self.in_m.db(),
            1 => self.out_m.db(),
            2 => self.effective_ms(),
            3 => self.high_cut_hz,
            _ => 0.0,
        }
    }
}

impl Delay {
    fn invalidate_history(&mut self) {
        self.valid_history = 0;
        self.st_lo = [Biquad::default(); 2];
        self.st_hi = [Biquad::default(); 2];
    }

    fn invalidate_for_wet_refill(&mut self) {
        self.invalidate_history();
        // Feedback and later tap changes can read this edge after the wet fade-in.
        self.gap_fade_remaining = self.gap_fade_frames;
    }

    fn begin_wet_recovery(&mut self) {
        self.gap_fade_remaining = 0;
        self.gap_feedback_remaining = 0;
        let from = match self.wet_recovery {
            WetRecovery::Steady => 1.0,
            WetRecovery::FadeIn { remaining } => {
                (self.gap_fade_frames - remaining) as f32 / (self.gap_fade_frames - 1) as f32
            }
            WetRecovery::FadeOut { .. } => return,
            WetRecovery::Filling => {
                self.invalidate_for_wet_refill();
                return;
            }
        };
        self.wet_recovery = WetRecovery::FadeOut {
            from,
            remaining: self.gap_fade_frames,
        };
    }

    fn next_wet_gain(&mut self) -> (f32, bool) {
        if matches!(self.wet_recovery, WetRecovery::Filling) {
            let oldest = DelayLine::oldest_frac_offset(self.ta - 1.0);
            let oldest = if self.xfading {
                oldest.max(DelayLine::oldest_frac_offset(self.tb - 1.0))
            } else {
                oldest
            };
            if self.valid_history > oldest {
                self.wet_recovery = WetRecovery::FadeIn {
                    remaining: self.gap_fade_frames,
                };
            }
        }
        match &mut self.wet_recovery {
            WetRecovery::Steady => (1.0, false),
            WetRecovery::Filling => (0.0, false),
            WetRecovery::FadeOut { from, remaining } => {
                *remaining -= 1;
                let gain = *from * (*remaining as f32 / (self.gap_fade_frames - 1) as f32);
                let clear = *remaining == 0;
                if clear {
                    self.wet_recovery = WetRecovery::Filling;
                }
                (gain, clear)
            }
            WetRecovery::FadeIn { remaining } => {
                let gain = gap_gain(self.gap_fade_frames, remaining);
                if *remaining == 0 {
                    self.wet_recovery = WetRecovery::Steady;
                }
                (gain, false)
            }
        }
    }

    fn process_gap_span(&mut self, l: &mut [f32], r: &mut [f32]) -> f32 {
        if matches!(self.wet_recovery, WetRecovery::Steady)
            && self.valid_history == self.buf[0].retained_frames()
        {
            self.process_taper_span::<false>(l, r)
        } else {
            self.process_taper_span::<true>(l, r)
        }
    }

    fn process_taper_span<const RECOVER: bool>(&mut self, l: &mut [f32], r: &mut [f32]) -> f32 {
        let taper = l
            .len()
            .min(self.gap_fade_remaining.max(self.gap_feedback_remaining) as usize);
        if taper == 0 {
            return self.process_samples::<false, RECOVER>(l, r);
        }
        let fading_peak = self.process_samples::<true, RECOVER>(&mut l[..taper], &mut r[..taper]);
        fading_peak.max(self.process_samples::<false, RECOVER>(&mut l[taper..], &mut r[taper..]))
    }

    fn process_samples<const TAPER: bool, const RECOVER: bool>(
        &mut self,
        l: &mut [f32],
        r: &mut [f32],
    ) -> f32 {
        let mut pin = 0.0f32;
        for i in 0..l.len() {
            if self.ctr == 0 && (!self.lo.settled() || !self.hi.settled()) {
                self.update_filters();
            }
            self.ctr = (self.ctr + 1) % CTRL;

            let xl = sane(l[i]);
            let xr = sane(r[i]);
            pin = pin.max(xl.abs()).max(xr.abs());

            if !self.xfading && self.target != self.ta {
                self.tb = self.target;
                self.x = 0.0;
                self.xfading = true;
            }
            let (wet_level, invalidate) = if RECOVER {
                self.next_wet_gain()
            } else {
                (1.0, false)
            };
            let read = |line: &DelayLine, d| {
                if RECOVER {
                    line.read_frac_valid(d, self.valid_history)
                } else {
                    line.read_frac(d)
                }
            };
            // the line is read before this sample is pushed, so "d - 1" gives a delay of d
            let (mut dl, mut dr) = (
                read(&self.buf[0], self.ta - 1.0),
                read(&self.buf[1], self.ta - 1.0),
            );
            if self.xfading {
                self.x = (self.x + self.xf_step).min(1.0);
                let (ga, gb) = (1.0 - self.x, self.x);
                let bl = read(&self.buf[0], self.tb - 1.0);
                let br = read(&self.buf[1], self.tb - 1.0);
                dl = dl * ga + bl * gb;
                dr = dr * ga + br * gb;
                if self.x >= 1.0 {
                    self.ta = self.tb;
                    self.xfading = false;
                }
            }
            let fl = self.st_hi[0].run(&self.c_hi, self.st_lo[0].run(&self.c_lo, dl as f64)) as f32;
            let fr = self.st_hi[1].run(&self.c_hi, self.st_lo[1].run(&self.c_lo, dr as f64)) as f32;
            let mut fb = self.fb.next();
            // A refill can start inside a span that entered with no taper.
            let (input_l, input_r) = if TAPER || (RECOVER && self.gap_fade_remaining != 0) {
                let gain = gap_gain(self.gap_fade_frames, &mut self.gap_fade_remaining);
                fb *= gap_gain(self.gap_fade_frames, &mut self.gap_feedback_remaining);
                (xl * gain, xr * gain)
            } else {
                (xl, xr)
            };
            let (wl, wr) = if self.pingpong {
                (mid(input_l, input_r) + fb * fr, fb * fl)
            } else {
                (input_l + fb * fl, input_r + fb * fr)
            };
            self.buf[0].push(flush(soft_limit(wl)));
            self.buf[1].push(flush(soft_limit(wr)));
            if RECOVER {
                if invalidate {
                    self.invalidate_for_wet_refill();
                } else {
                    self.valid_history =
                        (self.valid_history + 1).min(self.buf[0].retained_frames());
                }
            }
            let dg = self.dry_g.next();
            let mut wg = self.wet_g.next();
            if RECOVER {
                wg *= wet_level;
            }
            // The f64 filter tail can narrow to subnormal f32, and the mix can create more.
            l[i] = flush_output_subnormal(xl * dg + fl * wg);
            r[i] = flush_output_subnormal(xr * dg + fr * wg);
        }
        pin
    }
}

fn gap_gain(total: u32, remaining: &mut u32) -> f32 {
    if *remaining == 0 {
        return 1.0;
    }
    let gain = (total - *remaining) as f32 / (total - 1) as f32;
    *remaining -= 1;
    gain
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_gap_tapers_both_history_edges_across_wrap_without_changing_dry_pcm() {
        let mut delay = Delay::new(8_000.0);
        delay.set_param(3, 0.0);
        delay.set_param(4, 0.0);
        delay.set_param(7, 0.0);
        let capacity = delay.buf[0].retained_frames();
        let gap = 4;
        let fade = 40;
        let samples = [0.25, -0.5];
        for (line, sample) in delay.buf.iter_mut().zip(samples) {
            for _ in 0..capacity - 2 {
                line.push(sample);
            }
        }
        delay.advance_input_gap(0);
        assert_eq!(delay.gap_fade_remaining, 0);
        delay.advance_input_gap(gap as u64);
        for (line, sample) in delay.buf.iter().zip(samples) {
            assert!((0..gap).all(|offset| line.read_int(offset) == 0.0));
            for i in 0..=fade {
                let gain = i.min(fade - 1) as f32 / (fade - 1) as f32;
                assert_eq!(line.read_int(gap + i), sample * gain);
            }
        }

        let [mut left, mut right] = samples.map(|sample| [sample; 41]);
        delay.process(&mut left[..13], &mut right[..13], None, &[]);
        delay.process(&mut left[13..], &mut right[13..], None, &[]);
        assert_eq!([left, right], samples.map(|sample| [sample; 41]));
        for (line, sample) in delay.buf.iter().zip(samples) {
            for written in 0..=fade {
                let gain = written.min(fade - 1) as f32 / (fade - 1) as f32;
                assert_eq!(line.read_int(fade - written), sample * gain);
            }
        }
    }

    #[test]
    fn a_long_gap_fades_wet_out_refills_fresh_history_and_keeps_dry_pcm() {
        let create = || {
            let mut delay = Delay::new(8_000.0);
            delay.set_param(0, 0.0);
            delay.set_param(2, 8.0);
            delay.set_param(3, 0.0);
            delay.set_param(4, 0.0);
            delay.set_param(7, 0.5);
            delay
        };
        let input = [-0.125, 0.25];
        let dry = input.map(|sample| sample * libm::cosf(std::f32::consts::FRAC_PI_4));
        let render = |delay: &mut Delay, values: StereoInput| {
            let [mut left, mut right] = values;
            delay.process(&mut left, &mut right, None, &[]);
            std::array::from_fn::<_, 128, _>(|i| [left[i], right[i]])
        };
        type StereoInput = [[f32; 128]; 2];
        let mut recovered = create();
        let mut normal = create();
        let mut fresh = create();
        fresh.set_param(7, 1.0);
        let old = [[0.35; 128], [-0.25; 128]];
        render(&mut normal, old);
        render(&mut recovered, old);
        recovered.advance_input_gap(u64::MAX);
        let clean = render(&mut normal, input.map(|sample| [sample; 128]));
        let [mut left, mut right] = input.map(|sample| [sample; 40]);
        recovered.process(&mut left, &mut right, None, &[]);
        for (i, (l, r)) in left.into_iter().zip(right).enumerate() {
            let gain = (39 - i) as f32 / 39.0;
            for (channel, sample) in [l, r].into_iter().enumerate() {
                let expected = dry[channel] + (clean[i][channel] - dry[channel]) * gain;
                assert!(
                    (sample - expected).abs() < 1e-6,
                    "fade-out frame {i}, channel {channel}"
                );
            }
        }
        // A logical clear leaves the old bytes in the circular allocation.
        assert_eq!(recovered.buf[0].read_int(80), 0.35);
        assert_eq!(recovered.buf[1].read_int(80), -0.25);
        let after = render(&mut recovered, input.map(|sample| [sample; 128]));
        let fresh = render(
            &mut fresh,
            input.map(|sample| std::array::from_fn(|i| sample * (i.min(39) as f32 / 39.0))),
        );
        let wet_mix = libm::sinf(std::f32::consts::FRAC_PI_4);
        let ready = 66; // 64 delayed frames and two older interpolation neighbors.
        for (i, output) in after.into_iter().enumerate() {
            let gain = i.saturating_sub(ready).min(39) as f32 / 39.0;
            for (ch, sample) in output.into_iter().enumerate() {
                let expected = dry[ch] + fresh[i][ch] * (wet_mix * gain);
                assert!(
                    (sample - expected).abs() < 1e-6,
                    "refill/fade-in frame {i}, channel {ch}"
                );
            }
        }
    }

    #[test]
    fn a_longer_tap_reads_the_tapered_start_of_refilled_history() {
        let mut delay = Delay::new(8_000.0);
        for (index, value) in [(0, 0.0), (2, 8.0), (3, 0.0), (4, 0.0), (5, 20.0), (7, 1.0)] {
            delay.set_param(index, value);
        }
        delay.process(&mut [0.25; 128], &mut [-0.125; 128], None, &[]);
        delay.advance_input_gap(MAX_GAP_ADVANCE + 1);
        // The 40-frame fade ends inside this span. The next 160 frames refill the short tap.
        delay.process(&mut [0.25; 200], &mut [-0.125; 200], None, &[]);
        delay.set_param(2, 100.0);
        let (mut left, mut right) = ([0.25; 704], [-0.125; 704]);
        delay.process(&mut left, &mut right, None, &[]);

        // The crossfade has finished before the 800-frame tap reaches the new history.
        let onset = 800 - 160;
        for pcm in [&left, &right] {
            assert!(
                pcm[onset + 40].abs() > 0.05,
                "refilled history must be audible"
            );
            let step = pcm[onset - 4..onset + 40]
                .windows(2)
                .map(|pair| (pair[1] - pair[0]).abs())
                .fold(0.0, f32::max);
            assert!(step < 0.01, "refill onset step: {step} FS");
        }
    }

    #[test]
    fn a_second_long_gap_restarts_the_taper_and_discards_the_partial_refill() {
        let create = || {
            let mut delay = Delay::new(8_000.0);
            for (index, value) in [
                (0, 0.0),
                (2, 20.0),
                (3, 0.35),
                (4, 0.0),
                (5, 200.0),
                (6, 7000.0),
                (7, 0.5),
            ] {
                delay.set_param(index, value);
            }
            delay
        };
        let old = [0.35, -0.25];
        let input = [-0.125, 0.25];
        let dry_gain = libm::cosf(std::f32::consts::FRAC_PI_4);
        let wet_gain = libm::sinf(std::f32::consts::FRAC_PI_4);
        let dry = input.map(|sample| sample * dry_gain);
        let mut delay = create();

        delay.process(&mut [old[0]; 128], &mut [old[1]; 128], None, &[]);
        delay.advance_input_gap(MAX_GAP_ADVANCE + 1);
        delay.process(&mut [old[0]; 104], &mut [old[1]; 104], None, &[]);
        assert!(matches!(delay.wet_recovery, WetRecovery::Filling));
        assert_eq!(delay.valid_history, 64);
        assert_eq!(delay.gap_fade_remaining, 0);
        assert_eq!(delay.buf[0].read_int(0), old[0]);

        // A second discontinuity arrives before the 160-frame tap is ready.
        delay.advance_input_gap(MAX_GAP_ADVANCE + 1);
        assert!(matches!(delay.wet_recovery, WetRecovery::Filling));
        assert_eq!(delay.valid_history, 0);
        let mut fresh = create();
        fresh.set_param(7, 1.0);
        let fade = 40;
        let ready = 162;
        let mut previous = dry;
        let mut audible = false;
        for start in (0..512).step_by(MAX_BLOCK) {
            let [mut l, mut r] = input.map(|value| [value; MAX_BLOCK]);
            let [mut expected_l, mut expected_r] = input.map(|value| {
                std::array::from_fn::<_, MAX_BLOCK, _>(|i| {
                    value * ((start + i).min(fade - 1) as f32 / (fade - 1) as f32)
                })
            });
            delay.process(&mut l, &mut r, None, &[]);
            fresh.process(&mut expected_l, &mut expected_r, None, &[]);
            for (i, actual) in l.into_iter().zip(r).enumerate() {
                let frame = start + i;
                let actual = [actual.0, actual.1];
                let gain = frame.saturating_sub(ready).min(fade - 1) as f32 / (fade - 1) as f32;
                let expected = [expected_l[i], expected_r[i]];
                for channel in 0..2 {
                    let expected = dry[channel] + expected[channel] * (wet_gain * gain);
                    assert!(
                        (actual[channel] - expected).abs() < 1e-6,
                        "frame {frame}, channel {channel}"
                    );
                    assert!(
                        (actual[channel] - previous[channel]).abs() < 0.02,
                        "refill seam at {frame}"
                    );
                    audible |= (actual[channel] - dry[channel]).abs() > 0.01;
                }
                previous = actual;
            }
            if start == 0 {
                // Both old partial-fill data and the pre-gap input are still in
                // the allocation, but the active history starts at a zero write.
                assert_eq!(delay.valid_history, MAX_BLOCK);
                for (line, value) in delay.buf.iter().zip(input) {
                    assert_eq!(line.read_int(MAX_BLOCK - 1), 0.0);
                    assert_eq!(line.read_int(MAX_BLOCK - fade), value);
                }
            }
        }
        assert!(audible, "fresh wet history must return");
    }

    #[test]
    fn longest_synced_delay_fits_at_native_rate_limits() {
        for sr in [8_000.0, 384_000.0] {
            let mut delay = Delay::new(sr);
            delay.set_param(0, SPEC[0].0);
            delay.set_param(2, SPEC[2].1);
            delay.process(&mut [0.25], &mut [-0.25], None, &[]);

            // Switching to sync exercises the longer tap on the crossfade's second head.
            delay.set_param(0, SPEC[0].1);
            delay.set_param(1, SPEC[1].1);
            delay.set_tempo(SPEC[8].0);
            // The ring must hold the whole target: any clamp, even a sub-frame one, changes
            // the sound, so the target must equal the unclamped synced delay exactly.
            let unclamped = delay.effective_ms() * 0.001 * delay.sr;
            assert_eq!(delay.target, unclamped, "synced target clamped at {sr} Hz");
            delay.process(&mut [0.25], &mut [-0.25], None, &[]);
        }
    }

    // The pre-flush static sample path. Fixed parameters remove smoothing and crossfades.
    fn static_reference(delay: &mut Delay, xl: f32, xr: f32) -> (f32, f32) {
        let dl = delay.buf[0].read_frac(delay.ta - 1.0);
        let dr = delay.buf[1].read_frac(delay.ta - 1.0);
        let fl = delay.st_hi[0].run(&delay.c_hi, delay.st_lo[0].run(&delay.c_lo, dl as f64)) as f32;
        let fr = delay.st_hi[1].run(&delay.c_hi, delay.st_lo[1].run(&delay.c_lo, dr as f64)) as f32;
        let fb = delay.fb.cur;
        let (wl, wr) = if delay.pingpong {
            (mid(xl, xr) + fb * fr, fb * fl)
        } else {
            (xl + fb * fl, xr + fb * fr)
        };
        delay.buf[0].push(flush(soft_limit(wl)));
        delay.buf[1].push(flush(soft_limit(wr)));
        (
            xl * delay.dry_g.cur + fl * delay.wet_g.cur,
            xr * delay.dry_g.cur + fr * delay.wet_g.cur,
        )
    }

    #[test]
    fn static_output_preserves_every_non_subnormal_bit() {
        for (low_cut, high_cut, mix) in [(20.0, 20_000.0, 0.25), (2000.0, 1000.0, 1.0)] {
            for pingpong in [false, true] {
                let configured = || {
                    let mut delay = Delay::new(48_000.0);
                    for (param, value) in [
                        (0, 0.0),
                        (2, 20.05),
                        (3, 0.95),
                        (4, f32::from(pingpong)),
                        (5, low_cut),
                        (6, high_cut),
                        (7, mix),
                    ] {
                        delay.set_param(param, value);
                    }
                    delay
                };
                let mut reference = configured();
                let mut delay = configured();

                for start in (0..8192).step_by(128) {
                    let mut left = [0.0; 128];
                    let mut right = [0.0; 128];
                    if start == 0 {
                        left[0] = 0.8;
                        // At full wet, the tiny dry gain can create a subnormal before any echo.
                        left[1] = 2.0 * f32::MIN_POSITIVE;
                        right[3] = -0.3;
                    }
                    let expected: [(f32, f32); 128] = std::array::from_fn(|i| {
                        static_reference(&mut reference, left[i], right[i])
                    });
                    delay.process(&mut left, &mut right, None, &[]);
                    for (i, ((l, r), (old_l, old_r))) in
                        left.into_iter().zip(right).zip(expected).enumerate()
                    {
                        for (channel, (actual, prior)) in
                            [(l, old_l), (r, old_r)].into_iter().enumerate()
                        {
                            let matches = if prior.is_subnormal() {
                                actual == 0.0
                            } else {
                                actual.to_bits() == prior.to_bits()
                            };
                            assert!(
                                matches,
                                "cuts={low_cut}/{high_cut}, mix={mix}, ping-pong={pingpong}, frame={}, channel={channel}, actual={:#010x}, reference={:#010x}",
                                start + i,
                                actual.to_bits(),
                                prior.to_bits()
                            );
                        }
                    }
                }
            }
        }
    }
}
