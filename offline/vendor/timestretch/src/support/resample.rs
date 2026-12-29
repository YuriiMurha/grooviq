use std::sync::Arc;

use crate::error::StretchError;
/// Half-width of the streaming sinc kernel in zero-crossings at unity step.
///
/// The full kernel spans `2 * STREAM_SINC_HALF_TAPS` input samples when the
/// resampling step is <= 1 (pitch down / unity). 16 zero-crossings keep the
/// transition band narrow enough that pitch-up folding stays confined to the
/// top of the audible band at DJ-typical steps.
pub const STREAM_SINC_HALF_TAPS: usize = 16;

/// Table entries per zero-crossing. Linear interpolation between adjacent
/// entries yields a continuously variable fractional phase, equivalent to a
/// polyphase bank with inter-branch interpolation.
const STREAM_SINC_PHASES: usize = 512;

/// Kaiser window beta for the streaming sinc prototype (~-90 dB stopband).
const STREAM_SINC_KAISER_BETA: f64 = 9.0;

/// Maximum half-width of the dilated kernel when anti-aliasing pitch-up.
pub const STREAM_SINC_MAX_HALF_TAPS: usize = 80;

/// Maximum step for which the kernel cutoff is dilated. Steps beyond this
/// (more than +2 octaves of pitch-up) partially alias.
pub(crate) const STREAM_SINC_MAX_STEP: f64 = 4.0;

/// Extra cutoff scaling applied when downsampling so the filter's *stopband
/// edge* (not its -6 dB point) lands at the fold frequency. Without this,
/// half the transition band folds back with only mild attenuation.
const STREAM_SINC_CUTOFF_SCALE: f64 = 0.85;

/// The cutoff scaling ramps in between step 1.0 and this step, keeping the
/// unity kernel an exact delta (bit-transparent passthrough) while folding at
/// near-unity steps only touches content above ~20 kHz.
const STREAM_SINC_CUTOFF_RAMP_END: f64 = 1.1;

/// History retained across calls: enough for the widest kernel on both sides
/// of the cursor plus slack for cursor drift near block boundaries.
const STREAM_SINC_HISTORY: usize = 192;

/// Tap count of one polyphase row of the unity-cutoff kernel: offsets
/// `1 - STREAM_SINC_HALF_TAPS ..= STREAM_SINC_HALF_TAPS` (the omitted
/// leftmost offset's weight is identically zero for every phase).
pub(crate) const STREAM_SINC_ROW_TAPS: usize = 2 * STREAM_SINC_HALF_TAPS;

/// Immutable Kaiser-windowed sinc prototype shared across channels.
///
/// Stores one side of the symmetric kernel sampled at `STREAM_SINC_PHASES`
/// points per zero-crossing; lookups linearly interpolate between entries.
/// The same samples are additionally laid out as contiguous polyphase rows
/// (one full unity-cutoff kernel per phase), so the common non-dilated case
/// fills its weight row by lerping two contiguous rows instead of gathering
/// per tap.
#[derive(Debug)]
pub struct SincInterpTable {
    taps: Vec<f32>,
    rows: Vec<f32>,
}

impl SincInterpTable {
    /// Builds the default streaming prototype (8 half-taps, Kaiser beta 8).
    pub fn new_stream_default() -> Arc<Self> {
        let entries = STREAM_SINC_HALF_TAPS * STREAM_SINC_PHASES;
        // One guard entry past the end keeps the lerp in `weight` in bounds.
        let mut taps = vec![0.0f32; entries + 2];
        let bessel_beta = bessel_i0(STREAM_SINC_KAISER_BETA);
        for (i, tap) in taps.iter_mut().enumerate().take(entries + 1) {
            let u = i as f64 / STREAM_SINC_PHASES as f64;
            let sinc_val = if u < 1e-12 {
                1.0
            } else {
                let pi_u = std::f64::consts::PI * u;
                libm::sin(pi_u) / pi_u
            };
            let t = u / STREAM_SINC_HALF_TAPS as f64;
            let window = if t <= 1.0 {
                bessel_i0(STREAM_SINC_KAISER_BETA * libm::sqrt((1.0 - t * t).max(0.0)))
                    / bessel_beta
            } else {
                0.0
            };
            *tap = (sinc_val * window) as f32;
        }
        let rows = polyphase_rows(&taps, STREAM_SINC_HALF_TAPS, STREAM_SINC_PHASES);
        Arc::new(Self { taps, rows })
    }

