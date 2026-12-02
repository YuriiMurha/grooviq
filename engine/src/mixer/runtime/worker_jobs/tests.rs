use super::*;
use crate::mixer::{Budget, Insert, Mixer, Send, SendId, Sidechain, Source, Track, compile};
use grooviq_dsp::{Device, HostDomain, NoteEvent};

const A: MixerTrackId = MixerTrackId(1);
const B: MixerTrackId = MixerTrackId(2);
const C: MixerTrackId = MixerTrackId(3);
const D: MixerTrackId = MixerTrackId(4);
const LATENT: InsertId = InsertId(10);
const KEYED: InsertId = InsertId(20);
const FRAMES: usize = 32;
const RATE: u32 = 48_000;
const LIMIT: u64 = 1 << 20;
const BUDGET: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Delay3 {
    history: [[f32; 2]; 3],
    cursor: usize,
    frame: u64,
    panic_at: Option<u64>,
}

impl Device for Delay3 {
    fn set_param(&mut self, _: u32, _: f32) {}

    fn set_transport(&mut self, transport: &HostTransport) {
        self.frame = transport.frame;
    }

    fn reset(&mut self) {
        self.history.fill([0.0; 2]);
        self.cursor = 0;
    }

    fn latency_frames(&self) -> u32 {
        3
    }

    fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        for (l, r) in left.iter_mut().zip(right) {
            [*l, *r] = std::mem::replace(&mut self.history[self.cursor], [*l, *r]);
            self.cursor = (self.cursor + 1) % self.history.len();
        }
        assert_ne!(self.panic_at, Some(self.frame), "offline device fault");
    }
}

struct Keyed;

impl Device for Keyed {
    fn set_param(&mut self, _: u32, _: f32) {}
    fn reset(&mut self) {}

    fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        detector: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        let (key_l, key_r) = detector.unwrap();
        for (channel, key) in [(left, key_l), (right, key_r)] {
            for (sample, key) in channel.iter_mut().zip(key) {
                *sample *= 1.0 - key.abs() * 0.375;
            }
        }
    }
}

fn fixture(bypassed: bool, panic_at: Option<u64>) -> (CompiledMixer, PreparedMixer) {
    let delay = Insert {
        id: LATENT,
        latency_frames: 3,
        memory_bytes: 0,
    };
    let keyed = Insert {
        id: KEYED,
        latency_frames: 0,
        memory_bytes: 0,
    };
    let compiled = compile(
        &Mixer {
            tracks: [
                (MASTER, None, vec![]),
                (A, Some(C), vec![]),
                (B, Some(MASTER), vec![delay]),
                (C, Some(MASTER), vec![keyed]),
                (D, Some(MASTER), vec![]),
            ]
            .into_iter()
            .map(|(id, output, inserts)| Track {
                id,
                output,
                inserts,
            })
            .collect(),
            sends: vec![Send {
                id: SendId(5),
                from: A,
                to: D,
                tap: Tap::PreFader,
                gain: 0.3,
            }],
            sidechains: vec![Sidechain {
                from: B,
                to: KEYED,
                tap: Tap::PostFader,
            }],
            sources: [(1, A), (2, B), (3, D)]
                .into_iter()
                .map(|(id, destination)| Source {
                    id: SourceId::Channel(id),
                    destination,
                })
                .collect(),
        },
        Budget::default(),
    )
    .unwrap();
    let kernel = PreparedMixer::prepare_compensated_with_controls(
        compiled.clone(),
        vec![
            PreparedInsert::new(
                LATENT,
                Box::new(Delay3 {
                    panic_at,
                    ..Delay3::default()
                }),
            ),
            PreparedInsert::new(KEYED, Box::new(Keyed)),
        ],
        &[
            TrackGain {
                track: A,
                left: 0.25,
                right: 0.75,
            },
            TrackGain {
                track: B,
                left: 0.5,
                right: 0.75,
            },
        ],
        &MixerControls {
            muted_tracks: vec![B], // B's audible main closes while its detector stays open.
            bypass: vec![InsertBypass {
                insert: KEYED,
                bypassed,
            }],
            ..MixerControls::default()
        },
        PrepareConfig {
            sample_rate: RATE as f32,
            max_frames: FRAMES,
            max_bytes: LIMIT,
        },
    )
    .unwrap();
    (compiled, kernel)
}

