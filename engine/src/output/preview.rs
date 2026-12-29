//! One live voice. The project processor never sees the preview or its controls.
use super::lock;
use crate::SampleBuf;
use rtrb::{Consumer, Producer, PushError, RingBuffer};
use std::sync::atomic::Ordering::{AcqRel, Acquire, Release};
use std::sync::{Arc, Mutex};

#[cfg(all(test, loom))]
use ::loom::sync::atomic::{AtomicBool, AtomicU64};
#[cfg(not(all(test, loom)))]
use std::sync::atomic::{AtomicBool, AtomicU64};

// rtrb uses ordinary atomics. Make each queue boundary a scheduling
// point for the model without adding work to the real callback.
#[inline]
fn queue_boundary() {
    #[cfg(all(test, loom))]
    ::loom::thread::yield_now();
}

// Enough for the playing voice and a burst of replacements. Bound both
// retained media and the work per callback independently of request rate.
const CAPACITY: usize = 2;

pub(super) struct Preview {
    epoch: AtomicU64,
    work: AtomicBool,
    control: Mutex<Control>,
}

struct Control {
    rate: u32,
    loading: Option<u64>,
    send: Producer<Voice>,
    returned: Consumer<Voice>,
    #[cfg(all(test, loom))]
    before_push: Option<Box<dyn FnOnce() + Send>>,
}

pub(super) struct Render {
    incoming: Consumer<Voice>,
    retire: Producer<Voice>,
    active: Option<Voice>,
}

struct Voice {
    id: u64,
    sample: Arc<SampleBuf>,
    position: f64,
    step: f64,
    ramp: f64,
    level: f64,
}

pub(super) fn channel() -> (Preview, Render) {
    let (send, incoming) = RingBuffer::new(CAPACITY);
    let (retire, returned) = RingBuffer::new(CAPACITY + 1);
    (
        Preview {
            epoch: AtomicU64::new(0),
            work: AtomicBool::new(false),
            control: Mutex::new(Control {
                rate: 0,
                loading: None,
                send,
                returned,
                #[cfg(all(test, loom))]
                before_push: None,
            }),
        },
        Render {
            incoming,
            retire,
            active: None,
        },
    )
}

impl Preview {
    // The device is disconnected before a handoff. No new request can
    // target the new device until its actual rate and processor are installed.
    pub(super) fn set_rate(&self, rate: u32) {
        let mut control = lock(&self.control);
        self.stop();
        control.rate = rate;
        control.loading = None;
        control.collect();
    }

    pub(super) fn begin(&self) -> Option<u64> {
        let mut control = lock(&self.control);
        control.collect();
        if control.rate == 0 {
            return None;
        }
        let id = self.epoch.fetch_add(1, AcqRel).wrapping_add(1);
        control.loading = Some(id);
        Some(id)
    }

    pub(super) fn play(&self, id: u64, sample: &Arc<SampleBuf>) -> Result<bool, &'static str> {
        let mut control = lock(&self.control);
        control.collect();
        if control.loading != Some(id) || !self.current(id) {
            return Err("The preview was superseded.");
        }
        if sample.is_empty()
            || sample.l.len() != sample.r.len()
            || !(crate::RATE_RANGE.0..=crate::RATE_RANGE.1).contains(&sample.rate)
        {
            self.finish(id);
            return Err("The preview has invalid audio.");
        }
        let voice = Voice {
            id,
            sample: Arc::clone(sample),
            position: 0.0,
            step: f64::from(sample.rate) / f64::from(control.rate),
            ramp: f64::from(sample.rate) * 0.001,
            level: 0.0,
        };
        if !control.offer(voice) {
            return Ok(false);
        }
        control.loading = None;
        self.work.store(true, Release);
        Ok(true)
    }

    #[cfg(all(test, loom))]
    pub(super) fn pause_before_push(&self, hook: impl FnOnce() + Send + 'static) {
        lock(&self.control).before_push = Some(Box::new(hook));
    }

    fn finish(&self, id: u64) {
        // A completion must never cancel a newer decode or Stop.
        let _ = self
            .epoch
            .compare_exchange(id, id.wrapping_add(1), AcqRel, Acquire);
    }

    pub(super) fn current(&self, id: u64) -> bool {
        self.epoch.load(Acquire) == id
    }

    pub(super) fn stop(&self) {
        self.epoch.fetch_add(1, AcqRel);
    }

    pub(super) fn collect(&self) {
        lock(&self.control).collect();
    }

    #[inline]
    pub(super) fn has_work(&self) -> bool {
        self.work.load(Acquire)
    }
}

