use super::*;
use crate::mixer::{Budget, Insert, Mixer, Send, SendId, Sidechain, Source, Track, compile};
use grooviq_dsp::{Device, HostDomain, NoteEvent};
use std::sync::atomic::AtomicBool;

const A: MixerTrackId = MixerTrackId(1);
const B: MixerTrackId = MixerTrackId(2);
const C: MixerTrackId = MixerTrackId(3);
const D: MixerTrackId = MixerTrackId(4);
const LATENT: InsertId = InsertId(10);
const KEYED: InsertId = InsertId(20);
const CLOCKED: InsertId = InsertId(30);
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
    fixture_with_clock(bypassed, panic_at, FRAMES, None)
}

fn fixture_with_clock(
    bypassed: bool,
    panic_at: Option<u64>,
    frames: usize,
    clock: Option<EpochProbe>,
) -> (CompiledMixer, PreparedMixer) {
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
    let mut b_inserts = vec![delay];
    if clock.is_some() {
        b_inserts.push(Insert {
            id: CLOCKED,
            latency_frames: 0,
            memory_bytes: 0,
        });
    }
    let compiled = compile(
        &Mixer {
            tracks: [
                (MASTER, None, vec![]),
                (A, Some(C), vec![]),
                (B, Some(MASTER), b_inserts),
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
    let mut bindings = vec![
        PreparedInsert::new(
            LATENT,
            Box::new(Delay3 {
                panic_at,
                ..Delay3::default()
            }),
        ),
        PreparedInsert::new(KEYED, Box::new(Keyed)),
    ];
    if let Some(clock) = clock {
        bindings.push(PreparedInsert::new(CLOCKED, Box::new(clock)));
    }
    let kernel = PreparedMixer::prepare_compensated_with_controls(
        compiled.clone(),
        bindings,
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
            max_frames: frames,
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

#[derive(Clone, Debug, PartialEq)]
struct Heard {
    host: HostTransport,
    first: [f32; 2],
}

#[derive(Default)]
struct EpochProbe {
    host: Option<HostTransport>,
    tempo: f32,
    heard: Arc<Mutex<Vec<Heard>>>,
    resets: Arc<AtomicUsize>,
}

impl Device for EpochProbe {
    fn follows_stage_transport(&self) -> bool {
        true
    }

    fn set_transport(&mut self, host: &HostTransport) {
        self.host = Some(*host);
    }

    fn set_param(&mut self, _: u32, _: f32) {}

    fn set_tempo(&mut self, tempo: f32) {
        self.tempo = tempo;
    }

    fn reset(&mut self) {
        self.resets.fetch_add(1, Ordering::Relaxed);
    }

    fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        _: Option<(&[f32], &[f32])>,
        _: &[NoteEvent],
    ) {
        let host = self.host.take().unwrap();
        assert_eq!(host.frames as usize, left.len());
        assert_eq!(self.tempo, host.bpm);
        self.heard.lock().unwrap().push(Heard {
            host,
            first: [left[0], right[0]],
        });
        let color = host.bpm * 0.001;
        left.iter_mut().for_each(|x| *x += color);
        right.iter_mut().for_each(|x| *x -= color);
    }
}

fn probe_epoch(frame: u64, n: usize, epoch: u64, changed: bool) -> HostTransport {
    HostTransport {
        bpm: 107.0 - epoch as f32 * 9.0,
        anchor_frame: epoch * 3,
        anchor_tick: 317.0 + epoch as f64 * 11.0,
        shift: epoch,
        loop_start: 15,
        loop_end: 960 - epoch,
        discontinuity: epoch,
        changed,
        ..transport(frame, n)
    }
}

#[test]
fn actual_pool_claim_matches_serial_stage_pcm_and_epoch_spans() {
    let serial_probe = EpochProbe::default();
    let pool_probe = EpochProbe::default();
    let serial_heard = Arc::clone(&serial_probe.heard);
    let pool_heard = Arc::clone(&pool_probe.heard);
    let (_, mut serial) = fixture_with_clock(false, None, FRAMES, Some(serial_probe));
    let (compiled, kernel) = fixture_with_clock(false, None, FRAMES, Some(pool_probe));
    let mut pool = witnessed_pool(kernel, &compiled);
    let mut frame = 0;
    for (n, epoch, changed) in [
        (1, 0, true),
        (2, 0, false),
        (4, 0, false),
        (0, 3, true),
        (12, 1, true),
        (7, 1, false),
    ] {
        let transport = probe_epoch(frame, n, epoch, changed);
        let pcm = input(frame);
        let sources = sources(&pcm, n);
        let (mut expected_l, mut expected_r) = ([99.0; FRAMES], [99.0; FRAMES]);
        let (mut actual_l, mut actual_r) = (expected_l, expected_r);
        let expected = serial
            .render(&transport, &sources, &mut expected_l, &mut expected_r)
            .unwrap();
        let actual = pool
            .render(
                &transport,
                &sources,
                &mut actual_l,
                &mut actual_r,
                Mode::Pool,
                RENDEZVOUS_BUDGET,
            )
            .unwrap();
        if n != 0 {
            assert_worker_pair(&mut pool);
        }
        assert_eq!(actual, expected);
        assert_eq!(actual_l.map(f32::to_bits), expected_l.map(f32::to_bits));
        assert_eq!(actual_r.map(f32::to_bits), expected_r.map(f32::to_bits));
        frame += n as u64;
    }
    let serial_heard = serial_heard.lock().unwrap();
    let pool_heard = pool_heard.lock().unwrap();
    assert_eq!(*pool_heard, *serial_heard);
    let spans: Vec<_> = pool_heard.iter().map(|event| event.host).collect();
    assert_eq!(
        spans,
        [
            probe_epoch(0, 1, 0, true),
            probe_epoch(1, 2, 0, false),
            probe_epoch(3, 1, 0, false),
            probe_epoch(4, 3, 0, false),
            probe_epoch(7, 9, 1, true),
            probe_epoch(16, 3, 1, false),
            probe_epoch(19, 4, 1, false),
        ]
    );
}

#[test]
fn a_held_claim_owns_its_epoch_and_recovery_waits_for_real_input() {
    static HOLD: AtomicBool = AtomicBool::new(false);
    static CALLBACKS: AtomicUsize = AtomicUsize::new(0);
    static WORKERS: AtomicUsize = AtomicUsize::new(0);

    fn wait_until(mut ready: impl FnMut() -> bool) {
        let start = Instant::now();
        while !ready() {
            assert!(
                start.elapsed() < RENDEZVOUS_BUDGET,
                "stage worker rendezvous"
            );
            std::hint::spin_loop();
        }
    }

    fn hook(job: usize, slot: usize) {
        if job == 0 && slot == 0 {
            let count = CALLBACKS.fetch_add(1, Ordering::Relaxed) + 1;
            wait_until(|| WORKERS.load(Ordering::Acquire) >= count);
        } else if job == 1 && slot != 0 {
            WORKERS.fetch_add(1, Ordering::Release);
            while HOLD.load(Ordering::Acquire) {
                std::hint::spin_loop();
            }
        }
    }

    struct Release;
    impl Drop for Release {
        fn drop(&mut self) {
            HOLD.store(false, Ordering::Release);
        }
    }

    let probe = EpochProbe::default();
    let heard = Arc::clone(&probe.heard);
    let resets = Arc::clone(&probe.resets);
    let (compiled, kernel) = fixture_with_clock(false, None, BLOCK, Some(probe));
    assert_eq!(kernel.track_index(A), Some(0));
    assert_eq!(kernel.track_index(B), Some(1));
    let mut memory = MixerMemory::default();
    let mut history = crate::mixer::clock::LiveClock::prepare(&mut memory).unwrap();
    let (mut control, mut runner) =
        LiveWorkerPool::start_for_test(RATE as f32, None, hook).unwrap();
    let staged = control.stage(&kernel, &compiled, &memory).unwrap();
    let mut mix = LiveMix {
        staged,
        sources: kernel.source_buffers().unwrap(),
        kernel: KernelSlot(Some(kernel)),
        charge: None,
    };
    runner.publish(&mut mix.staged);
    let _release = Release;

    fn sample(frame: u64) -> [f32; 2] {
        [frame as f32 / 4096.0, -(frame as f32 + 17.0) / 8192.0]
    }

    fn render(
        runner: &mut LiveWorkerRunner,
        mix: &mut LiveMix,
        history: &crate::mixer::clock::LiveClock,
        transport: HostTransport,
    ) -> WorkerRender {
        for index in 0..mix.sources.ids().len() {
            let (left, right) = mix.sources.block_mut(index);
            for (offset, (l, r)) in left.iter_mut().zip(right).enumerate() {
                [*l, *r] = sample(transport.frame + offset as u64);
            }
        }
        runner.render(
            mix,
            &transport,
            Some(history.history()),
            &mut [0.0; BLOCK],
            &mut [0.0; BLOCK],
        )
    }

    let first = probe_epoch(0, BLOCK, 0, true);
    let held = probe_epoch(64, BLOCK, 1, true);
    let skipped = probe_epoch(128, BLOCK, 2, true);
    let recovered = probe_epoch(192, BLOCK, 3, true);
    history.record(first);
    assert!(matches!(
        render(&mut runner, &mut mix, &history, first),
        WorkerRender::Complete(_)
    ));
    HOLD.store(true, Ordering::Release);
    history.record(held);
    assert!(matches!(
        render(&mut runner, &mut mix, &history, held),
        WorkerRender::Late
    ));
    assert_eq!(WORKERS.load(Ordering::Acquire), 2);
    assert!(!mix.kernel.available());

    history.record(skipped);
    history.record(recovered);
    HOLD.store(false, Ordering::Release);
    wait_until(|| {
        assert!(!runner.recover(&mut mix, recovered.frame));
        mix.kernel.available()
    });
    let pre_recovery = heard.lock().unwrap().clone();
    assert_eq!(
        pre_recovery,
        [
            Heard {
                host: first.span(0, 61).unwrap(),
                first: sample(0)
            },
            Heard {
                host: first.span(61, 3).unwrap(),
                first: sample(61)
            },
            Heard {
                host: held.span(0, 61).unwrap(),
                first: sample(64)
            },
        ]
    );

    assert!(matches!(
        render(&mut runner, &mut mix, &history, recovered),
        WorkerRender::Complete(_)
    ));
    let post_recovery = heard.lock().unwrap();
    assert_eq!(
        &post_recovery[pre_recovery.len()..],
        &[Heard {
            host: recovered.span(0, 61).unwrap(),
            first: sample(192)
        },]
    );
    assert_eq!(resets.load(Ordering::Relaxed), 1);
    assert_eq!(WORKERS.load(Ordering::Acquire), 3);
    let b_pre = &mix.kernel.buffers[4 * BLOCK..5 * BLOCK];
    assert_eq!(b_pre[..3], [0.0; 3]);
    assert_eq!(b_pre[3], sample(192)[0] + recovered.bpm * 0.001);
}