fn config() -> PoolConfig {
    PoolConfig {
        max_frames: FRAMES as u32,
        max_jobs: 5,
        max_deps: 8,
        workers: 2,
        test_normal_priority: true,
        ..PoolConfig::default()
    }
}

fn transport(frame: u64, n: usize) -> HostTransport {
    HostTransport {
        domain: HostDomain::Song,
        frame,
        frames: n as u32,
        sample_rate: RATE as f32,
        bpm: 107.0,
        playing: true,
        anchor_frame: 0,
        anchor_tick: 0.0,
        shift: 0,
        loop_start: 0,
        loop_end: 0,
        stream_generation: 0,
        discontinuity: 0,
        changed: false,
    }
}

fn input(frame: u64) -> [[[f32; FRAMES]; 2]; 3] {
    std::array::from_fn(|s| {
        std::array::from_fn(|c| {
            std::array::from_fn(|i| {
                (((i as u64 + frame) * (13 + s as u64) + c as u64 * 5) % 31) as f32 * 0.023 - 0.35
            })
        })
    })
}

fn sources(input: &[[[f32; FRAMES]; 2]; 3], n: usize) -> [SourceBlock<'_>; 3] {
    std::array::from_fn(|i| SourceBlock {
        id: SourceId::Channel(i as u64 + 1),
        left: &input[i][0][..n],
        right: &input[i][1][..n],
    })
}

const RENDEZVOUS_BUDGET: Duration = Duration::from_secs(5);

fn witnessed_pool(kernel: PreparedMixer, compiled: &CompiledMixer) -> OfflineMixer {
    assert_eq!(compiled.levels[0], [A, B]);
    let mut pool = OfflineMixer::prepare(kernel, compiled, config(), LIMIT).unwrap();
    let mut pin = pool.runner.admitted(pool.generation).unwrap();
    let jobs = pin.jobs_mut().unwrap();
    let kernel = jobs.kernel.get_mut();
    let a = kernel.track_index(A).unwrap() as usize;
    let b = kernel.track_index(B).unwrap() as usize;
    jobs.rendezvous = Some((a, b));
    drop(pin);
    pool
}

fn assert_worker_pair(pool: &mut OfflineMixer) {
    let mut pin = pool.runner.admitted(pool.generation).unwrap();
    let jobs = pin.jobs_mut().expect("a worker still owns a claim");
    let (a, b) = jobs.rendezvous.unwrap();
    assert_eq!(*jobs.results[a].slot.get_mut(), 1, "A ran on the callback");
    assert!(*jobs.results[b].slot.get_mut() > 1, "B ran on a worker");
}