    /// Fills the unity-cutoff kernel row for fractional phase `frac`
    /// (weights for tap offsets `1 - half ..= half`) by lerping the two
    /// bracketing polyphase rows, and returns the weight sum. Only valid
    /// when the kernel is not dilated (`cutoff == 1.0`); the dilated case
    /// samples the prototype per tap via [`Self::weight`].
    #[inline]
    pub(crate) fn fill_row_unity(&self, frac: f64, row: &mut [f32]) -> f64 {
        fill_row_lerp(
            &self.rows,
            STREAM_SINC_ROW_TAPS,
            STREAM_SINC_PHASES,
            frac,
            row,
        )
    }

    /// Kernel weight at absolute offset `u_abs` (in zero-crossings).
    /// Crate-visible so random-access interpolators (the SOLA corrector's
    /// elastic ring reads) can share the prototype.
    #[inline]
    pub(crate) fn weight(&self, u_abs: f64) -> f32 {
        if u_abs >= STREAM_SINC_HALF_TAPS as f64 {
            return 0.0;
        }
        let x = u_abs * STREAM_SINC_PHASES as f64;
        let i = x as usize;
        let frac = (x - i as f64) as f32;
        let a = self.taps[i];
        let b = self.taps[i + 1];
        a + (b - a) * frac
    }
}

/// The engine's multi-channel resampling core: one shared fractional cursor
/// driving N per-channel histories in lockstep. Every channel sees the same
/// step sequence, so each output sample's kernel weight row is computed once
/// and applied to all channels ([`StreamingSincResampler`] is the
/// single-channel public wrapper).
#[derive(Debug, Clone)]
pub(crate) struct MultiSincResampler {
    table: Arc<SincInterpTable>,
    /// One history per channel (lockstep; the cursor is shared).
    histories: Vec<[f32; STREAM_SINC_HISTORY]>,
    /// Whole source position in the local frame (history starts at 0).
    src_pos: f64,
    /// Fractional phase kept separate so rebasing cannot change its precision.
    src_frac: f64,
    /// Step at the end of the previous block; ramp anchor for the next one.
    prev_step: f64,
    /// Total input samples fed per channel since the last reset.
    fed_total: u64,
    has_started: bool,
}

impl MultiSincResampler {
    pub(crate) fn owned_buffer_bytes(&self) -> usize {
        self.histories.capacity() * std::mem::size_of::<[f32; STREAM_SINC_HISTORY]>()
            + (self.table.taps.capacity() + self.table.rows.capacity()) * std::mem::size_of::<f32>()
            + std::mem::size_of::<SincInterpTable>()
            + 2 * std::mem::size_of::<usize>()
    }
    pub(crate) fn lookahead_frames(&self, step: f64) -> usize {
        Self::half_span_for_step(step) + 2
    }

    /// Creates a lockstep resampler bank sharing the given prototype table.
    pub(crate) fn new(table: Arc<SincInterpTable>, channels: usize) -> Self {
        Self {
            table,
            histories: vec![[0.0; STREAM_SINC_HISTORY]; channels],
            src_pos: STREAM_SINC_HISTORY as f64,
            src_frac: 0.0,
            prev_step: 1.0,
            fed_total: 0,
            has_started: false,
        }
    }

    /// Clears all state back to stream start.
    pub(crate) fn reset(&mut self) {
        for history in &mut self.histories {
            history.fill(0.0);
        }
        self.src_pos = STREAM_SINC_HISTORY as f64;
        self.src_frac = 0.0;
        self.prev_step = 1.0;
        self.fed_total = 0;
        self.has_started = false;
    }

    /// Fractional source position (frames since reset) of the next output
    /// frame the bank will emit (see
    /// [`StreamingSincResampler::next_output_source_pos`]).
    pub(crate) fn next_output_source_pos(&self) -> f64 {
        self.fed_total as f64 + self.src_pos - STREAM_SINC_HISTORY as f64 + self.src_frac
    }

    /// Normalized kernel cutoff for a given step (1.0 = input Nyquist).
    ///
    /// For step <= 1 the kernel is a pure interpolator (delta at unity). For
    /// step > 1 the cutoff shrinks to `1/step`, additionally scaled by
    /// `STREAM_SINC_CUTOFF_SCALE` (ramped in over
    /// `1.0..STREAM_SINC_CUTOFF_RAMP_END`) so the stopband edge sits at the
    /// fold frequency.
    #[inline]
    fn cutoff_for_step(step: f64) -> f64 {
        if step <= 1.0 {
            return 1.0;
        }
        let s = step.min(STREAM_SINC_MAX_STEP);
        let t = ((s - 1.0) / (STREAM_SINC_CUTOFF_RAMP_END - 1.0)).min(1.0);
        let g = 1.0 - (1.0 - STREAM_SINC_CUTOFF_SCALE) * t;
        g / s
    }