impl Control {
    fn offer(&mut self, voice: Voice) -> bool {
        #[cfg(all(test, loom))]
        if let Some(pause) = self.before_push.take() {
            pause();
        }
        queue_boundary();
        self.send.push(voice).is_ok()
    }

    fn collect(&mut self) {
        loop {
            queue_boundary();
            if self.returned.pop().is_err() {
                break;
            }
        }
    }
}

impl Render {
    // Only on a control thread with the slot claimed and the producer disabled.
    pub(super) fn clear(&mut self, preview: &Preview) {
        self.active = None;
        loop {
            queue_boundary();
            if self.incoming.pop().is_err() {
                break;
            }
        }
        preview.work.store(false, Release);
    }

    // Never drop a voice on the callback. A full return queue leaves a
    // silent owner here until control makes room, even on a stop or fault.
    fn release(&mut self) -> bool {
        queue_boundary();
        if let Some(old) = self.active.take()
            && let Err(PushError::Full(old)) = self.retire.push(old)
        {
            self.active = Some(old);
            return false;
        }
        true
    }

    pub(super) fn mix(
        &mut self,
        preview: &Preview,
        out: &mut [f32],
        channels: usize,
        faulted: bool,
    ) {
        // Acquire every publication before this exchange. A later one leaves
        // work set for the next callback, even when this one finishes a voice.
        preview.work.swap(false, AcqRel);
        let mut tail = out;
        // At most the active voice and CAPACITY offers. A stale voice that
        // has already sounded owns the next frames until it fades to zero.
        for _ in 0..=CAPACITY {
            if self.active.is_none() {
                queue_boundary();
                self.active = self.incoming.pop().ok();
            }
            let Some(voice) = &mut self.active else { break };
            let stale = !preview.current(voice.id);
            if !faulted && (!stale || voice.level > 0.0) {
                if channels == 0 {
                    break;
                }
                let used = voice.render(tail, channels, stale);
                tail = &mut tail[used..];
                if voice.position < voice.sample.len() as f64 && (!stale || voice.level > 0.0) {
                    break;
                }
            }
            preview.finish(voice.id);
            // A parked return must stay silent even after a fault clears.
            voice.level = 0.0;
            if !self.release() {
                break;
            }
        }
        queue_boundary();
        if self.active.is_some() || !self.incoming.is_empty() {
            preview.work.store(true, Release);
        }
    }
}

impl Voice {
    // Return the number of interleaved samples used. Level is in source
    // frames, so the one-millisecond ramp spans arbitrary callback boundaries.
    fn render(&mut self, out: &mut [f32], channels: usize, releasing: bool) -> usize {
        let end = self.sample.len() as f64;
        let mut used = 0;
        for frame in out.chunks_exact_mut(channels) {
            if self.position >= end {
                break;
            }
            let i = self.position as usize;
            let j = (i + 1).min(self.sample.len() - 1);
            let fraction = (self.position - i as f64) as f32;
            self.level = if releasing {
                (self.level - self.step).max(0.0)
            } else {
                (self.position + self.step)
                    .min(end - self.position)
                    .min(self.ramp)
            };
            let envelope = (self.level / self.ramp) as f32;
            let read = |pcm: &[f32]| {
                let x = pcm[i] + (pcm[j] - pcm[i]) * fraction;
                if x.is_finite() {
                    x.clamp(-1.0, 1.0) * (0.5 * envelope)
                } else {
                    0.0
                }
            };
            let (left, right) = (read(&self.sample.l), read(&self.sample.r));
            match frame {
                [mono] => add(mono, (left + right) * 0.5),
                [l, r, ..] => {
                    add(l, left);
                    add(r, right);
                }
                [] => {}
            }
            self.position += self.step;
            used += channels;
            if self.level == 0.0 {
                break;
            }
        }
        used
    }
}

// Compute headroom from a clamped copy. Preserve the actual project
// signal, including its overshoot, and allow opposing contributions.
fn add(project: &mut f32, preview: f32) {
    if preview != 0.0 && project.is_finite() {
        let c = project.clamp(-1.0, 1.0);
        *project += preview.clamp(-1.0 - c, 1.0 - c);
    }
}