#[test]
fn pool_matches_serial_pcm_reports_and_meters() {
    let (compiled, kernel) = fixture(false, None);
    let mut pool = witnessed_pool(kernel, &compiled);
    let (_, mut serial) = fixture(false, None);
    assert_eq!(serial.master_latency_frames(), Some(3));
    let mut saw_signal = false;
    let mut frame = 0;
    for (block, n) in [7, 0, 32, 4, 17, 1, 23, 8, 32, 30].into_iter().enumerate() {
        if block == 3 {
            let (_, mut next_serial) = fixture(true, None);
            next_serial
                .transfer_from(&mut serial, &[LATENT, KEYED])
                .unwrap();
            serial = next_serial;
            let (_, mut next_pool) = fixture(true, None);
            pool.edit(|edit| edit.transfer_to(&mut next_pool, &[LATENT, KEYED]))
                .unwrap()
                .unwrap();
            pool = witnessed_pool(next_pool, &compiled);
        }
        let mut input = input(frame);
        if block == 6 {
            input[2][1][2] = f32::NAN; // D must fail through with silent taps.
        }
        let sources = sources(&input, n);
        let transport = transport(frame, n);
        let (mut expected_l, mut expected_r) = ([99.0; FRAMES], [99.0; FRAMES]);
        let (mut actual_l, mut actual_r) = (expected_l, expected_r);
        let expected = serial
            .render(&transport, &sources, &mut expected_l, &mut expected_r)
            .unwrap();
        let actual = if block == 5 {
            pool.edit(|edit| {
                edit.render_serial(
                    &transport,
                    &sources,
                    &mut actual_l,
                    &mut actual_r,
                    None,
                    None,
                )
            })
            .unwrap()
            .unwrap()
        } else {
            pool.render(
                &transport,
                &sources,
                &mut actual_l,
                &mut actual_r,
                Mode::Pool,
                RENDEZVOUS_BUDGET,
            )
            .unwrap()
        };
        if n != 0 && block != 5 {
            assert_worker_pair(&mut pool);
        }
        assert_eq!(actual, expected);
        assert_eq!(actual.silenced, u32::from(block == 6));
        assert_eq!(actual_l.map(f32::to_bits), expected_l.map(f32::to_bits));
        assert_eq!(actual_r.map(f32::to_bits), expected_r.map(f32::to_bits));
        assert_eq!(
            pool.peak(C),
            (n > 0 && block != 5).then(|| serial.post_fader_peaks(C, n).unwrap())
        );
        saw_signal |= actual_l[..n].iter().any(|&x| x != 0.0);
        frame += n as u64;
    }
    assert!(saw_signal);
}

#[test]
fn binding_rejects_missing_edges_and_noncanonical_ids() {
    for edge in [
        InputId::Main(A),
        InputId::Send(SendId(5)),
        InputId::Sidechain {
            from: B,
            insert: KEYED,
            tap: Tap::PostFader,
        },
    ] {
        let (mut compiled, kernel) = fixture(false, None);
        for track in &mut compiled.tracks {
            track.inputs.retain(|input| input.id != edge);
        }
        assert!(matches!(
            OfflineMixer::prepare(kernel, &compiled, config(), LIMIT),
            Err(BindError::Layout)
        ));
    }
    let (mut compiled, kernel) = fixture(false, None);
    compiled.levels[0].swap(0, 1);
    assert!(matches!(
        OfflineMixer::prepare(kernel, &compiled, config(), LIMIT),
        Err(BindError::Layout)
    ));
}

#[test]
fn binding_rejects_self_foreign_and_unaligned_tap_offsets() {
    for (track, offset) in [(C, 0), (MixerTrackId(99), 0), (A, 1)] {
        let (compiled, mut kernel) = fixture(false, None);
        let track = kernel.track_index(track).map_or(99, |id| id as usize);
        let c = kernel.track_index(C).unwrap() as usize;
        let feed = span_mut(&mut kernel.audible, kernel.nodes[c].audible)
            .iter_mut()
            .find(|feed| matches!(feed.input, FeedInput::Tap { .. }))
            .unwrap();
        feed.input = FeedInput::Tap {
            at: ((4 * track + 2) * FRAMES + offset) as u32,
            gain: 1.0,
        };
        assert!(matches!(
            OfflineMixer::prepare(kernel, &compiled, config(), LIMIT),
            Err(BindError::Layout)
        ));
    }
}

#[test]
fn unpublished_tap_from_previous_block_cannot_feed_a_successor() {
    let (compiled, kernel) = fixture(false, None);
    let c = kernel.track_index(C).unwrap();
    let mut pool = OfflineMixer::prepare(kernel, &compiled, config(), LIMIT).unwrap();
    let prev = input(0);
    let (mut l, mut r) = ([0.0; FRAMES], [0.0; FRAMES]);
    pool.render(
        &transport(0, FRAMES),
        &sources(&prev, FRAMES),
        &mut l,
        &mut r,
        Mode::Pool,
        BUDGET,
    )
    .unwrap();
    assert!(pool.peak(C).unwrap()[0] > 0.0);

    let mut pin = pool.runner.admitted(pool.generation).unwrap();
    let jobs = pin.jobs_mut().unwrap();
    let next = input(FRAMES as u64);
    jobs.start(&transport(FRAMES as u64, FRAMES), &sources(&next, FRAMES));
    jobs.run(c, 1); // Model an invalid early claim. The producer's old PCM is still in memory.
    assert_eq!(
        jobs.results[c as usize].status.load(Ordering::Acquire),
        FAILED
    );
}