    /// Half-span of the (possibly dilated) kernel for a given step.
    #[inline]
    pub(crate) fn half_span_for_step(step: f64) -> usize {
        ((STREAM_SINC_HALF_TAPS as f64 / Self::cutoff_for_step(step)).ceil() as usize)
            .min(STREAM_SINC_MAX_HALF_TAPS)
    }

    /// Resamples every channel in lockstep: channel `c`'s input is
    /// `inputs[c * frames..(c + 1) * frames]` (channel-contiguous
    /// deinterleaved layout) and its output is appended to `outputs[c]`.
    /// One kernel weight row is computed per output sample and applied to
    /// all channels. Step ramp, emission cap, and overflow semantics are
    /// those of [`StreamingSincResampler::process_into_capped`].
    pub(crate) fn process_flat_capped(
        &mut self,
        inputs: &[f32],
        frames: usize,
        step: f64,
        outputs: &mut [Vec<f32>],
        max_out: usize,
    ) -> Result<(), StretchError> {
        let channels = self.histories.len();
        debug_assert_eq!(outputs.len(), channels);
        debug_assert_eq!(inputs.len(), channels * frames);
        for out in outputs.iter_mut() {
            out.clear();
        }
        if frames == 0 {
            return Ok(());
        }

        let step_end = step;
        let step_begin = if self.has_started {
            self.prev_step
        } else {
            step_end
        };
        self.has_started = true;

        let h = STREAM_SINC_HISTORY;
        let total = h + frames;
        // Widest kernel needed anywhere in this block gates emission so every
        // output has its full right half-kernel available.
        let half_span_max = Self::half_span_for_step(step_begin.max(step_end));
        let inv_input_len = 1.0 / frames as f64;

        let mut pos = self.src_pos;
        let mut frac = self.src_frac;
        let start_pos = pos;
        let start_frac = frac;
        let last_pos = (total - half_span_max - 1) as f64;
        let mut emitted = 0usize;
        while (pos < last_pos || (pos == last_pos && frac == 0.0)) && emitted < max_out {
            if outputs.iter().any(|out| out.len() == out.capacity()) {
                return Err(StretchError::BufferOverflow {
                    buffer: "stream_pitch_resample_output",
                    requested: emitted.saturating_add(1),
                    available: outputs[0].capacity(),
                });
            }

            let t = ((pos - start_pos + (frac - start_frac)) * inv_input_len).clamp(0.0, 1.0);
            let step_now = step_begin + (step_end - step_begin) * t;
            let cutoff = Self::cutoff_for_step(step_now);

            let center = pos as usize;

            // Weight row for this output sample, shared by every channel.
            // Non-dilated kernels (step <= 1, by far the common case at DJ
            // rates) lerp two contiguous polyphase rows; dilated kernels
            // sample the prototype per tap. The polyphase row omits the
            // leftmost offset whose weight is identically zero, hence the
            // differing `lo`.
            let mut weights = [0.0f32; 2 * STREAM_SINC_MAX_HALF_TAPS + 1];
            let (lo, hi, n_taps, weight_sum) =
                if cutoff == 1.0 && center >= STREAM_SINC_HALF_TAPS - 1 {
                    let lo = center - (STREAM_SINC_HALF_TAPS - 1);
                    let hi = center + STREAM_SINC_HALF_TAPS + 1;
                    let row = &mut weights[..STREAM_SINC_ROW_TAPS];
                    let weight_sum = self.table.fill_row_unity(frac, row);
                    (lo, hi, STREAM_SINC_ROW_TAPS, weight_sum)
                } else {
                    let half_span = Self::half_span_for_step(step_now);
                    let lo = center.saturating_sub(half_span);
                    let hi = (center + half_span + 1).min(total);
                    let n_taps = hi - lo;
                    let mut weight_sum = 0.0f64;
                    for (k, w) in weights[..n_taps].iter_mut().enumerate() {
                        let u = (((lo + k) as f64 - center as f64) - frac) * cutoff;
                        let val = self.table.weight(u.abs());
                        *w = val;
                        weight_sum += val as f64;
                    }
                    (lo, hi, n_taps, weight_sum)
                };
            let weights = &weights[..n_taps];

            for (ch, out) in outputs.iter_mut().enumerate() {
                let history = &self.histories[ch];
                let input = &inputs[ch * frames..(ch + 1) * frames];
                let mut acc = 0.0f64;
                if lo < h {
                    let h_end = hi.min(h);
                    acc += dot_f32_f64(&history[lo..h_end], &weights[..h_end - lo]);
                }
                if hi > h {
                    let in_lo = lo.max(h);
                    acc += dot_f32_f64(&input[in_lo - h..hi - h], &weights[in_lo - lo..]);
                }
                if weight_sum.abs() > 1e-12 {
                    acc /= weight_sum;
                }
                out.push(acc as f32);
            }
            emitted += 1;
            let advanced = frac + step_now;
            let whole = advanced.floor();
            pos += whole;
            frac = advanced - whole;
        }

        // Retain the last `h` samples of (history ++ input) per channel and
        // rebase the cursor into the new local frame.
        for (ch, history) in self.histories.iter_mut().enumerate() {
            let input = &inputs[ch * frames..(ch + 1) * frames];
            if frames >= h {
                history.copy_from_slice(&input[frames - h..]);
            } else {
                history.copy_within(frames.., 0);
                history[h - frames..].copy_from_slice(input);
            }
        }
        self.src_pos = pos - frames as f64;
        self.src_frac = frac;
        self.prev_step = step_end;
        self.fed_total += frames as u64;
        Ok(())
    }
}