#[cfg(all(test, not(loom)))]
mod tests {
    use super::*;

    fn sample(value: f32, frames: usize) -> Arc<SampleBuf> {
        Arc::new(SampleBuf::try_new(48_000.0, vec![value; frames], vec![-value; frames]).unwrap())
    }

    fn submit(preview: &Preview, audio: &Arc<SampleBuf>) -> u64 {
        let id = preview.begin().unwrap();
        assert_eq!(preview.play(id, audio), Ok(true));
        id
    }

    #[test]
    fn level_and_available_headroom_apply_only_to_the_live_voice() {
        let (preview, mut render) = channel();
        preview.set_rate(48_000);
        submit(&preview, &sample(2.0, 1024));
        let mut ramp = [0.; 128];
        render.mix(&preview, &mut ramp, 2, false);
        assert!(ramp[0] > 0. && ramp[0] < 0.02);
        assert_eq!(&ramp[126..], &[0.5, -0.5]);
        let mut project = [0.8, -0.9, 1.3, -1.7, -0.8, 0.9];
        render.mix(&preview, &mut project, 2, false);
        assert_eq!(project, [1., -1., 1.3, -1.7, -0.8 + 0.5, 0.9 - 0.5]);
        let mut non_finite = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::NAN];
        let original = non_finite.map(f32::to_bits);
        render.mix(&preview, &mut non_finite, 2, false);
        assert_eq!(non_finite.map(f32::to_bits), original);
        preview.stop();
        render.mix(&preview, &mut ramp, 2, false);
        let mut invalid = [0.75; 128];
        // The difference between adjacent finite samples overflows during interpolation.
        let extreme = [f32::MAX, f32::MIN].repeat(64);
        submit(
            &preview,
            &Arc::new(SampleBuf::try_new(48000., extreme.clone(), extreme).unwrap()),
        );
        render.mix(&preview, &mut invalid, 2, false);
        assert_eq!(invalid, [0.75; 128]);
    }

    #[test]
    fn negotiated_rate_and_callback_boundaries_preserve_the_same_samples() {
        let (preview, mut render) = channel();
        preview.set_rate(96_000);
        let mut l = vec![0.; 128];
        l[64] = 1.;
        let audio = Arc::new(SampleBuf::try_new(48000., l, vec![0.; 128]).unwrap());
        let id = submit(&preview, &audio);
        let mut out = [0.; 257 * 3 + 1];
        for chunk in out.chunks_mut(3 * 17) {
            render.mix(&preview, chunk, 3, false);
        }
        assert_eq!(
            [out[127 * 3], out[128 * 3], out[129 * 3]],
            [0.25, 0.5, 0.25]
        );
        assert!(
            out.as_chunks::<3>()
                .0
                .iter()
                .all(|frame| frame[1..] == [0., 0.])
        );
        assert_eq!(out[257 * 3], 0.);
        assert!(!preview.current(id));
        assert!(!preview.has_work());
        let next = submit(&preview, &audio);
        let mut mono = [0.; 256];
        render.mix(&preview, &mut mono, 0, false);
        render.mix(&preview, &mut mono, 1, false);
        assert_eq!(mono[128], 0.25);
        assert!(!preview.current(next));
    }

    #[test]
    fn queue_pressure_does_not_restart_superseded_or_stopped_audio() {
        let (preview, mut render) = channel();
        assert!(preview.begin().is_none());
        preview.set_rate(48_000);
        let audio = sample(0.75, 1024);
        let old = preview.begin().unwrap();
        for _ in 0..CAPACITY {
            submit(&preview, &audio);
        }
        let newest = preview.begin().unwrap();
        assert!(preview.play(old, &audio).is_err());
        assert_eq!(preview.play(newest, &audio), Ok(false));
        let mut out = [0.; 128];
        render.mix(&preview, &mut out, 2, false);
        assert_eq!(out, [0.; 128]);
        assert_eq!(preview.play(newest, &audio), Ok(true));
        render.mix(&preview, &mut out, 2, false);
        assert_eq!(out[126], 0.375);
        for _ in 0..CAPACITY {
            submit(&preview, &audio);
        }
        preview.stop();
        out.fill(0.);
        render.mix(&preview, &mut out, 2, false);
        assert!(out[0] > 0.0);
        assert!(out[96..].iter().all(|&x| x == 0.0));
        assert!(!preview.has_work());
        assert_eq!(Arc::strong_count(&audio), CAPACITY + 2);
        preview.collect();
        assert_eq!(Arc::strong_count(&audio), 1);
    }

    #[test]
    fn full_return_queue_parks_the_last_owner_without_freeing_or_replaying() {
        let (preview, mut render) = channel();
        preview.set_rate(48_000);
        let audio = sample(1., 8);
        let weak = Arc::downgrade(&audio);
        let id = submit(&preview, &audio);
        drop(audio);
        while !render.retire.is_full() {
            render
                .retire
                .push(Voice {
                    id: 0,
                    sample: sample(0., 1),
                    position: 0.,
                    step: 1.,
                    ramp: 1.,
                    level: 0.,
                })
                .ok()
                .unwrap();
        }
        let mut out = [0.; 64];
        render.mix(&preview, &mut out, 2, false);
        assert!(!preview.current(id));
        assert!(out[0] > 0.);
        assert_eq!(weak.strong_count(), 1);
        assert!(preview.has_work());
        preview.collect();
        out.fill(0.);
        render.mix(&preview, &mut out, 2, false);
        assert_eq!(out, [0.; 64]);
        assert_eq!(weak.strong_count(), 1);
        preview.collect();
        assert_eq!(weak.strong_count(), 0);
        assert!(!preview.has_work());
    }

    #[test]
    fn old_completion_cannot_cancel_the_latest_request() {
        let (preview, _) = channel();
        preview.set_rate(48_000);
        let first = preview.begin().unwrap();
        preview.begin().unwrap();
        let latest = preview.begin().unwrap();
        preview.finish(first);
        assert!(preview.current(latest));
    }

    #[test]
    fn no_jump_at_stop_replacement_or_natural_end() {
        // Check a replacement within one callback and across shorter ones.
        for (replace, chunk_samples) in [(false, 34), (true, 34), (true, 420)] {
            let (preview, mut render) = channel();
            preview.set_rate(48_000);
            submit(&preview, &sample(1., 1024));
            let mut first = [0.; 128];
            render.mix(&preview, &mut first, 2, false);
            assert_eq!(first[126], 0.5);
            if replace {
                submit(&preview, &sample(-1., 144));
            } else {
                preview.stop();
            }
            let mut tail = [0.; 420];
            for chunk in tail.chunks_mut(chunk_samples) {
                if preview.has_work() {
                    render.mix(&preview, chunk, 2, false);
                }
            }
            let mut last = first[126];
            for &value in tail.iter().step_by(2) {
                assert!((value - last).abs() <= 0.5 / 48.0 + 1e-6);
                last = value;
            }
            assert_eq!(tail[94], 0.);
            assert_eq!(
                tail.iter().step_by(2).position(|&value| value < 0.),
                replace.then_some(48)
            );
            assert_eq!(tail[220], if replace { -0.5 } else { 0. });
            assert_eq!(last, 0.);
            assert!(!preview.has_work());
        }
    }

    #[test]
    fn project_crossings_of_full_scale_stay_continuous() {
        for sign in [1.0, -1.0] {
            for gain in [0.5, -0.5] {
                let mut a: f32 = sign * 0.999;
                let mut b: f32 = sign * 1.001;
                let step = (b - a).abs();
                add(&mut a, gain);
                add(&mut b, gain);
                assert!((b - a).abs() <= step + 1e-6);
                assert_eq!(b, sign * 1.001 + if sign * gain < 0. { gain } else { 0. });
            }
        }
    }

    #[test]
    fn malformed_or_faulted_audio_never_plays_after_recovery() {
        let (preview, mut render) = channel();
        preview.set_rate(48_000);
        let id = preview.begin().unwrap();
        let bad = Arc::new(SampleBuf::try_new(48000., vec![1.; 64], vec![]).unwrap());
        assert!(preview.play(id, &bad).is_err());
        assert!(!preview.current(id));
        let current = submit(&preview, &sample(1., 256));
        let mut out = [0.; 128];
        render.mix(&preview, &mut out, 2, true);
        assert_eq!(out, [0.; 128]);
        assert!(!preview.current(current));
        assert!(!preview.has_work());
    }
}