#[test]
fn panic_releases_claim_and_withholds_master_and_meters() {
    let (compiled, kernel) = fixture(false, Some(FRAMES as u64));
    let mut pool = witnessed_pool(kernel, &compiled);
    let input = input(0);
    let source = sources(&input, FRAMES);
    let (mut l, mut r) = ([0.0; FRAMES], [0.0; FRAMES]);
    pool.render(
        &transport(0, FRAMES),
        &source,
        &mut l,
        &mut r,
        Mode::Pool,
        RENDEZVOUS_BUDGET,
    )
    .unwrap();
    l.fill(99.0);
    r.fill(99.0);
    let fault = transport(FRAMES as u64, FRAMES);
    assert_eq!(
        pool.render(
            &fault,
            &source,
            &mut l,
            &mut r,
            Mode::Pool,
            RENDEZVOUS_BUDGET
        ),
        Err(BlockError::JobFailed)
    );
    assert_worker_pair(&mut pool);
    assert_eq!((l, r), ([99.0; FRAMES], [99.0; FRAMES]));
    assert_eq!(pool.peak(C), None);
    {
        let mut pin = pool.runner.admitted(pool.generation).unwrap();
        let jobs = pin.jobs_mut().expect("panic left the claim outstanding");
        for track in [B, C, MASTER] {
            let index = jobs.kernel.get_mut().track_index(track).unwrap() as usize;
            assert_eq!(jobs.results[index].status.load(Ordering::Acquire), FAILED);
        }
        let b = jobs.kernel.get_mut().track_index(B).unwrap() as usize;
        assert!(jobs.results[b].panic.get_mut().is_some());
    }
    let (_, mut serial) = fixture(false, Some(FRAMES as u64));
    assert!(
        catch_unwind(AssertUnwindSafe(
            || serial.render(&fault, &source, &mut l, &mut r)
        ))
        .is_err()
    );
    assert_eq!((l, r), ([99.0; FRAMES], [99.0; FRAMES]));
    assert!(pool.edit(|_| ()).is_none());
    assert_eq!(
        pool.render(
            &fault,
            &source,
            &mut l,
            &mut r,
            Mode::Pool,
            RENDEZVOUS_BUDGET
        ),
        Err(BlockError::Poisoned)
    );
}

#[test]
fn scratch_spans_cover_distinct_slots_and_are_charged_at_capacity() {
    let (_, kernel) = fixture(false, None);
    let base = kernel.resources().audio_bytes + kernel.resources().table_bytes;
    let mut jobs = MixerJobs::prepare(kernel, 3, LIMIT).unwrap();
    let input = input(0);
    jobs.start(&transport(0, FRAMES), &sources(&input, FRAMES));
    let views = jobs.views.as_ref().unwrap();
    let scratch_len = 6 * FRAMES; // Work, detector and opted-in dry stereo.
    let slot_bytes = scratch_len * size_of::<f32>();
    assert_eq!(views.scratch_len, scratch_len);
    assert_eq!(views.scratch_ptr(0), views.taps.wrapping_add(views.tap_len));
    assert_eq!(views.scratch_ptr(1), jobs.extra_scratch.as_ptr().cast_mut());
    assert_eq!(
        views.scratch_ptr(2).addr() - views.scratch_ptr(1).addr(),
        slot_bytes
    );
    let required = base
        + bytes(&jobs.extra_scratch).unwrap()
        + jobs.sources.storage_bytes().unwrap()
        + bytes(&jobs.results).unwrap();
    let (_, at_limit) = fixture(false, None);
    assert!(MixerJobs::prepare(at_limit, 3, required).is_ok());
    let (_, under_limit) = fixture(false, None);
    assert!(matches!(MixerJobs::prepare(under_limit, 3, required - 1),
        Err(PrepareError::Budget { required: charged, limit }) if charged == required && limit == required - 1));
}