/// Lays a one-sided prototype (`taps[i]` = kernel at `i / phases`
/// zero-crossings) out as contiguous polyphase rows: row `p` holds the full
/// kernel for fractional phase `p / phases` at tap offsets
/// `1 - half ..= half`. Rows `0..=phases` exist so a phase lerp can always
/// read row `p + 1`. Entries at or beyond the kernel edge are exactly zero,
/// mirroring the lookup guard.
pub(crate) fn polyphase_rows(taps: &[f32], half: usize, phases: usize) -> Vec<f32> {
    let width = 2 * half;
    let edge = (half * phases) as isize;
    let mut rows = vec![0.0f32; (phases + 2) * width];
    for p in 0..=phases + 1 {
        for k in 0..width {
            let j = k as isize + 1 - half as isize;
            let idx = (j * phases as isize - p as isize).abs();
            rows[p * width + k] = if idx >= edge { 0.0 } else { taps[idx as usize] };
        }
    }
    rows
}

/// Fills `row` with the kernel for fractional phase `frac` by lerping the
/// two bracketing polyphase rows of `rows` (layout per [`polyphase_rows`]);
/// returns the weight sum. Contiguous loads and a constant lerp factor —
/// the whole fill vectorizes.
#[inline]
pub(crate) fn fill_row_lerp(
    rows: &[f32],
    width: usize,
    phases: usize,
    frac: f64,
    row: &mut [f32],
) -> f64 {
    debug_assert_eq!(row.len(), width);
    let x = frac * phases as f64;
    let p = x as usize;
    let r = (x - p as f64) as f32;
    let row_a = &rows[p * width..(p + 1) * width];
    let row_b = &rows[(p + 1) * width..(p + 2) * width];
    let mut wsum = 0.0f64;
    for ((w, &a), &b) in row.iter_mut().zip(row_a).zip(row_b) {
        let val = a + (b - a) * r;
        *w = val;
        wsum += val as f64;
    }
    wsum
}

/// Dot product of equal-length slices, accumulated in f64 across four
/// independent lanes so the compiler can keep it in vector registers.
/// Shared by the streaming resampler and the SOLA corrector's ring reads.
#[inline]
pub(crate) fn dot_f32_f64(samples: &[f32], weights: &[f32]) -> f64 {
    debug_assert_eq!(samples.len(), weights.len());
    let mut acc = [0.0f64; 4];
    let mut s_chunks = samples.chunks_exact(4);
    let mut w_chunks = weights.chunks_exact(4);
    for (s, w) in (&mut s_chunks).zip(&mut w_chunks) {
        acc[0] += s[0] as f64 * w[0] as f64;
        acc[1] += s[1] as f64 * w[1] as f64;
        acc[2] += s[2] as f64 * w[2] as f64;
        acc[3] += s[3] as f64 * w[3] as f64;
    }
    for (s, w) in s_chunks.remainder().iter().zip(w_chunks.remainder()) {
        acc[0] += *s as f64 * *w as f64;
    }
    (acc[0] + acc[1]) + (acc[2] + acc[3])
}

/// Modified Bessel function of the first kind, order zero.
/// Approximated using the power series expansion.
///
/// Shared crate-wide (Kaiser windows in `core::window`, the SOLA read
/// interpolation table, and the resampler kernels all use this one
/// implementation).
pub(crate) fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0f64;
    let mut term = 1.0f64;
    let half_x = x * 0.5;

    for k in 1..=25 {
        term *= (half_x / k as f64) * (half_x / k as f64);
        sum += term;
        if term < sum * 1e-16 {
            break;
        }
    }

    sum
}
