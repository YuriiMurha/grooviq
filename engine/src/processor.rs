//! The audio-thread half. It renders the graph in fixed 64-frame blocks and serves them to
//! callbacks of any size, so the output never depends on how the device splits it.
//!
//! Nothing reachable from [`AudioProcessor::process`] allocates, frees, locks or does I/O.
//! Everything removed or replaced (graphs, channels, samples, patterns) goes back to the
//! controller through the trash queue to be freed there. The
//! one exception is a panic in the graph: unwinding allocates and the panic hook may print, so
//! the processor catches it, frees its payload and stays silent until the graph is replaced.

use crate::command::{Command, Msg, Trash};
use crate::graph::Graph;
use crate::insert_meter::InsertCapture;
use crate::live::LiveShared;
use crate::metronome::Metronome;
use crate::mixer::clock::LiveClock;
use crate::mixer_meter::{MeterGraph, MixerMeterObserver};
#[cfg(feature = "profiling")]
use crate::profiling::Profile;
use crate::record::{RecordEvent, Recorder};
use crate::transport::TransportClock;
use crate::{BLOCK, QUEUE_CAPACITY};
use grooviq_dsp::NoteEvent;
use rtrb::{Consumer, Producer, PushError};
use std::cell::Cell;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
#[cfg(feature = "profiling")]
use std::time::Instant;

thread_local! {
    /// On while this thread is inside [`AudioProcessor::process`]. Const-initialised and
    /// without a destructor, so reading and writing it never allocates.
    static RENDERING: Cell<bool> = const { Cell::new(false) };
}

/// Whether the calling thread is inside [`AudioProcessor::process`] or a mixer worker job.
/// A panic hook calls it to stay silent for a panic the engine catches in realtime code.
///
/// A speaker-guard drain also calls [`AudioProcessor::process`] on the thread polling outputs.
/// It holds the processor detached or under an exclusive slot claim, so a panic caught
/// during that render is silent too.
pub fn in_audio_callback() -> bool {
    RENDERING.with(Cell::get)
}

/// Turns [`RENDERING`] on until dropped.
pub(crate) struct Rendering;

impl Rendering {
    pub(crate) fn start() -> Self {
        RENDERING.with(|r| r.set(true));
        Self
    }
}

impl Drop for Rendering {
    fn drop(&mut self) {
        RENDERING.with(|r| r.set(false));
    }
}

/// Note events one block takes; more wait in the queue for the next block.
const MAX_EVENTS: usize = 256;
/// Fault after this much consecutive routed audio is muted by an outstanding worker claim.
const HELD_WORKER_TIMEOUT_MS: f32 = 100.0;
/// Meter release time constant.
const METER_RELEASE_SECONDS: f32 = 0.3;
/// Meter values below this read as silence (and never decay into denormals).
const METER_FLOOR: f32 = 1e-6;

const NO_EVENT: NoteEvent = NoteEvent {
    offset: 0,
    key: 0,
    velocity: 0.0,
    on: false,
    slide: false,
    id: 0,
};

type HostSignature = (bool, u64, u64, u64, u64, u64, u64, u64);

struct WorkerMute {
    first_fault: u32,
    first_silent: u64,
    fade_at: Option<u64>,
    route: (u64, u64, u64),
}

/// The recording clock of the FIFO tail held behind an actual pre-install fade.
struct FadeRecordingHold {
    floor: u64,
    resumes_at: Option<u64>,
}

impl FadeRecordingHold {
    fn note_at(&mut self, posted: u64, due: u64, played: u64) -> u64 {
        // Keep the normal timestamps for notes posted on or after the release block.
        if self.resumes_at.is_some_and(|at| posted < at) {
            // The ordinary queue cannot play a note before it is due or before an
            // earlier note. Keep that ordering even when playback bunches the notes.
            self.floor = self.floor.max(posted).max(due).min(played);
            self.floor
        } else {
            played
        }
    }
}

/// Renders audio on the audio thread. Created by [`crate::engine`].
pub struct AudioProcessor {
    commands: Consumer<Msg>,
    trash: Producer<Trash>,
    /// Something the full trash queue could not take yet; retried every block.
    unsent: Option<Trash>,
    graph: Box<Graph>,
    /// The generation of the last `restart`: replacements from earlier ones are stale.
    generation: u64,
    /// The graph faulted: its output stays silent until the controller sends a replacement.
    faulted: bool,
    live: Arc<LiveShared>,
    /// The last rendered block; `served` of its frames are already out (the FIFO between
    /// fixed blocks and callbacks of any size). `served == BLOCK` means empty.
    block_l: [f32; BLOCK],
    block_r: [f32; BLOCK],
    served: usize,
    events: [NoteEvent; MAX_EVENTS],
    /// First frame of the next block: the engine's sample clock.
    clock: u64,
    stream_generation: u64,
    host_revision: u64,
    host_last: Option<HostSignature>,
    stage_clock: LiveClock,
    /// Play state and tempo. Owned here, not by the graph, so it survives graph swaps, as do
    /// the recording tap and the metronome.
    transport: TransportClock,
    applied_seek_id: u64,
    recorder: Recorder,
    fade_recording_hold: Option<FadeRecordingHold>,
    metronome: Metronome,
    successful_blocks: u32,
    held_worker_frames: usize,
    // Blocks muted before the recovery threshold still belong in the public fault count.
    lost_worker_blocks: u32,
    worker_mute: Option<WorkerMute>,
    faults: u32,
    guard_hits: u32,
    meter: [f32; 2],
    mixer_meter: MixerMeterObserver,
    meter_release: f32,
    completed_recovery_stop: Option<u32>,
    #[cfg(feature = "profiling")]
    pub(crate) profile: Option<Profile>,
}

impl Drop for AudioProcessor {
    fn drop(&mut self) {
        self.mixer_meter.clear(&self.live.mixer_meter);
        self.live.insert_meter.clear();
    }
}

impl AudioProcessor {
    pub(crate) fn new(
        sample_rate: f32,
        (bpm, time_signature): (f32, (u8, u8)),
        graph: Box<Graph>,
        (commands, trash, recorded): (Consumer<Msg>, Producer<Trash>, Producer<RecordEvent>),
        live: Arc<LiveShared>,
        stage_clock: LiveClock,
    ) -> Self {
        let mut transport = TransportClock::new(sample_rate, bpm);
        let length = graph.pattern_length();
        transport.keep_position(0, length, length);
        Self {
            commands,
            trash,
            unsent: None,
            generation: graph.generation(),
            graph,
            faulted: false,
            live,
            block_l: [0.0; BLOCK],
            block_r: [0.0; BLOCK],
            served: BLOCK,
            events: [NO_EVENT; MAX_EVENTS],
            clock: 0,
            stream_generation: 0,
            host_revision: 0,
            host_last: None,
            stage_clock,
            transport,
            applied_seek_id: 0,
            recorder: Recorder::new(recorded),
            fade_recording_hold: None,
            metronome: Metronome::new(sample_rate, time_signature),
            successful_blocks: 0,
            held_worker_frames: 0,
            lost_worker_blocks: 0,
            worker_mute: None,
            faults: 0,
            guard_hits: 0,
            meter: [0.0; 2],
            mixer_meter: MixerMeterObserver::default(),
            meter_release: meter_release(sample_rate),
            completed_recovery_stop: None,
            #[cfg(feature = "profiling")]
            profile: None,
        }
    }

    /// Starts a local Tracy client and attaches a reporter before this processor enters a stream.
    #[cfg(feature = "profiling")]
    pub fn enable_profiling(&mut self) -> std::io::Result<()> {
        if self.profile.is_none() {
            self.profile = Some(Profile::start(tracy_client::Client::start())?);
        }
        Ok(())
    }

    #[cfg(all(feature = "profiling", feature = "test-hooks"))]
    #[doc(hidden)]
    pub fn with_stalled_profiling_for_test(
        &mut self,
        capacity: usize,
        run: impl FnOnce(&mut Self),
    ) {
        let (profile, _drain) = Profile::channel(capacity);
        let previous = self.profile.replace(profile);
        run(self);
        self.profile = previous;
    }

    /// The output must leave fault silence intact, including for live previews.
    pub(crate) fn faulted(&self) -> bool {
        self.faulted
    }

    /// Fills `out`, interleaved with `channels` channels, of any length. Channels 0 and 1 get
    /// left and right (a single channel gets their average); further channels and a trailing
    /// partial frame get silence. Real-time safe.
    pub fn process(&mut self, out: &mut [f32], channels: usize) {
        let _rendering = Rendering::start();
        #[cfg(feature = "profiling")]
        if let Some(profile) = &mut self.profile {
            let frames = out.len().checked_div(channels).unwrap_or(0);
            let blocks = frames.saturating_sub(BLOCK - self.served).div_ceil(BLOCK);
            profile.begin_callback(blocks);
        }
        if channels == 0 {
            out.fill(0.0);
            #[cfg(feature = "profiling")]
            if let Some(profile) = &mut self.profile {
                profile.end_callback();
            }
            return;
        }
        let mut frames = out.chunks_exact_mut(channels);
        for frame in &mut frames {
            if self.served == BLOCK {
                self.render_block();
            }
            let (l, r) = (self.block_l[self.served], self.block_r[self.served]);
            self.served += 1;
            match frame {
                [mono] => *mono = 0.5 * (l + r),
                [a, b, rest @ ..] => {
                    *a = l;
                    *b = r;
                    rest.fill(0.0);
                }
                [] => {}
            }
        }
        frames.into_remainder().fill(0.0);
        #[cfg(feature = "profiling")]
        if let Some(profile) = &mut self.profile {
            profile.end_callback();
        }
    }

    /// No stream remains to play a release. Do not send it to the next device.
    pub(crate) fn clear_detached_preview(&mut self) {
        if self.graph.preview.is_some() || self.graph.outgoing.is_some() {
            // The unserved end of the last block can still contain the audition.
            self.served = BLOCK;
        }
        self.graph.preview = None;
        self.graph.outgoing = None;
    }

    pub(crate) fn sampler_preview_mut(&mut self) -> Option<&mut crate::sampler_preview::Player> {
        self.graph.preview.as_deref_mut()
    }

    /// Reconfiguration folds queued edits into the replacement graph. Apply
    /// their audio maps in order before the controller discards those messages.
    pub(crate) fn prepare_restart_audio(&self, graph: &mut Graph, queued: &[Msg]) {
        // Silent faulted callbacks advance transport without advancing clip progress.
        if !self.faulted {
            graph.keep_audio(&self.graph, queued);
        }
    }

    /// Restarts with `graph`, built for `sample_rate` in a new generation. Only
    /// [`crate::Controller::reconfigure`] calls this, with the audio callback stopped, so the
    /// old graph is freed on its thread. The transport keeps playing from the tick it reached.
    pub(crate) fn restart(
        &mut self,
        sample_rate: f32,
        mut graph: Box<Graph>,
    ) -> Option<crate::mixer::live::TransitionTicket> {
        self.mixer_meter.clear(&self.live.mixer_meter);
        self.live.insert_meter.clear();
        self.stream_generation = self.stream_generation.wrapping_add(1);
        self.transport.set_sample_rate(self.clock, sample_rate);
        self.metronome.set_sample_rate(sample_rate);
        // A pattern of a new length can arrive with the fresh graph (its swap was still queued,
        // or a faulted graph refused it): the place in the loop holds, as in `replace_graph`.
        if graph.playback_mode == crate::PlaybackMode::Pattern {
            self.transport.keep_position(
                self.clock,
                self.graph.pattern_length(),
                graph.pattern_length(),
            );
        } else {
            let len = graph.pattern_length();
            self.transport.keep_position(self.clock, len, len);
        }
        self.generation = graph.generation();
        let transition = self
            .graph
            .transition_ticket()
            .or_else(|| self.unsent.as_ref().and_then(Trash::transition_ticket));
        graph.inherit_preview(&mut self.graph);
        self.graph = graph;
        self.unsent = None;
        self.successful_blocks = 0;
        self.held_worker_frames = 0;
        self.faulted = false;
        // Leftover frames were rendered at the old rate.
        self.served = BLOCK;
        self.block_l.fill(0.0);
        self.block_r.fill(0.0);
        self.meter_release = meter_release(sample_rate);
        transition
    }

    /// Takes every queued message out in order while the caller owns the detached processor.
    /// Allocates, and the caller requeues or frees the messages on its thread.
    pub(crate) fn take_queued(&mut self) -> Vec<Msg> {
        self.graph.cancel_pending_main_fade();
        self.fade_recording_hold = None;
        let mut queued = Vec::with_capacity(self.commands.slots());
        while let Ok(msg) = self.commands.pop() {
            queued.push(msg);
        }
        queued
    }

    fn render_block(&mut self) {
        #[cfg(feature = "profiling")]
        let profile_start = self
            .profile
            .as_ref()
            .filter(|profile| profile.recording())
            .map(|_| Instant::now());
        let start = self.clock;
        let end = start + BLOCK as u64;
        // The output FIFO has served this whole block before requesting another one.
        let last = [self.block_l[BLOCK - 1], self.block_r[BLOCK - 1]];
        self.retry_trash();
        if self.faulted {
            self.retire_faulted_mix();
        }
        self.recover_mixer();
        let count = self.drain(start, end);
        let region = self.graph.song_loop;
        let signature = (
            self.transport.playing(),
            self.transport.revision(),
            region.map_or(0, |r| r.start_tick),
            self.graph.generation(),
            region.map_or(0, |r| r.end_tick),
            self.graph.playback_mode as u64,
            self.transport.shift(),
            self.graph.host_epoch,
        );
        let changed = self.host_last != Some(signature);
        if changed {
            self.host_revision = self.host_revision.wrapping_add(1);
            self.host_last = Some(signature);
        }
        let region = if self.graph.playback_mode == crate::PlaybackMode::Song {
            self.graph.song_loop.or(Some(crate::SongLoop {
                start_tick: 0,
                end_tick: 0,
            }))
        } else {
            None
        };
        let host = self.transport.host(
            start,
            self.stream_generation,
            self.host_revision,
            changed,
            region,
        );
        self.stage_clock.record(host);
        self.graph.set_host(host);
        let mut routed_block = false;
        if !self.faulted {
            let selection = self.live.insert_meter.selected(
                MeterGraph {
                    revision: self.graph.mix_revision(),
                    epoch: self.graph.epoch(),
                },
                start,
            );
            let mut insert = selection.map(|(_, target)| InsertCapture {
                target,
                peaks: None,
            });
            let Self {
                graph,
                block_l,
                block_r,
                events,
                transport,
                stage_clock,
                ..
            } = self;
            match catch_unwind(AssertUnwindSafe(|| {
                graph.automate(transport, start);
                graph.sequence(transport, start);
                graph.render_with_clock(
                    block_l,
                    block_r,
                    &events[..count],
                    insert.as_mut(),
                    Some(stage_clock.history()),
                )
            })) {
                Ok(_) if self.graph.worker_panicked => self.fault(),
                Ok((silenced, routed)) => {
                    routed_block = routed;
                    if let Some((stamp, _)) = selection {
                        let peaks = insert.filter(|_| routed).and_then(|capture| capture.peaks);
                        self.live.insert_meter.publish(stamp, end, peaks);
                    }
                    self.guard_hits = self.guard_hits.wrapping_add(silenced);
                    self.metronome.render(
                        &mut self.block_l,
                        &mut self.block_r,
                        &self.transport,
                        start,
                    );
                    if self.graph.worker_holds_mix() {
                        self.successful_blocks = 0;
                        self.held_worker_frames += BLOCK;
                        let rate = self.transport.sample_rate();
                        if self.held_worker_frames as f32 * 1000.0 >= rate * HELD_WORKER_TIMEOUT_MS
                        {
                            // The old generation still owns the kernel and its charge.
                            // The normal fault path retires it without touching those jobs.
                            self.fault();
                        } else {
                            self.lost_worker_blocks = self.lost_worker_blocks.wrapping_add(1);
                        }
                        self.fade_out_worker_loss(start, end, last);
                    } else {
                        let output_open =
                            self.worker_mute.is_none() || self.render_worker_recovery(start, end);
                        self.held_worker_frames = 0;
                        if output_open {
                            self.successful_blocks = self.successful_blocks.saturating_add(1);
                        }
                    }
                    self.collect_departed();
                }
                // Dropping the payload frees what the panic allocated: the one path that
                // touches the allocator, since unwinding itself allocates.
                Err(_payload) => self.fault(),
            }
        }
        self.retire_mix_transition();
        if self.faulted {
            self.block_l = [0.0; BLOCK];
            self.block_r = [0.0; BLOCK];
        }
        if let Some(mute) = &self.worker_mute {
            let silent_end = mute.fade_at.map_or(end, |at| end.min(at.saturating_add(1)));
            self.live.publish_worker_fault(
                mute.first_fault,
                silent_end.saturating_sub(mute.first_silent),
            );
            if mute
                .fade_at
                .is_some_and(|at| end >= at.saturating_add(BLOCK as u64))
            {
                self.worker_mute = None;
            }
        }
        // Before the next block's commands can change the tick-to-frame map: a sequencer that
        // re-seeks there starts from the first tick this block did not cover.
        self.transport.mark_covered(end);
        if self.graph.playback_mode == crate::PlaybackMode::Song
            && self.graph.song_loop.is_none()
            && self.transport.playing()
            && !self.graph.audio_active()
            && end
                >= self
                    .transport
                    .frame_of(self.graph.song().end_tick as f64)
                    .max(self.transport.song_frame_of(
                        self.graph.song().end_frame_at(self.transport.sample_rate()),
                    ))
        {
            self.transport.finish(end, self.graph.song().end_tick);
        }
        self.update_meter();
        self.clock = end;
        self.served = 0;
        self.live
            .publish_recovery(self.faults, self.successful_blocks);
        let tone = !self.faulted && self.graph.tone_on();
        self.publish_live(tone);
        #[cfg(target_os = "macos")]
        if let Some(status) = self.graph.worker_workgroup() {
            self.live.publish_worker_workgroup(status);
        }
        if let Some(kernel) = self.graph.mixer_kernel().filter(|_| routed_block) {
            self.mixer_meter.observe(
                &self.live.mixer_meter,
                MeterGraph {
                    revision: self.graph.mix_revision(),
                    epoch: self.graph.epoch(),
                },
                start,
                |id| kernel.post_fader_peaks(id, BLOCK),
            );
        } else {
            self.mixer_meter.clear(&self.live.mixer_meter);
        }
        // At most one fixed-size capture per 1024 rendered frames; no work when unleased.
        if self.clock.is_multiple_of(crate::automation_meter::INTERVAL) {
            let target = self.live.automation.selected(self.clock);
            if target != 0
                && !self.faulted
                && self.transport.playing()
                && self.graph.playback_mode == crate::PlaybackMode::Song
            {
                self.graph.capture_automation(
                    target,
                    &self.live.automation,
                    self.clock,
                    self.applied_seek_id,
                );
            }
            let instance = self.live.synth.selected(self.clock);
            let meter = if instance != 0 && !self.faulted {
                self.graph.synth_meter(instance).map(|mut meter| {
                    meter.frames = self.clock;
                    meter
                })
            } else {
                None
            };
            self.live.synth.publish(meter.as_ref());
        }
        self.live.publish_transport(
            self.transport.playing(),
            self.graph.position(self.transport.position_ticks(start)),
            self.applied_seek_id,
        );
        #[cfg(feature = "profiling")]
        if let (Some(profile), Some(start)) = (&mut self.profile, profile_start) {
            profile.block(start, self.transport.sample_rate());
        }
    }

    /// Applies, in queue order, the commands due before `end` (the block covers `start..end`).
    /// Notes become events at their frame's offset in the block (never before an earlier
    /// note): synth notes in `events`, channel notes in their channel's buffer. Every other
    /// command applies now, at the block start. Returns the synth's event count.
    fn drain(&mut self, start: u64, end: u64) -> usize {
        self.drain_commands(start, end, false)
    }

    fn drain_commands(&mut self, start: u64, end: u64, detached: bool) -> usize {
        if detached {
            self.graph.cancel_pending_main_fade();
            self.fade_recording_hold = None;
        }
        // First: no event recorded in this block may go ahead of a waiting barrier.
        self.recorder.flush_mark();
        let mut count = 0;
        let mut last_offset = 0;
        let mut remaps = crate::song::RemapBudget::default();
        // Bounded: a producer that keeps pushing cannot hold the audio thread here.
        for _ in 0..if detached { 1 } else { QUEUE_CAPACITY } {
            let Ok(next) = self.commands.peek() else {
                self.fade_recording_hold = None;
                break;
            };
            let wait = match next {
                // Not due yet, and nothing behind it may overtake it.
                Msg::Command { due, .. } if *due >= end => true,
                Msg::Command {
                    cmd: Command::Note { .. },
                    ..
                } => count == MAX_EVENTS,
                // A full channel drops a note-on, but a note-off must not be lost.
                Msg::Command {
                    cmd:
                        Command::ChannelNote {
                            channel, on: false, ..
                        },
                    ..
                } => !self.faulted && self.graph.channel_events_full(*channel),
                Msg::Command {
                    cmd: Command::AllSoundOff | Command::SetTrackGain(_),
                    ..
                } => !self.faulted && self.graph.worker_holds_mix(),
                Msg::Command { .. } => false,
                Msg::SetMix(install) => {
                    self.unsent.is_some()
                        || (!self.faulted && self.graph.mix_waits_for_worker(install))
                }
                Msg::Sources(transaction) => {
                    self.unsent.is_some()
                        || (!self.faulted && self.graph.sources_wait_for_worker(transaction))
                }
                Msg::SamplerPreview(player) => {
                    self.unsent.is_some() || (!self.faulted && self.graph.preview_waits(player))
                }
                // New/Open must finish the old release on its own mixer.
                Msg::ReplaceGraph(_) => {
                    self.unsent.is_some() || (!self.faulted && self.graph.preview_releasing())
                }
                // What it replaces or removes needs a free spot to go to.
                other => other.makes_trash() && self.unsent.is_some(),
            };
            if wait && !detached {
                break;
            }
            if !detached && !self.faulted {
                let mix = match next {
                    Msg::SetMix(install) => Some(install.as_ref()),
                    Msg::Sources(t)
                        if t.timeline.is_none()
                            && t.removes.is_empty()
                            && t.adds.is_empty()
                            && self.graph.sources_admissible(t) =>
                    {
                        Some(&t.mix)
                    }
                    _ => None,
                };
                if let Some(install) = mix {
                    if self.graph.wait_for_main_fade(install, start) {
                        if self
                            .fade_recording_hold
                            .as_ref()
                            .is_none_or(|hold| hold.resumes_at.is_some())
                        {
                            self.fade_recording_hold = Some(FadeRecordingHold {
                                floor: start + u64::from(last_offset),
                                resumes_at: None,
                            });
                        }
                        break;
                    }
                } else {
                    self.graph.cancel_pending_main_fade();
                }
            }
            let Ok(msg) = self.commands.pop() else {
                break;
            };
            if let Some(hold) = &mut self.fade_recording_hold {
                hold.resumes_at.get_or_insert(start);
                if let Msg::Command { due, .. } = &msg {
                    // A timed command also keeps later notes out of earlier blocks.
                    hold.floor = hold.floor.max(*due / BLOCK as u64 * BLOCK as u64);
                }
            }
            // Exhaustion supersedes starts accepted before its transaction. A later
            // explicit start stays queued because settlement stops at RecoveryStop.
            if detached
                && matches!(
                    msg,
                    Msg::Command {
                        cmd: Command::Play
                            | Command::PlayLoops { .. }
                            | Command::SetRecording { on: true },
                        ..
                    }
                )
            {
                continue;
            }
            // `due < end`, so the offset is below BLOCK.
            let mut offset = |due: u64| {
                let offset = (due.saturating_sub(start) as u32).max(last_offset);
                last_offset = offset;
                offset
            };
            match msg {
                Msg::ReplaceGraph(graph) => self.replace_graph(graph, start),
                Msg::RecordMark(id) => self.recorder.mark(id),
                Msg::RecoveryStop(id) => {
                    self.recorder.mark(id);
                    self.completed_recovery_stop = Some(id);
                }
                Msg::AddChannel(node) => {
                    let refused = if self.faulted {
                        Some(node)
                    } else {
                        self.graph.add_channel(node)
                    };
                    if let Some(node) = refused {
                        self.discard(Trash::Channel(node));
                    }
                }
                // A removed channel fades out first: `collect_departed` hands it back after.
                Msg::RemoveChannel(id) => {
                    if !self.faulted {
                        self.graph.remove_channel(id);
                    }
                }
                Msg::SamplerPreview(player) => {
                    let old = if self.faulted {
                        player.ticket.finish();
                        Some(player)
                    } else {
                        self.graph.start_preview(player)
                    };
                    if let Some(old) = old {
                        self.discard(Trash::SamplerPreview(old));
                    }
                }
                Msg::PublishSampler(mut update) => {
                    if !self.faulted {
                        self.graph.publish_sampler(&mut update);
                    }
                    self.discard(Trash::SamplerUpdate(update));
                }
                Msg::SetSample { channel, sample } => {
                    let leaving = if self.faulted {
                        sample
                    } else {
                        self.graph.set_channel_sample(channel, sample)
                    };
                    if let Some(sample) = leaving {
                        self.discard(Trash::Sample(sample));
                    }
                }
                Msg::TimelineRebuilt {
                    bpm,
                    mode,
                    region,
                    mode_changed,
                    loop_changed,
                } => {
                    if !self.faulted || detached {
                        self.timeline_transport(
                            start,
                            bpm,
                            mode,
                            region,
                            mode_changed,
                            loop_changed,
                        );
                    }
                }
                Msg::Timeline(mut install) => {
                    let update = &mut install.update;
                    // Even a faulted graph must replay accepted transport chronology when
                    // detached. A healthy graph first checks room before swapping the timeline.
                    let apply = !self.faulted
                        && self
                            .graph
                            .has_fade_room(usize::from(update.remove_channel.is_some()));
                    if apply {
                        self.swap_timeline(start, update, &install.notes, &mut remaps);
                        if let Some(id) = update.remove_channel {
                            self.graph.remove_channel(id);
                        }
                    }
                    if apply || (self.faulted && detached) {
                        self.timeline_transport(
                            start,
                            update.bpm,
                            update.mode,
                            update.region,
                            install.mode_changed,
                            install.loop_changed,
                        );
                    }
                    self.discard(Trash::Timeline(install));
                }
                Msg::Sources(mut t) => {
                    let fade_room = self.faulted || self.graph.has_fade_room(t.removes.len());
                    if !self.faulted
                        && fade_room
                        && self.graph.sources_admissible(&t)
                        && !self.graph.worker_holds_mix()
                    {
                        // One boundary: sources, timeline, then the mix that names them.
                        self.graph.apply_sources(&mut t);
                        if let Some(install) = &mut t.timeline {
                            let update = &mut install.update;
                            self.swap_timeline(start, update, &install.notes, &mut remaps);
                            self.timeline_transport(
                                start,
                                update.bpm,
                                update.mode,
                                update.region,
                                install.mode_changed,
                                install.loop_changed,
                            );
                        }
                        self.graph.apply_transaction_mix(&mut t, start);
                        self.held_worker_frames = 0;
                        t.applied = true;
                    } else if detached
                        && fade_room
                        && let Some(install) = &t.timeline
                    {
                        // As for a timeline: a faulted graph keeps accepted transport order.
                        let update = &install.update;
                        let (bpm, mode, region) = (update.bpm, update.mode, update.region);
                        let (m, l) = (install.mode_changed, install.loop_changed);
                        self.timeline_transport(start, bpm, mode, region, m, l);
                    }
                    self.discard(Trash::Sources(t));
                }
                Msg::SetMix(mut install) => {
                    if !self.faulted {
                        self.graph.install_mix(&mut install, start);
                        if install.installed_at.is_some() {
                            self.held_worker_frames = 0;
                        }
                    }
                    self.discard(Trash::Mix(install));
                }
                Msg::SetSong(mut song, notes) => {
                    if !self.faulted {
                        self.graph.swap_song(&mut song, &notes, &mut remaps);
                    }
                    self.discard(Trash::Song(song, notes));
                }
                Msg::SetPattern(mut pattern) => {
                    if !self.faulted {
                        let new_len = pattern.length;
                        self.graph.swap_pattern(&mut pattern);
                        // A new length keeps the place in the loop (no jump, no lost notes).
                        if self.graph.playback_mode == crate::PlaybackMode::Pattern {
                            self.transport.keep_position(start, pattern.length, new_len);
                        } else {
                            self.transport.keep_position(start, new_len, new_len);
                        }
                    }
                    self.discard(Trash::Pattern(pattern));
                }
                Msg::Command {
                    due,
                    posted,
                    cmd,
                    mode_changed,
                    seek_id,
                } => match cmd {
                    Command::Note {
                        key,
                        velocity,
                        on,
                        id,
                    } => {
                        if !self.faulted && !detached {
                            let offset = offset(due);
                            if let Some(hold) = &mut self.fade_recording_hold {
                                hold.note_at(posted, due, start + u64::from(offset));
                            }
                            self.events[count] = NoteEvent {
                                offset,
                                key,
                                velocity,
                                on,
                                slide: false,
                                id: id.0,
                            };
                            count += 1;
                        }
                    }
                    Command::ChannelNote {
                        channel,
                        key,
                        velocity,
                        on,
                        id,
                    } => {
                        if !self.faulted && !detached {
                            let event = NoteEvent {
                                offset: offset(due),
                                key,
                                velocity,
                                on,
                                slide: false,
                                id: id.0,
                            };
                            // A note-on a full channel drops is never heard, and its note-off,
                            // naming a note the instrument never started, ends nothing.
                            let played = start + u64::from(event.offset);
                            let at = self
                                .fade_recording_hold
                                .as_mut()
                                .map_or(played, |hold| hold.note_at(posted, due, played));
                            if self.graph.channel_note(channel, event) {
                                let note = (channel, key, velocity, on, id);
                                if self.graph.playback_mode == crate::PlaybackMode::Pattern {
                                    self.recorder.note(&self.transport, at, &self.live, note);
                                }
                            }
                        }
                    }
                    Command::SetTrackGain(gain) => {
                        self.with_graph(|g| g.set_track_gain(gain));
                    }
                    Command::SetChannelMix { channel, mix } => {
                        self.with_graph(|g| g.set_channel_mix(channel, mix));
                    }
                    Command::SetSamplerTrim {
                        channel,
                        instance,
                        params,
                    } => {
                        self.with_graph(|g| g.set_sampler_trim(channel, instance, &params));
                    }
                    Command::SetSamplerParam {
                        channel,
                        index,
                        value,
                    } => {
                        self.with_graph(|g| g.set_sampler_param(channel, index, value));
                    }
                    Command::SetChannelParam {
                        channel,
                        index,
                        value,
                    } => {
                        self.with_graph(|g| g.set_channel_param(channel, index, value));
                    }
                    Command::SetChoke { channel, group } => {
                        self.with_graph(|g| g.set_choke(channel, group));
                    }
                    Command::Seek { tick } => {
                        self.live.automation.clear();
                        self.with_graph(Graph::transport_stopped);
                        self.transport.seek(start, tick);
                        if let Some(id) = seek_id {
                            self.applied_seek_id = id.get();
                        }
                    }
                    Command::SetPlaybackMode { mode } => {
                        if mode_changed {
                            self.recorder.set(false, &self.transport, start, &self.live);
                            self.stop(start);
                            let len = self.graph.pattern_length();
                            self.transport.keep_position(start, len, len);
                        }
                        // Rebuild starts at the final mirrored mode; replay even an accepted
                        // no-op in queue order, without introducing transition effects.
                        self.with_graph(|g| g.playback_mode = mode);
                    }
                    Command::SetSongLoop { region } => {
                        self.live.automation.clear();
                        let tick = self.graph.position(self.transport.position_ticks(start));
                        let tick =
                            region.map_or(tick, |r| tick.clamp(r.start_tick, r.end_tick - 1));
                        if self.graph.playback_mode == crate::PlaybackMode::Song {
                            self.with_graph(Graph::transport_stopped);
                            self.transport.seek(start, tick);
                        }
                        self.with_graph(|g| {
                            g.song_loop = region;
                            g.reset_audio();
                        });
                    }
                    Command::Play => {
                        if !self.transport.playing() {
                            self.play(start, None);
                        }
                    }
                    Command::PlayLoops { loops } => self.play(start, Some(loops)),
                    Command::Stop => {
                        if let Some(p) = &self.graph.preview {
                            p.ticket.finish();
                        }
                        self.stop(start)
                    }
                    Command::SetTempo { bpm } => self.transport.set_bpm(start, bpm),
                    Command::AllSoundOff => {
                        if let Some(p) = &self.graph.preview {
                            p.ticket.finish();
                        }
                        self.stop(start);
                        self.live.insert_meter.clear();
                        self.with_graph(Graph::all_sound_off);
                    }
                    Command::SetRecording { on } => {
                        self.recorder.set(on, &self.transport, start, &self.live);
                    }
                    Command::SetMetronome { on } => self.metronome.set_on(on),
                    Command::SetTimeSignature { beats, unit } => {
                        self.metronome.set_time_signature(beats, unit);
                    }
                    Command::TestTone { on, hz, gain_db } => {
                        self.with_graph(|g| g.set_tone(on, hz, gain_db));
                    }
                    Command::SetSynthParam { index, value } => {
                        self.with_graph(|g| g.set_synth_param(index, value));
                    }
                    #[cfg(feature = "test-hooks")]
                    Command::InjectNaN => self.with_graph(Graph::inject_nan),
                    #[cfg(feature = "test-hooks")]
                    Command::InjectPanic => self.with_graph(Graph::inject_panic),
                },
            }
        }
        count
    }

    /// Plays from tick 0 at frame `at` (a block start). While playing, the notes sounding are
    /// released first, and a take recording ends.
    fn play(&mut self, at: u64, loops: Option<u32>) {
        if self.transport.playing() {
            self.recorder.end(&self.transport, at, &self.live);
        }
        // A finish can leave a block-boundary release pending: force it before re-anchoring.
        self.with_graph(Graph::transport_stopped);
        let cursor = self.transport.position_ticks(at);
        self.live.automation.clear();
        self.transport.start(at, loops);
        if self.graph.playback_mode == crate::PlaybackMode::Song {
            let cursor = self.graph.song_loop.map_or_else(
                || {
                    if cursor < self.graph.song().end_tick {
                        cursor
                    } else {
                        0
                    }
                },
                |r| cursor.clamp(r.start_tick, r.end_tick - 1),
            );
            self.transport.seek(at, cursor);
        }
        self.with_graph(Graph::transport_started);
    }

    /// Stops and rewinds at frame `at` (a block start); the sequenced notes sounding are
    /// released there, and a take recording ends there.
    fn stop(&mut self, at: u64) {
        self.recorder.end(&self.transport, at, &self.live);
        self.metronome.release();
        self.live.automation.clear();
        self.transport.stop();
        self.with_graph(Graph::transport_stopped);
    }

    /// Hands the removed channels whose fade ended to the trash queue, while it has room (one
    /// more is parked when it is full; the rest wait in the graph, silent).
    fn collect_departed(&mut self) {
        // The faded head needs the parked trash slot at its scheduled boundary.
        if self.graph.has_pending_main_fade() {
            return;
        }
        while self.unsent.is_none() {
            let Some(node) = self.graph.take_departed() else {
                break;
            };
            // No later block can render this instance to finish its release.
            // Retire through the normal trash path, even if the ID was reused.
            for player in [&mut self.graph.preview, &mut self.graph.outgoing]
                .into_iter()
                .flatten()
            {
                if player.ticket.instance == node.instance {
                    player.abort();
                }
            }
            self.discard(Trash::Channel(node));
        }
        if self.unsent.is_none() && self.graph.outgoing.as_ref().is_some_and(|p| p.silent()) {
            let old = self.graph.outgoing.take().unwrap();
            self.discard(Trash::SamplerPreview(old));
        }
        if self.unsent.is_none()
            && let Some(p) = &mut self.graph.preview
        {
            if p.silent() {
                let old = self.graph.preview.take().unwrap();
                self.discard(Trash::SamplerPreview(old));
            } else if let Some(old) = p.retired() {
                self.discard(Trash::PreviewPass(old));
            }
        }
        // One deferred release per block bounds scanning even after many swaps.
        if self.unsent.is_none()
            && let Some(old) = self.graph.take_retired_revision()
        {
            self.discard(Trash::SamplerRevision(old));
        }
    }

    fn timeline_transport(
        &mut self,
        start: u64,
        bpm: f32,
        mode: crate::PlaybackMode,
        region: Option<crate::SongLoop>,
        mode_changed: bool,
        loop_changed: bool,
    ) {
        // Re-anchoring an unchanged tempo at a fractional tick can move a
        // booked Song release by one frame through rounding.
        if mode != crate::PlaybackMode::Song || self.transport.bpm() != bpm {
            self.transport.set_bpm(start, bpm);
        }
        if mode_changed {
            self.recorder.set(false, &self.transport, start, &self.live);
            self.stop(start);
        }
        // Rebuild starts at the final mirrored mode. Restore this message's mode in
        // queue order without inventing a transition before its accepted barrier.
        self.graph.playback_mode = mode;
        if loop_changed || self.graph.song_loop != region {
            let tick = self.graph.position(self.transport.position_ticks(start));
            self.with_graph(Graph::transport_stopped);
            self.transport.seek(
                start,
                region.map_or(tick, |r| tick.clamp(r.start_tick, r.end_tick - 1)),
            );
            self.graph.song_loop = region;
            self.with_graph(Graph::reset_audio);
        }
    }

    /// Swaps a timeline's pattern and song into the graph (the update then holds the old
    /// ones), keeping the place in the loop. Graph setters preserve same-bank audio.
    fn swap_timeline(
        &mut self,
        start: u64,
        update: &mut crate::command::TimelineUpdate,
        notes: &crate::song::NoteRemap,
        remaps: &mut crate::song::RemapBudget,
    ) {
        let old_len = self.graph.pattern_length();
        let new_len = update.pattern.length;
        self.graph.swap_pattern(&mut update.pattern);
        self.graph.swap_song(&mut update.song, notes, remaps);
        if self.graph.playback_mode == crate::PlaybackMode::Pattern {
            self.transport.keep_position(start, old_len, new_len);
        } else {
            self.transport.keep_position(start, new_len, new_len);
        }
    }

    /// Runs `f` on the graph unless it is faulted, catching a panic like a render does.
    fn with_graph(&mut self, f: impl FnOnce(&mut Graph)) {
        if self.faulted {
            return;
        }
        let graph: &mut Graph = &mut self.graph;
        if catch_unwind(AssertUnwindSafe(|| f(graph))).is_err() {
            self.fault();
        }
    }

    pub(crate) fn flush_recording_boundaries(&mut self) {
        self.recorder.flush_mark();
    }

    pub(crate) fn recovery_stop_completed(&self, mark: u32) -> bool {
        self.completed_recovery_stop == Some(mark)
    }

    /// Consume one accepted prefix message without rendering or advancing the clock.
    /// The controller drains retirement between calls, so the parked trash slot is free.
    pub(crate) fn recovery_prefix_step(&mut self) -> bool {
        let before = self.commands.slots();
        self.retry_trash();
        self.recover_mixer();
        self.drain_commands(self.clock, self.clock + BLOCK as u64, true);
        self.live.publish_transport(
            self.transport.playing(),
            self.graph
                .position(self.transport.position_ticks(self.clock)),
            self.applied_seek_id,
        );
        self.commands.slots() < before
    }

    #[cfg(test)]
    pub(crate) fn finish_recovery_stop(&mut self, mark: u32) {
        self.stop(self.clock);
        self.recorder
            .set(false, &self.transport, self.clock, &self.live);
        self.recorder.mark(mark);
        self.completed_recovery_stop = Some(mark);
        // Rebuilding may fail while the callback remains detached.
        self.live.publish_transport(
            self.transport.playing(),
            self.graph
                .position(self.transport.position_ticks(self.clock)),
            self.applied_seek_id,
        );
    }

    pub(crate) fn stop_after_failed_rebuild(&mut self) {
        self.fault();
        self.live.publish_recovery(self.faults, 0);
        self.publish_live(false);
        self.served = BLOCK;
        self.block_l.fill(0.0);
        self.block_r.fill(0.0);
    }

    fn publish_live(&self, tone: bool) {
        self.live.publish(
            self.meter,
            tone,
            self.clock,
            self.faults.wrapping_add(self.lost_worker_blocks),
            self.guard_hits,
        );
    }

    fn fade_out_worker_loss(&mut self, start: u64, end: u64, last: [f32; 2]) {
        let silence_is_continuing = self
            .worker_mute
            .as_ref()
            .is_some_and(|mute| mute.fade_at.is_none_or(|at| start <= at.saturating_add(1)));
        if !silence_is_continuing {
            self.worker_mute = Some(WorkerMute {
                first_fault: self.faults.wrapping_add(self.lost_worker_blocks),
                first_silent: end - 1,
                fade_at: None,
                route: (0, 0, 0),
            });
        }
        self.worker_mute.as_mut().unwrap().fade_at = None;
        for (frame, (l, r)) in self.block_l.iter_mut().zip(&mut self.block_r).enumerate() {
            let gain = (BLOCK - 1 - frame) as f32 / (BLOCK - 1) as f32;
            *l = last[0] * gain;
            *r = last[1] * gain;
        }
    }

    fn render_worker_recovery(&mut self, start: u64, end: u64) -> bool {
        let mute = self.worker_mute.as_mut().unwrap();
        let route = (
            self.stream_generation,
            self.graph.epoch(),
            self.graph.mix_revision(),
        );
        if mute
            .fade_at
            .is_none_or(|at| start <= at && mute.route != route)
        {
            // Read the admitted route after the command drain. While silent, an install
            // can replace or adopt a different set of histories, including an outgoing mix.
            mute.fade_at = Some(start.saturating_add(self.graph.mixer_history_frames()));
            mute.route = route;
        }
        let fade_at = mute.fade_at.unwrap();
        if fade_at >= end {
            self.block_l.fill(0.0);
            self.block_r.fill(0.0);
            return false;
        }
        for (frame, (l, r)) in self.block_l.iter_mut().zip(&mut self.block_r).enumerate() {
            let at = start + frame as u64;
            if at < fade_at {
                *l = 0.0;
                *r = 0.0;
            } else {
                let gain = (at - fade_at).min((BLOCK - 1) as u64) as f32 / (BLOCK - 1) as f32;
                *l *= gain;
                *r *= gain;
            }
        }
        fade_at < end - 1
    }

    fn recover_mixer(&mut self) {
        if !self.faulted {
            self.graph.recover_workers(self.clock);
            if self.graph.worker_panicked {
                self.fault();
            }
        }
    }

    fn fault(&mut self) {
        self.fade_recording_hold = None;
        if let Some(mute) = &mut self.worker_mute {
            if mute
                .fade_at
                .is_none_or(|at| self.clock <= at.saturating_add(1))
            {
                mute.fade_at = None;
            } else {
                self.worker_mute = None;
            }
        }
        self.graph.stop_mix_transition();
        self.mixer_meter.clear(&self.live.mixer_meter);
        self.live.insert_meter.clear();
        self.live.automation.clear();
        self.successful_blocks = 0;
        self.held_worker_frames = 0;
        self.faulted = true;
        self.faults = self.faults.wrapping_add(1);
    }

    /// Swaps in a fresh graph, unless it is from an earlier generation: a restart queued
    /// before `reconfigure` arrives after the fresh graph it made, and must not replace it
    /// (cutting held voices, or bringing back the old rate).
    fn replace_graph(&mut self, mut graph: Box<Graph>, at: u64) {
        self.host_last = None;
        let leaving =
            if graph.generation() == self.generation && self.graph.hand_workers_to(&mut graph) {
                self.mixer_meter.clear(&self.live.mixer_meter);
                self.live.insert_meter.clear();
                self.live.automation.clear();
                self.successful_blocks = 0;
                self.held_worker_frames = 0;
                let new_len = graph.pattern_length();
                if !self.faulted {
                    graph.keep_audio(&self.graph, &[]);
                }
                self.faulted = false;
                graph.inherit_preview(&mut self.graph);
                let leaving = std::mem::replace(&mut self.graph, graph);
                // A pattern swap a faulted graph refused arrives with the fresh graph.
                if self.graph.playback_mode == crate::PlaybackMode::Pattern {
                    self.transport
                        .keep_position(at, leaving.pattern_length(), new_len);
                } else {
                    self.transport.keep_position(at, new_len, new_len);
                    self.recorder.set(false, &self.transport, at, &self.live);
                }
                leaving
            } else {
                graph
            };
        self.discard(Trash::Graph(leaving));
    }

    /// Hands an item back to the controller, or parks it in `unsent` (free, as `drain`
    /// checked) while the trash queue is full. Never frees it here.
    fn discard(&mut self, item: Trash) {
        if let Err(PushError::Full(item)) = self.trash.push(item) {
            debug_assert!(self.unsent.is_none());
            self.unsent = Some(item);
        }
    }

    /// A detached processor may never get another callback to return these payloads.
    /// The controller empties trash first and exclusively owns the processor here.
    pub(crate) fn return_detached_trash(&mut self) {
        self.retry_trash();
        if self.faulted {
            drop(self.graph.take_faulted_mix());
        }
        self.retire_mix_transition();
    }

    /// Stop and free an exact active owner when the processor stays parked.
    pub(crate) fn reclaim_parked_mix_transition(
        &mut self,
        ticket: crate::mixer::live::TransitionTicket,
    ) -> bool {
        if self.graph.transition_ticket() != Some(ticket) {
            return false;
        }
        self.graph.stop_mix_transition();
        drop(self.graph.take_finished_transition());
        true
    }

    fn retire_mix_transition(&mut self) {
        if self.unsent.is_none()
            && let Some(owner) = self.graph.take_finished_transition()
        {
            self.discard(Trash::MixTransition(owner));
        }
    }

    // The faulted graph is already silent. Return its mixer to make room for a rebuild
    // under the shared limit. As with installs, a parked return is still charged.
    fn retire_faulted_mix(&mut self) {
        if self.unsent.is_none()
            && let Some(mix) = self.graph.take_faulted_mix()
        {
            self.discard(Trash::FaultedMix(mix));
        }
    }

    fn retry_trash(&mut self) {
        if let Some(old) = self.unsent.take()
            && let Err(PushError::Full(old)) = self.trash.push(old)
        {
            self.unsent = Some(old);
        }
    }

    /// Instant attack, exponential release, once per block.
    fn update_meter(&mut self) {
        for (meter, block) in self.meter.iter_mut().zip([&self.block_l, &self.block_r]) {
            let peak = block.iter().fold(0.0f32, |m, x| m.max(x.abs()));
            let held = *meter * self.meter_release;
            *meter = if peak >= held {
                peak
            } else if held < METER_FLOOR {
                0.0
            } else {
                held
            };
        }
    }
}

/// Per-block meter decay factor for `sample_rate`.
fn meter_release(sample_rate: f32) -> f32 {
    libm::expf(-(BLOCK as f32) / (METER_RELEASE_SECONDS * sample_rate))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channel::{CHANNEL_EVENTS, ChannelNode};
    use crate::command::NoteId;
    use crate::graph::ramp_len;
    use crate::state::{ChannelId, ChannelMix, ChannelSetup, PatternData};
    use grooviq_dsp::sampler::SampleBuf;

    const SR: f32 = 48_000.0;

    /// A processor with a one-slot trash queue, and the raw ends of both queues.
    fn processor() -> (AudioProcessor, Producer<Msg>, Consumer<Trash>) {
        let (commands, commands_rx) = rtrb::RingBuffer::new(QUEUE_CAPACITY);
        let (trash_tx, trash) = rtrb::RingBuffer::new(1);
        let graph = Box::new(Graph::new(SR, 0));
        let live = Arc::new(LiveShared::default());
        let (recorded, _) = rtrb::RingBuffer::new(1);
        let queues = (commands_rx, trash_tx, recorded);
        let clock = LiveClock::prepare(&mut Default::default()).unwrap();
        let p = AudioProcessor::new(SR, (140.0, (4, 4)), graph, queues, live, clock);
        (p, commands, trash)
    }

    #[test]
    fn faulted_load_does_not_carry_a_preview_to_a_reused_channel_number() {
        use crate::{EngineConfig, EngineState, SamplerPreview, engine_with};

        let id = ChannelId(1);
        let state = EngineState {
            channels: vec![ChannelSetup::sampler(
                id,
                Some(Arc::new(SampleBuf {
                    rate: SR,
                    l: vec![0.25; 1024],
                    r: vec![0.25; 1024],
                })),
                vec![],
                Default::default(),
            )],
            ..Default::default()
        };
        let (mut c, mut p) = engine_with(EngineConfig { sample_rate: SR }, state.clone());
        let instance = c.channel_instance(id).unwrap();
        c.begin_sampler_preview(id, instance, SamplerPreview::Original, true)
            .unwrap();
        let mut block = [0.; BLOCK * 2];
        p.process(&mut block, 2);
        assert!(block.iter().any(|&v| v != 0.));
        p.faulted = true;
        c.load_state(state).unwrap();
        assert_ne!(c.channel_instance(id), Some(instance));
        p.process(&mut block, 2);
        assert!(!p.faulted);
        c.load_state(EngineState::default()).unwrap();
        c.send(Command::Play).unwrap();
        p.process(&mut [0.; 12 * BLOCK * 2], 2);
        assert!(c.commands_drained());
        assert!(c.live().playing);
    }

    #[test]
    fn a_full_trash_queue_parks_the_old_graph_until_there_is_room() {
        let (mut p, mut commands, mut trash) = processor();
        for _ in 0..3 {
            let msg = Msg::ReplaceGraph(Box::new(Graph::new(SR, 0)));
            assert!(commands.push(msg).is_ok());
        }
        let mut buf = [0.0; BLOCK * 2];
        p.process(&mut buf, 2);
        // First swap: the old graph fills the trash queue. Second: its old graph is parked.
        // Third: no spot left, so it waits in the command queue.
        assert_eq!(trash.slots(), 1);
        assert!(p.unsent.is_some());
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 1);

        // The controller frees one: the parked graph moves into the trash queue, the third
        // swap happens and its old graph is parked in turn.
        assert!(trash.pop().is_ok());
        p.process(&mut buf, 2);
        assert_eq!(trash.slots(), 1);
        assert!(p.unsent.is_some());
        assert_eq!(commands.slots(), QUEUE_CAPACITY);

        assert!(trash.pop().is_ok());
        p.process(&mut buf, 2);
        assert_eq!(trash.slots(), 1);
        assert!(p.unsent.is_none());
    }

    #[test]
    fn timeline_bundles_park_and_resume_without_partial_publication() {
        let (mut p, mut commands, mut trash) = processor();
        for n in [10, 20, 30] {
            let update = crate::TimelineUpdate {
                pattern: Box::new(PatternData {
                    length: n,
                    notes: vec![],
                }),
                song: Box::new(crate::SongData {
                    end_tick: n as u64,
                    ..Default::default()
                }),
                bpm: 100.0 + n as f32,
                mode: crate::PlaybackMode::Pattern,
                region: None,
                remove_channel: None,
            };
            assert!(
                commands
                    .push(Msg::Timeline(Box::new(crate::command::TimelineInstall {
                        update,
                        notes: Default::default(),
                        mode_changed: false,
                        loop_changed: false
                    })))
                    .is_ok()
            );
        }
        p.process(&mut [0.0; BLOCK * 2], 2);
        assert_eq!(p.graph.pattern().length, 20);
        assert_eq!(p.graph.song().end_tick, 20);
        assert!(matches!(p.unsent, Some(Trash::Timeline(_))));
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 1);
        assert!(matches!(trash.pop(), Ok(Trash::Timeline(_))));
        p.process(&mut [0.0; BLOCK * 2], 2);
        assert_eq!(p.graph.pattern().length, 30);
        assert_eq!(p.graph.song().end_tick, 30);
        assert!(matches!(trash.pop(), Ok(Trash::Timeline(_))));
        p.process(&mut [0.0; BLOCK * 2], 2);
        assert!(matches!(trash.pop(), Ok(Trash::Timeline(_))));
    }

    fn sample() -> Arc<SampleBuf> {
        Arc::new(SampleBuf {
            rate: SR,
            l: vec![0.5; 4_800],
            r: vec![0.5; 4_800],
        })
    }

    fn node(id: u32) -> Box<ChannelNode> {
        let setup = ChannelSetup::sampler(
            ChannelId(id),
            Some(sample()),
            Vec::new(),
            ChannelMix::default(),
        )
        .checked()
        .unwrap();
        Box::new(ChannelNode::new(SR, ramp_len(SR), &setup, false))
    }

    fn cmd(cmd: Command) -> Msg {
        Msg::Command {
            due: 0,
            posted: 0,
            cmd,
            mode_changed: matches!(cmd, Command::SetPlaybackMode { .. }),
            seek_id: None,
        }
    }

    #[test]
    fn stale_and_faulted_publications_return_the_entire_update() {
        use grooviq_dsp::sampler::{KeyMode, Region, RegionBank, SPEC};
        let (mut p, mut commands, mut trash) = processor();
        let mut channel = node(1);
        channel.instance = 10;
        assert!(commands.push(Msg::AddChannel(channel)).is_ok());
        p.process(&mut [0.; BLOCK * 2], 2);
        for instance in [9, 10] {
            if instance == 10 {
                p.fault();
            }
            let audio = sample();
            let bank = Arc::new(
                RegionBank::new(
                    audio.clone(),
                    &[Region::new(0, 60, 0..audio.len())],
                    KeyMode::Whole,
                )
                .unwrap(),
            );
            let update = crate::command::SamplerUpdate {
                preview: None,
                channel: ChannelId(1),
                instance,
                replace: true,
                sample: Some(audio.clone()),
                bank: Some(bank.clone()),
                changes: [None; SPEC.len()],
            };
            assert!(commands.push(Msg::PublishSampler(Box::new(update))).is_ok());
            p.process(&mut [0.; BLOCK * 2], 2);
            let Ok(Trash::SamplerUpdate(returned)) = trash.pop() else {
                panic!("missing sampler return")
            };
            assert!(Arc::ptr_eq(returned.sample.as_ref().unwrap(), &audio));
            assert!(Arc::ptr_eq(returned.bank.as_ref().unwrap(), &bank));
        }
    }

    #[test]
    fn every_message_that_makes_trash_waits_while_an_item_is_parked() {
        let (mut p, mut commands, mut trash) = processor();
        let pattern = |length| {
            Box::new(PatternData {
                length,
                notes: Vec::new(),
            })
        };
        let publish = || {
            Msg::PublishSampler(Box::new(crate::command::SamplerUpdate {
                preview: None,
                channel: ChannelId(1),
                instance: 0,
                replace: true,
                sample: Some(sample()),
                bank: None,
                changes: [None; grooviq_dsp::sampler::SPEC.len()],
            }))
        };
        let new_sample = sample();
        let msgs = [
            Msg::AddChannel(node(1)),
            Msg::SetPattern(pattern(10)), // the old pattern fills the trash queue
            Msg::SetPattern(pattern(20)), // and this one's is parked
            publish(),
            publish(),
            Msg::SetSample {
                channel: ChannelId(1),
                sample: Some(Arc::clone(&new_sample)),
            },
            Msg::RemoveChannel(ChannelId(1)),
            Msg::SetPattern(pattern(30)),
        ];
        for msg in msgs {
            assert!(commands.push(msg).is_ok());
        }
        let mut buf = [0.0; BLOCK * 2];
        p.process(&mut buf, 2);
        assert_eq!(p.graph.pattern().length, 20);
        assert!(p.unsent.is_some());
        assert_eq!(
            commands.slots(),
            QUEUE_CAPACITY - 5,
            "the first publication waits"
        );
        assert_eq!(p.graph.channel_ids(), [ChannelId(1)]);

        // Each publication needs its own free return slot. The second must
        // stay queued while the first one's displaced audio is parked.
        for waiting in [4, 3] {
            assert!(matches!(trash.pop(), Ok(Trash::Pattern(_))));
            p.process(&mut buf, 2);
            assert_eq!(commands.slots(), QUEUE_CAPACITY - waiting);
            assert!(matches!(p.unsent, Some(Trash::SamplerUpdate(_))));
        }
        // The legacy sample swap now parks its displaced sample.
        assert!(matches!(trash.pop(), Ok(Trash::SamplerUpdate(_))));
        p.process(&mut buf, 2);
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 2, "the removal waits");
        assert!(matches!(trash.pop(), Ok(Trash::SamplerUpdate(_))));
        // ...the removal, which only starts the channel's 5 ms fade, and the last pattern,
        // whose old one is parked.
        p.process(&mut buf, 2);
        assert!(p.graph.channel_ids().is_empty());
        assert_eq!(p.graph.pattern().length, 30);
        assert_eq!(commands.slots(), QUEUE_CAPACITY);
        assert!(matches!(trash.pop(), Ok(Trash::Sample(_))));
        // The parked pattern moves into the queue and stays there while the channel fades.
        p.process(&mut buf, 2);
        p.process(&mut buf, 2);
        assert!(p.unsent.is_none());
        // The fade (240 frames) ends in the fourth block: the full queue parks the node.
        p.process(&mut buf, 2);
        assert!(matches!(p.unsent, Some(Trash::Channel(_))));
        assert!(matches!(trash.pop(), Ok(Trash::Pattern(_))));
        p.process(&mut buf, 2);
        assert!(matches!(trash.pop(), Ok(Trash::Channel(_))));
        assert_eq!(Arc::strong_count(&new_sample), 1, "it left with the node");
        assert!(p.unsent.is_none());
    }

    #[test]
    fn what_a_faulted_graph_or_a_missing_channel_cannot_take_comes_back() {
        // A trash queue with room for everything, so nothing is parked.
        let (mut commands, commands_rx) = rtrb::RingBuffer::new(QUEUE_CAPACITY);
        let (trash_tx, mut trash) = rtrb::RingBuffer::new(8);
        let live = Arc::new(LiveShared::default());
        let graph = Box::new(Graph::new(SR, 0));
        let (recorded, _) = rtrb::RingBuffer::new(1);
        let queues = (commands_rx, trash_tx, recorded);
        let clock = LiveClock::prepare(&mut Default::default()).unwrap();
        let mut p = AudioProcessor::new(SR, (140.0, (4, 4)), graph, queues, live, clock);
        let held = sample();
        let mut buf = [0.0; BLOCK * 2];
        let mut back = |p: &mut AudioProcessor, msg: Msg| {
            assert!(commands.push(msg).is_ok());
            p.process(&mut buf, 2);
            trash.pop().ok()
        };

        // A healthy graph: a duplicate id and a missing channel give the payload back.
        assert!(back(&mut p, Msg::AddChannel(node(1))).is_none());
        let dup = back(&mut p, Msg::AddChannel(node(1)));
        assert!(matches!(dup, Some(Trash::Channel(_))), "duplicate id");
        let missing = Msg::SetSample {
            channel: ChannelId(7),
            sample: Some(Arc::clone(&held)),
        };
        let returned = back(&mut p, missing);
        assert!(
            matches!(returned, Some(Trash::Sample(_))),
            "missing channel"
        );
        assert_eq!(
            Arc::strong_count(&held),
            2,
            "alive until the controller frees it"
        );
        drop(returned);
        assert_eq!(Arc::strong_count(&held), 1);

        // A faulted graph takes nothing: every payload comes back.
        p.fault();
        let added = back(&mut p, Msg::AddChannel(node(2)));
        assert!(
            matches!(added, Some(Trash::Channel(_))),
            "added while faulted"
        );
        let set = Msg::SetSample {
            channel: ChannelId(1),
            sample: Some(Arc::clone(&held)),
        };
        let returned = back(&mut p, set);
        assert!(
            matches!(returned, Some(Trash::Sample(_))),
            "sample while faulted"
        );
        assert_eq!(Arc::strong_count(&held), 2);
        let pattern = Msg::SetPattern(Box::default());
        assert!(matches!(back(&mut p, pattern), Some(Trash::Pattern(_))));
        assert!(back(&mut p, Msg::RemoveChannel(ChannelId(1))).is_none());
        assert_eq!(
            p.graph.channel_ids(),
            [ChannelId(1)],
            "the faulted graph is untouched"
        );
    }

    #[test]
    fn a_full_channel_drops_note_ons_and_holds_note_offs() {
        let (mut p, mut commands, _trash) = processor();
        assert!(commands.push(Msg::AddChannel(node(1))).is_ok());
        let note = |on| {
            cmd(Command::ChannelNote {
                channel: ChannelId(1),
                key: 60,
                velocity: 1.0,
                on,
                id: NoteId(60),
            })
        };
        // One block more than the buffer holds, then a note-off.
        for _ in 0..CHANNEL_EVENTS + 1 {
            assert!(commands.push(note(true)).is_ok());
        }
        assert!(commands.push(note(false)).is_ok());
        assert!(commands.push(cmd(Command::Play)).is_ok());
        let mut buf = [0.0; BLOCK * 2];
        p.process(&mut buf, 2);
        // The extra note-on was dropped; the note-off and everything behind it wait.
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 2);
        assert!(!p.transport.playing());
        p.process(&mut buf, 2);
        assert_eq!(commands.slots(), QUEUE_CAPACITY);
        assert!(p.transport.playing());
    }

    #[test]
    fn the_rendering_flag_is_off_outside_process() {
        let (mut p, _commands, _trash) = processor();
        assert!(!in_audio_callback());
        p.process(&mut [0.0; BLOCK * 2], 2);
        assert!(!in_audio_callback());
    }

    #[test]
    fn a_restart_queued_before_reconfigure_is_discarded() {
        let (mut p, mut commands, mut trash) = processor();
        // check_health queued a graph in generation 0, then reconfigure started generation 1
        // at the same rate.
        assert!(
            commands
                .push(Msg::ReplaceGraph(Box::new(Graph::new(SR, 0))))
                .is_ok()
        );
        p.restart(SR, Box::new(Graph::new(SR, 1)));
        let mut buf = [0.0; BLOCK * 2];
        p.process(&mut buf, 2);
        assert_eq!(p.graph.generation(), 1);
        // The stale graph goes back to be freed off the audio thread.
        let Ok(Trash::Graph(stale)) = trash.pop() else {
            panic!("a graph handed back");
        };
        assert_eq!(stale.generation(), 0);
    }
    fn tone_mix() -> crate::mixer::MixSetup {
        use crate::mixer::*;
        MixSetup::Routed(RoutedMix {
            mixer: Mixer {
                tracks: vec![Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![Insert {
                        id: InsertId(1),
                        latency_frames: 0,
                        memory_bytes: 0,
                    }],
                }],
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: MASTER,
                }],
                ..Mixer::default()
            },
            gains: vec![],
            devices: vec![InsertDevice {
                insert: InsertId(1),
                kind: "utility".into(),
                seed: 0,
                params: vec![],
            }],
        })
    }

    fn install(generation: u64, base: u64, revision: u64) -> Msg {
        Msg::SetMix(Box::new(crate::mixer::live::MixInstall {
            generation,
            base,
            revision,
            live: crate::mixer::live::prepare(
                &tone_mix(),
                SR,
                std::iter::empty(),
                &Default::default(),
            )
            .unwrap(),
            changes: Default::default(),
            transition: None,
            installed_at: None,
        }))
    }

    #[cfg(not(loom))]
    fn wait_for_worker(mut ready: impl FnMut() -> bool) {
        let start = std::time::Instant::now();
        while !ready() {
            assert!(
                start.elapsed() < std::time::Duration::from_secs(5),
                "worker rendezvous"
            );
            std::hint::spin_loop();
        }
    }

    #[cfg(not(loom))]
    struct WorkerGate(std::sync::atomic::AtomicU8);

    #[cfg(not(loom))]
    impl WorkerGate {
        const RELEASED: u8 = 0;
        const ARMED: u8 = 1;
        const CLAIMED: u8 = 2;

        const fn new() -> Self {
            Self(std::sync::atomic::AtomicU8::new(Self::RELEASED))
        }

        fn arm(&self) {
            self.0
                .store(Self::ARMED, std::sync::atomic::Ordering::Release);
        }

        fn claimed(&self) -> bool {
            self.0.load(std::sync::atomic::Ordering::Acquire) == Self::CLAIMED
        }

        fn job(&self, job: usize, slot: usize) {
            use std::sync::atomic::Ordering;
            if slot != 0
                && self
                    .0
                    .compare_exchange(
                        Self::ARMED,
                        Self::CLAIMED,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
            {
                wait_for_worker(|| self.0.load(Ordering::Acquire) == Self::RELEASED);
            } else if job == 0 && slot == 0 && self.0.load(Ordering::Acquire) == Self::ARMED {
                wait_for_worker(|| self.claimed());
            }
        }

        fn release(&self) {
            self.0
                .store(Self::RELEASED, std::sync::atomic::Ordering::Release);
        }
    }

    #[cfg(not(loom))]
    struct ReleaseWorker(&'static WorkerGate);

    #[cfg(not(loom))]
    impl Drop for ReleaseWorker {
        fn drop(&mut self) {
            self.0.release();
        }
    }

    #[cfg(not(loom))]
    fn worker_reroute_pair() -> (crate::mixer::MixSetup, crate::mixer::MixSetup) {
        use crate::mixer::{MASTER, MixSetup, MixerTrackId, Track};
        let (mut old, mut new) = crate::controller::reroute_test_pair();
        for setup in [&mut old, &mut new] {
            let MixSetup::Routed(mix) = setup else {
                unreachable!()
            };
            // Both the old and new route have a level wide enough for a worker.
            mix.mixer.tracks.push(Track {
                id: MixerTrackId(3),
                output: Some(MASTER),
                inserts: vec![],
            });
        }
        (old, new)
    }

    #[cfg(not(loom))]
    #[test]
    fn completed_but_busy_worker_only_faults_when_fixture_requires_a_claim() {
        use crate::{EngineConfig, EngineState, engine_with, mixer::live};
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        static GATE: WorkerGate = WorkerGate::new();
        static CLAIMS: AtomicUsize = AtomicUsize::new(0);
        static INLINE: AtomicUsize = AtomicUsize::new(0);
        static FORCE_WAIT: AtomicBool = AtomicBool::new(false);

        fn worker_context(poll: &mut dyn FnMut() -> bool) -> bool {
            crate::rt_workers::set_after_result_for_test(|| GATE.job(1, 1));
            poll()
        }

        fn job(job: usize, slot: usize) {
            if slot != 0 {
                CLAIMS.fetch_add(1, Ordering::Release);
                return;
            }
            INLINE.fetch_add(1, Ordering::Relaxed);
            GATE.job(job, slot);
            if job == 0 && FORCE_WAIT.load(Ordering::Acquire) {
                let before = CLAIMS.load(Ordering::Acquire);
                let start = Instant::now();
                while CLAIMS.load(Ordering::Acquire) == before {
                    assert!(
                        start.elapsed() < Duration::from_millis(20),
                        "worker rendezvous with the previous claim still held"
                    );
                    std::hint::spin_loop();
                }
            }
        }

        for force_wait in [false, true] {
            CLAIMS.store(0, Ordering::Relaxed);
            INLINE.store(0, Ordering::Relaxed);
            FORCE_WAIT.store(false, Ordering::Release);
            let config = EngineConfig { sample_rate: SR };
            let state = EngineState {
                mix: worker_reroute_pair().0,
                ..EngineState::default()
            };
            let (mut serial, mut reference) = engine_with(config, state.clone());
            let (pool, runner) =
                live::LiveWorkerPool::start_for_test(SR, Some(worker_context), job).unwrap();
            let (mut control, mut processor) =
                crate::build_engine(config, state, Some(pool), Some(runner)).unwrap();
            let _release = ReleaseWorker(&GATE);
            let tone = Command::TestTone {
                on: true,
                hz: 370.0,
                gain_db: -12.0,
            };
            serial.send(tone).unwrap();
            control.send(tone).unwrap();

            let mut expected = [0.0; BLOCK * 2];
            let mut actual = [0.0; BLOCK * 2];
            GATE.arm();
            reference.process(&mut expected, 2);
            processor.process(&mut actual, 2);
            assert!(
                GATE.claimed(),
                "worker published its result before releasing the mailbox"
            );
            assert_eq!(CLAIMS.load(Ordering::Acquire), 1);
            assert!(
                !processor.graph.worker_holds_mix(),
                "callback collected the completed result"
            );
            assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
            assert_eq!(control.live().faults, 0);

            // The one worker retains the previous mailbox claim throughout the next block.
            let inline_before = INLINE.load(Ordering::Relaxed);
            FORCE_WAIT.store(force_wait, Ordering::Release);
            reference.process(&mut expected, 2);
            processor.process(&mut actual, 2);
            assert!(GATE.claimed());
            assert_eq!(CLAIMS.load(Ordering::Acquire), 1);
            assert!(expected.iter().any(|sample| sample.abs() > 0.01));
            if force_wait {
                assert_eq!(actual, [0.0; BLOCK * 2]);
                assert_eq!(control.live().faults, 1);
            } else {
                assert_eq!(INLINE.load(Ordering::Relaxed) - inline_before, 4);
                assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
                assert_eq!(control.live().faults, 0);
            }
        }
    }

    #[cfg(not(loom))]
    fn late_pool_fixture(
        rate: f32,
        mix: crate::mixer::MixSetup,
        worker_context: Option<crate::rt_workers::WorkerContext>,
        job_hook: fn(usize, usize),
    ) -> (
        (crate::Controller, AudioProcessor),
        (crate::Controller, AudioProcessor),
    ) {
        use crate::{EngineConfig, EngineState, engine_with, mixer::live};

        let config = EngineConfig { sample_rate: rate };
        let state = EngineState {
            mix,
            ..EngineState::default()
        };
        let (mut serial, reference) = engine_with(config, state.clone());
        let (pool, runner) =
            live::LiveWorkerPool::start_for_test(rate, worker_context, job_hook).unwrap();
        let (mut control, processor) =
            crate::build_engine(config, state, Some(pool), Some(runner)).unwrap();
        let tone = Command::TestTone {
            on: true,
            hz: 370.0,
            gain_db: -12.0,
        };
        serial.send(tone).unwrap();
        control.send(tone).unwrap();
        ((serial, reference), (control, processor))
    }

    #[cfg(not(loom))]
    #[test]
    fn late_pool_blocks_report_each_lost_block() {
        static GATE: WorkerGate = WorkerGate::new();
        let ((_serial, mut reference), (mut control, mut processor)) =
            late_pool_fixture(SR, worker_reroute_pair().0, None, |job, slot| {
                GATE.job(job, slot)
            });
        let _release = ReleaseWorker(&GATE);

        let mut expected = [0.0; BLOCK * 2];
        let mut actual = [0.0; BLOCK * 2];
        for block in 0..8 {
            if block == 2 {
                GATE.arm();
            } else if block == 5 {
                GATE.release();
                wait_for_worker(|| {
                    processor.recover_mixer();
                    !processor.graph.worker_holds_mix()
                });
            }
            reference.process(&mut expected, 2);
            assert!(expected.iter().any(|&sample| sample != 0.0));
            let before = control.live().faults;
            let last = actual.as_chunks::<2>().0[BLOCK - 1];
            processor.process(&mut actual, 2);
            if (2..5).contains(&block) {
                assert!(GATE.claimed());
                assert_eq!(actual[..2], last);
                assert_eq!(actual[BLOCK * 2 - 2..], [0.0; 2]);
                assert_eq!(control.live().faults - before, 1, "lost Pool block {block}");
            } else {
                if block == 5 {
                    for (frame, pair) in expected.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                        let gain = frame as f32 / (BLOCK - 1) as f32;
                        *pair = pair.map(|sample| sample * gain);
                    }
                }
                assert_eq!(
                    actual.map(f32::to_bits),
                    expected.map(f32::to_bits),
                    "block {block}"
                );
                assert_eq!(control.live().faults, before, "valid Pool block {block}");
            }
            assert_eq!(control.live().guard_hits, 0);
            assert!(control.check_health().is_empty());
        }
        assert_eq!(
            control.live_shared().last_worker_fault(),
            Some(crate::WorkerFault {
                first_fault: 1,
                muted_frames: (2 * BLOCK + 2) as u32,
            })
        );
        assert!(control.reconfigure(
            &mut processor,
            crate::EngineConfig {
                sample_rate: 44_100.0
            },
        ));
        assert_eq!(control.live().faults, 3);
        assert!(control.check_health().is_empty());

        processor.stop_after_failed_rebuild();
        assert_eq!(control.live().faults, 4);
        assert_eq!(processor.live.recovery(), (1, 0));
    }

    #[cfg(not(loom))]
    fn pool_mix_with_limiters(tracks: &[usize]) -> crate::mixer::MixSetup {
        use crate::mixer::{InsertDevice, InsertId, MixSetup, describe_builtin_insert};

        let mut mix = worker_reroute_pair().0;
        let MixSetup::Routed(routed) = &mut mix else {
            unreachable!()
        };
        for &track in tracks {
            let insert = InsertId(10 + track as u64);
            routed.mixer.tracks[track]
                .inserts
                .push(describe_builtin_insert(insert, "limiter").unwrap());
            routed.devices.push(InsertDevice {
                insert,
                kind: "limiter".into(),
                seed: 0,
                params: vec![],
            });
        }
        mix
    }

    #[cfg(not(loom))]
    #[test]
    fn late_pool_resumption_drains_retained_history_with_ramped_edges() {
        use crate::mixer::MixSetup;

        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum Edit {
            Keep,
            LegacyDirect,
            RemoveLimiter,
        }

        static GATE: WorkerGate = WorkerGate::new();
        const LOST: usize = 6;
        const RESUMED: usize = LOST + 1;
        const FRAMES: usize = BLOCK * 15;
        let max_step = |frames: &[[f32; 2]]| {
            frames
                .windows(2)
                .flat_map(|w| [(w[1][0] - w[0][0]).abs(), (w[1][1] - w[0][1]).abs()])
                .fold(0.0, f32::max)
        };
        let max_sample = |frames: &[[f32; 2]]| {
            frames
                .as_flattened()
                .iter()
                .map(|x| x.abs())
                .fold(0.0, f32::max)
        };
        for (rate, insert_delay, compensated, edit) in [
            (32_000.0, 47, false, Edit::Keep),
            (SR, 71, false, Edit::Keep),
            (96_000.0, 143, true, Edit::Keep),
            (96_000.0, 143, true, Edit::LegacyDirect),
            (96_000.0, 143, true, Edit::RemoveLimiter),
        ] {
            assert_eq!(
                grooviq_dsp::create("limiter", rate)
                    .unwrap()
                    .latency_frames() as usize,
                insert_delay
            );
            let tracks = if compensated { &[0, 2][..] } else { &[0] };
            let mix = pool_mix_with_limiters(tracks);
            // In the deep case the program feed is aligned to the other track before
            // it reaches the limiter on Master. Both retained histories must drain.
            let latency = insert_delay * tracks.len();
            let removal = (edit == Edit::RemoveLimiter).then(|| pool_mix_with_limiters(&[0]));
            let ((mut serial_control, mut reference), (mut control, mut processor)) =
                late_pool_fixture(rate, mix, None, |job, slot| GATE.job(job, slot));
            let _release = ReleaseWorker(&GATE);
            assert_eq!(processor.graph.mixer_history_frames(), latency as u64);
            let mut serial = [[0.0; 2]; FRAMES];
            let mut actual = [[0.0; 2]; FRAMES];
            let mut transition_revision = None;
            for (block, (expected, out)) in serial
                .as_chunks_mut::<BLOCK>()
                .0
                .iter_mut()
                .zip(actual.as_chunks_mut::<BLOCK>().0)
                .enumerate()
            {
                if block == LOST {
                    GATE.arm();
                } else if block == RESUMED {
                    assert!(GATE.claimed());
                    if let Some(candidate) = &removal {
                        serial_control.set_mix(candidate.clone()).unwrap();
                        transition_revision = Some(control.set_mix(candidate.clone()).unwrap());
                    }
                    GATE.release();
                    wait_for_worker(|| {
                        processor.recover_mixer();
                        !processor.graph.worker_holds_mix()
                    });
                }
                if edit == Edit::LegacyDirect && block == RESUMED + 1 {
                    // This install discards the old route while the deep drain is silent.
                    serial_control.set_mix(MixSetup::LegacyDirect).unwrap();
                    control.set_mix(MixSetup::LegacyDirect).unwrap();
                }
                reference.process(expected.as_flattened_mut(), 2);
                processor.process(out.as_flattened_mut(), 2);
                if block == RESUMED
                    && let Some(revision) = transition_revision
                {
                    assert_eq!(processor.graph.mix_revision(), revision);
                    assert!(processor.graph.transition_ticket().is_some());
                    assert_eq!(
                        processor
                            .graph
                            .mixer_kernel()
                            .unwrap()
                            .master_latency_frames(),
                        Some(insert_delay as u64)
                    );
                    assert_eq!(processor.graph.mixer_history_frames(), latency as u64);
                }
            }
            let loss = LOST * BLOCK;
            let drain = RESUMED * BLOCK;
            let warm = if edit == Edit::LegacyDirect {
                BLOCK
            } else {
                latency
            };
            let fresh = drain + warm;
            if edit == Edit::RemoveLimiter {
                assert!(max_sample(&serial[drain + insert_delay..fresh]) > 0.01);
            }
            let prior = serial[loss - 1];
            assert!(max_sample(&[prior]) > 0.01);
            let down = max_step(&actual[loss - 1..drain]);
            let up = max_step(&actual[fresh - 1..fresh + BLOCK]);
            let reference_edge = &serial[fresh..fresh + BLOCK];
            let ramp = (BLOCK - 1) as f32;
            let epsilon = 2.0 * f32::EPSILON;
            assert!(
                down <= max_sample(&[prior]) / ramp + epsilon,
                "{rate} Hz, {edit:?}, down edge: {down}"
            );
            assert!(
                up <= max_step(reference_edge) + max_sample(reference_edge) / ramp + epsilon,
                "{rate} Hz, {edit:?}, up edge: {up}"
            );
            for (at, pair) in actual.into_iter().enumerate() {
                let expected = if (loss..drain).contains(&at) {
                    prior.map(|sample| sample * ((drain - 1 - at) as f32 / ramp))
                } else if (drain..fresh).contains(&at) {
                    [0.0; 2]
                } else if (fresh..fresh + BLOCK).contains(&at) {
                    serial[at].map(|sample| sample * ((at - fresh) as f32 / ramp))
                } else {
                    serial[at]
                };
                assert_eq!(
                    pair.map(f32::to_bits),
                    expected.map(f32::to_bits),
                    "{rate} Hz, {edit:?}, frame {at}"
                );
            }
            assert_eq!(control.live().faults, 1);
            assert_eq!(
                control.live_shared().last_worker_fault(),
                Some(crate::WorkerFault {
                    first_fault: 1,
                    muted_frames: warm as u32 + 2,
                })
            );
        }
    }

    #[cfg(not(loom))]
    struct CompensatedPoolGate {
        held: WorkerGate,
        claims: std::sync::atomic::AtomicUsize,
        settled: std::sync::atomic::AtomicUsize,
    }

    #[cfg(not(loom))]
    impl CompensatedPoolGate {
        const fn new() -> Self {
            Self {
                held: WorkerGate::new(),
                claims: std::sync::atomic::AtomicUsize::new(0),
                settled: std::sync::atomic::AtomicUsize::new(0),
            }
        }

        fn job(&self, job: usize, slot: usize) {
            if slot != 0 {
                self.claims
                    .fetch_add(1, std::sync::atomic::Ordering::Release);
            }
            self.held.job(job, slot);
        }

        fn poll(&self, poll: &mut dyn FnMut() -> bool) -> bool {
            use std::sync::atomic::Ordering;

            let worked = poll();
            if worked {
                // This worker is IDLE after poll returns, possibly after the callback sees done.
                self.settled
                    .store(self.claims.load(Ordering::Acquire), Ordering::Release);
            }
            worked
        }

        fn arm(&self) {
            use std::sync::atomic::Ordering;

            let previous = self.claims.load(Ordering::Acquire);
            wait_for_worker(|| self.settled.load(Ordering::Acquire) >= previous);
            self.held.arm();
        }
    }

    #[cfg(not(loom))]
    fn lose_compensated_pool_block(
        processor: &mut AudioProcessor,
        gate: &CompensatedPoolGate,
        audio: &mut [f32; BLOCK * 2],
    ) -> u64 {
        for _ in 0..6 {
            processor.process(audio, 2);
        }
        assert!(audio.iter().any(|sample| sample.abs() > 0.01));

        gate.arm();
        processor.process(audio, 2);
        assert!(gate.held.claimed());
        let silence_start = processor.clock - 1;
        gate.held.release();
        wait_for_worker(|| {
            processor.recover_mixer();
            !processor.graph.worker_holds_mix()
        });
        silence_start
    }

    #[cfg(not(loom))]
    #[test]
    fn late_pool_fault_during_drain_keeps_mute_open_through_rebuild() {
        use crate::{EngineConfig, HealthEvent, WorkerFault, engine, mixer::MixSetup};
        use std::sync::atomic::{AtomicBool, Ordering};

        static GATE: CompensatedPoolGate = CompensatedPoolGate::new();
        static PANIC_NEXT: AtomicBool = AtomicBool::new(false);
        const RATE: f32 = 96_000.0;
        let (_, (mut control, mut processor)) = late_pool_fixture(
            RATE,
            pool_mix_with_limiters(&[0, 2]),
            Some(|poll| GATE.poll(poll)),
            |job, slot| {
                GATE.job(job, slot);
                if job == 0 && slot == 0 && PANIC_NEXT.swap(false, Ordering::Relaxed) {
                    panic!("device fault during worker mute");
                }
            },
        );
        let _release = ReleaseWorker(&GATE.held);
        let mut audio = [0.0; BLOCK * 2];
        let silence_start = lose_compensated_pool_block(&mut processor, &GATE, &mut audio);
        processor.process(&mut audio, 2);
        assert_eq!(audio, [0.0; BLOCK * 2]);
        let original_fade = processor.worker_mute.as_ref().unwrap().fade_at.unwrap();
        assert!(original_fade > processor.clock);

        PANIC_NEXT.store(true, Ordering::Relaxed);
        processor.process(&mut audio, 2);
        assert!(processor.faulted);
        assert_eq!(control.live().faults, 2);
        for _ in 0..7 {
            processor.process(&mut audio, 2);
            assert_eq!(audio, [0.0; BLOCK * 2]);
        }
        let fresh = processor.clock;
        assert!(fresh > original_fade + BLOCK as u64);
        control.set_mix(MixSetup::LegacyDirect).unwrap();
        assert_eq!(
            control.check_health(),
            [HealthEvent::Restarted { faults: 1 }]
        );
        processor.process(&mut audio, 2);
        assert_eq!(
            control.live_shared().last_worker_fault(),
            Some(WorkerFault {
                first_fault: 1,
                muted_frames: (fresh - silence_start + 1) as u32,
            })
        );

        let (mut reference_control, mut reference) = engine(EngineConfig { sample_rate: RATE });
        reference_control
            .send(Command::TestTone {
                on: true,
                hz: 370.0,
                gain_db: -12.0,
            })
            .unwrap();
        let mut expected = [0.0; BLOCK * 2];
        reference.process(&mut expected, 2);
        for (frame, pair) in expected.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let gain = frame as f32 / (BLOCK - 1) as f32;
            *pair = pair.map(|sample| sample * gain);
        }
        assert!(expected.iter().any(|sample| sample.abs() > 0.01));
        assert_eq!(audio.map(f32::to_bits), expected.map(f32::to_bits));
    }

    #[cfg(not(loom))]
    #[test]
    fn late_pool_fault_after_ramp_starts_preserves_completed_mute() {
        use crate::{EngineConfig, HealthEvent, WorkerFault, engine, mixer::MixSetup};
        use std::sync::atomic::{AtomicBool, Ordering};

        static GATE: CompensatedPoolGate = CompensatedPoolGate::new();
        static PANIC_NEXT: AtomicBool = AtomicBool::new(false);
        const RATE: f32 = 96_000.0;
        const FAULT_AT: u64 = 768;
        let (_, (mut control, mut processor)) = late_pool_fixture(
            RATE,
            pool_mix_with_limiters(&[0, 2]),
            Some(|poll| GATE.poll(poll)),
            |job, slot| {
                GATE.job(job, slot);
                if job == 0 && slot == 0 && PANIC_NEXT.swap(false, Ordering::Relaxed) {
                    panic!("device fault during worker fade-in");
                }
            },
        );
        let _release = ReleaseWorker(&GATE.held);
        let mut audio = [0.0; BLOCK * 2];
        assert_eq!(
            lose_compensated_pool_block(&mut processor, &GATE, &mut audio),
            447
        );
        for _ in 7..FAULT_AT / BLOCK as u64 {
            processor.process(&mut audio, 2);
        }
        assert_eq!(processor.clock, FAULT_AT);
        assert_eq!(
            processor.worker_mute.as_ref().and_then(|mute| mute.fade_at),
            Some(734)
        );
        assert!(
            audio.iter().any(|sample| sample.abs() > 0.01),
            "the fade-in must be audible"
        );
        let completed = Some(WorkerFault {
            first_fault: 1,
            muted_frames: 288,
        });
        assert_eq!(control.live_shared().last_worker_fault(), completed);

        PANIC_NEXT.store(true, Ordering::Relaxed);
        processor.process(&mut audio, 2);
        assert!(processor.faulted);
        assert_eq!(audio, [0.0; BLOCK * 2]);
        assert_eq!(control.live().faults, 2);
        assert_eq!(control.live_shared().last_worker_fault(), completed);

        control.set_mix(MixSetup::LegacyDirect).unwrap();
        assert_eq!(
            control.check_health(),
            [HealthEvent::Restarted { faults: 1 }]
        );
        processor.process(&mut audio, 2);
        assert!(!processor.faulted);
        assert_eq!(control.live_shared().last_worker_fault(), completed);

        // An ordinary graph fault with no Pool mute supplies the rebuilt PCM oracle.
        let (mut reference_control, mut reference) = engine(EngineConfig { sample_rate: RATE });
        reference_control
            .send(Command::TestTone {
                on: true,
                hz: 370.0,
                gain_db: -12.0,
            })
            .unwrap();
        let mut expected = [0.0; BLOCK * 2];
        reference.process(&mut expected, 2);
        reference.fault();
        reference.process(&mut expected, 2);
        assert_eq!(
            reference_control.check_health(),
            [HealthEvent::Restarted { faults: 1 }]
        );
        reference.process(&mut expected, 2);
        assert!(expected.iter().any(|sample| sample.abs() > 0.01));
        assert_eq!(audio.map(f32::to_bits), expected.map(f32::to_bits));
    }

    #[cfg(not(loom))]
    #[test]
    fn late_pool_loss_during_drain_keeps_first_mute_fault() {
        use crate::WorkerFault;

        static GATE: CompensatedPoolGate = CompensatedPoolGate::new();
        let (_, (control, mut processor)) = late_pool_fixture(
            96_000.0,
            pool_mix_with_limiters(&[0, 2]),
            Some(|poll| GATE.poll(poll)),
            |job, slot| {
                GATE.job(job, slot);
            },
        );
        let _release = ReleaseWorker(&GATE.held);
        let mut audio = [0.0; BLOCK * 2];
        assert_eq!(
            lose_compensated_pool_block(&mut processor, &GATE, &mut audio),
            447
        );
        processor.process(&mut audio, 2);
        assert_eq!(processor.clock, 512);
        assert_eq!(
            processor.worker_mute.as_ref().and_then(|mute| mute.fade_at),
            Some(734)
        );
        assert_eq!(audio, [0.0; BLOCK * 2]);
        assert_eq!(control.live().faults, 1);
        assert_eq!(
            control.live_shared().last_worker_fault(),
            Some(WorkerFault {
                first_fault: 1,
                muted_frames: 65,
            })
        );

        GATE.arm();
        processor.process(&mut audio, 2);
        assert!(GATE.held.claimed());
        assert!(!processor.faulted);
        assert_eq!(audio, [0.0; BLOCK * 2]);
        assert_eq!(control.live().faults, 2);
        assert_eq!(
            control.live_shared().last_worker_fault(),
            Some(WorkerFault {
                first_fault: 1,
                muted_frames: 129,
            })
        );
        GATE.held.release();
        wait_for_worker(|| {
            processor.recover_mixer();
            !processor.graph.worker_holds_mix()
        });
    }

    #[cfg(not(loom))]
    #[test]
    fn held_live_worker_faults_once_and_recovery_replaces_the_graph_before_release() {
        use crate::{EngineConfig, EngineState, HealthEvent, mixer::live};

        static GATE: WorkerGate = WorkerGate::new();
        let (old, new) = worker_reroute_pair();
        let (pool, runner) =
            live::LiveWorkerPool::start_for_test(SR, None, |job, slot| GATE.job(job, slot))
                .unwrap();
        let (mut controller, mut p) = crate::build_engine(
            EngineConfig { sample_rate: SR },
            EngineState {
                mix: old,
                ..EngineState::default()
            },
            Some(pool),
            Some(runner),
        )
        .unwrap();
        let _release = ReleaseWorker(&GATE);
        controller
            .send(Command::TestTone {
                on: true,
                hz: 370.0,
                gain_db: -6.0,
            })
            .unwrap();
        let mut audio = [0.0; BLOCK * 2];
        p.process(&mut audio, 2);
        assert!(p.successful_blocks > 0);
        let old_revision = p.graph.mix_revision();

        // A completed block between two held claims starts a new timeout window.
        GATE.arm();
        for faults in 1..=3 {
            p.process(&mut audio, 2);
            assert_eq!(audio[BLOCK * 2 - 2..], [0.0; 2]);
            if faults > 1 {
                assert!(audio.iter().all(|&sample| sample == 0.0));
            }
            assert_eq!(p.successful_blocks, 0);
            assert_eq!(controller.live().faults, faults);
        }
        GATE.release();
        wait_for_worker(|| {
            p.recover_mixer();
            !p.graph.worker_holds_mix()
        });
        p.process(&mut audio, 2);
        assert_eq!(p.successful_blocks, 1);

        GATE.arm();
        p.process(&mut audio, 2);
        assert!(GATE.claimed());
        assert_eq!(audio[BLOCK * 2 - 2..], [0.0; 2]);

        let revision = controller.set_mix(new).unwrap();
        controller.send(Command::Play).unwrap();
        // Including the first late block, exactly 75 blocks are 100 ms at 48 kHz.
        for lost in 2..75 {
            p.process(&mut audio, 2);
            assert!(audio.iter().all(|&sample| sample == 0.0));
            assert_eq!(controller.live().faults, 3 + lost);
            assert!(!p.faulted);
        }
        assert!(
            matches!(p.commands.peek(), Ok(Msg::SetMix(install)) if install.installed_at.is_none())
        );
        assert_eq!(p.graph.mix_revision(), old_revision);
        assert!(!p.transport.playing());

        p.process(&mut audio, 2);
        assert_eq!(
            controller.live().faults,
            78,
            "the block at the restart threshold is counted once"
        );
        assert!(p.faulted, "100 ms of held blocks must request a restart");
        assert_eq!(p.successful_blocks, 0);
        assert!(GATE.claimed());
        assert!(audio.iter().all(|&sample| sample == 0.0));
        assert!(
            matches!(p.commands.peek(), Ok(Msg::SetMix(install)) if install.installed_at.is_none())
        );

        for _ in 0..3 {
            p.process(&mut audio, 2);
            assert!(audio.iter().all(|&sample| sample == 0.0));
            assert_eq!(controller.live().faults, 78);
            assert_eq!(p.graph.mix_revision(), old_revision);
        }
        assert!(
            p.transport.playing(),
            "the faulted queue consumes the following Play"
        );
        assert_eq!(
            controller.check_health(),
            [HealthEvent::Restarted { faults: 1 }]
        );
        p.process(&mut audio, 2);
        assert_eq!(p.graph.mix_revision(), revision);
        assert!(p.transport.playing());
        assert!(audio.iter().any(|&sample| sample != 0.0));
        assert_eq!(p.successful_blocks, 1);
        assert_eq!(controller.live().faults, 78);
        assert!(controller.check_health().is_empty());

        let pool = controller.workers.as_mut().unwrap();
        assert_eq!(
            pool.reclaim_pending_for_test(),
            2,
            "the running graph and held claim both own a generation"
        );
        GATE.release();
        wait_for_worker(|| pool.reclaim_pending_for_test() == 1);
    }

    #[cfg(not(loom))]
    #[test]
    fn strip_gain_waits_for_the_worker_then_applies_in_queue_order() {
        use crate::mixer::{MASTER, TrackGain, live};
        static GATE: WorkerGate = WorkerGate::new();
        let (mut p, mut commands, _trash) = processor();
        let (mut pool, runner) =
            live::LiveWorkerPool::start_for_test(SR, None, |job, slot| GATE.job(job, slot))
                .unwrap();
        let _release = ReleaseWorker(&GATE);
        let (old, _) = worker_reroute_pair();
        p.graph.set_initial_mix(
            live::prepare_with_workers(
                &old,
                SR,
                std::iter::empty(),
                &Default::default(),
                Some(&mut pool),
            )
            .unwrap(),
            1,
        );
        p.graph.start_workers(runner);
        p.graph.set_tone(true, 370., -6.);
        let mut audio = [0.; BLOCK * 2];
        GATE.arm();
        p.process(&mut audio, 2);
        assert!(GATE.claimed() && p.graph.worker_holds_mix());
        for left in [0.5, 0.] {
            assert!(
                commands
                    .push(cmd(Command::SetTrackGain(TrackGain {
                        track: MASTER,
                        left,
                        right: 1.
                    })))
                    .is_ok()
            );
        }
        assert!(commands.push(cmd(Command::Play)).is_ok());
        p.process(&mut audio, 2);
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 3);
        assert!(!p.transport.playing());
        GATE.release();
        wait_for_worker(|| {
            p.recover_mixer();
            !p.graph.worker_holds_mix()
        });
        for _ in 0..6 {
            p.process(&mut audio, 2);
        }
        assert!(p.transport.playing());
        assert_eq!(commands.slots(), QUEUE_CAPACITY);
        assert!(audio.as_chunks::<2>().0.iter().all(|frame| frame[0] == 0.));
        assert!(audio.iter().any(|sample| sample.abs() > 0.01));
    }

    #[cfg(not(loom))]
    #[test]
    fn held_live_worker_preserves_fifo_and_allows_whole_graph_replacement() {
        use crate::mixer::{InsertDevice, InsertId, MixSetup, describe_builtin_insert, live};

        static GATE: WorkerGate = WorkerGate::new();

        enum Edit {
            Mix,
            Sources,
            Replace,
            AllSoundOff,
        }

        for edit in [Edit::Mix, Edit::Sources, Edit::Replace, Edit::AllSoundOff] {
            let compound = matches!(edit, Edit::Sources);
            let (mut p, mut commands, mut trash) = processor();
            let (mut pool, runner) =
                live::LiveWorkerPool::start_for_test(SR, None, |job, slot| GATE.job(job, slot))
                    .unwrap();
            let _release = ReleaseWorker(&GATE);
            let memory = Default::default();
            let (mut old, new) = worker_reroute_pair();
            if matches!(edit, Edit::AllSoundOff) {
                let MixSetup::Routed(mix) = &mut old else {
                    unreachable!()
                };
                let insert = InsertId(10);
                mix.mixer.tracks[1]
                    .inserts
                    .push(describe_builtin_insert(insert, "delay").unwrap());
                mix.devices.push(InsertDevice {
                    insert,
                    kind: "delay".into(),
                    seed: 0,
                    // Unsynced 12 ms, fully wet. Prime the delay before holding the kernel.
                    params: vec![0.0, 4.0, 12.0, 0.5, 0.0, 20.0, 7000.0, 1.0, 140.0],
                });
            }
            p.graph.set_initial_mix(
                live::prepare_with_workers(&old, SR, std::iter::empty(), &memory, Some(&mut pool))
                    .unwrap(),
                1,
            );
            p.graph.start_workers(runner);
            p.graph.set_tone(true, 370.0, -6.0);
            let before = (p.graph.channel_ids(), p.graph.pattern_length());

            let mut audio = [1.0; BLOCK * 2];
            if matches!(edit, Edit::AllSoundOff) {
                for _ in 0..16 {
                    p.process(&mut audio, 2);
                }
                assert!(audio.iter().any(|sample| sample.abs() > 0.01));
            }
            GATE.arm();
            p.process(&mut audio, 2);
            assert!(GATE.claimed());
            assert!(p.graph.worker_holds_mix());
            assert_eq!(audio[BLOCK * 2 - 2..], [0.0; 2]);

            if matches!(edit, Edit::Replace) {
                // A fresh graph transfers no mixer history and may replace the whole
                // graph immediately. The old worker's state outlives that receipt.
                assert!(
                    commands
                        .push(Msg::ReplaceGraph(Box::new(Graph::new(SR, 0))))
                        .is_ok()
                );
                p.process(&mut audio, 2);
                assert_eq!(p.graph.mix_revision(), 0);
                assert!(matches!(trash.pop(), Ok(Trash::Graph(_))));
                assert_eq!(pool.reclaim_pending_for_test(), 1);
                GATE.release();
                wait_for_worker(|| pool.reclaim_pending_for_test() == 0);
                continue;
            }

            if matches!(edit, Edit::AllSoundOff) {
                assert!(commands.push(cmd(Command::AllSoundOff)).is_ok());
                assert!(commands.push(cmd(Command::Play)).is_ok());
                p.process(&mut audio, 2);
                assert_eq!(commands.slots(), QUEUE_CAPACITY - 2);
                assert!(
                    p.graph.tone_on(),
                    "the graph must not be reset while the mixer is held"
                );
                assert!(!p.transport.playing());
                assert!(trash.pop().is_err());

                GATE.release();
                wait_for_worker(|| {
                    p.recover_mixer();
                    !p.graph.worker_holds_mix()
                });
                p.process(&mut audio, 2);
                assert_eq!(commands.slots(), QUEUE_CAPACITY);
                assert!(!p.graph.tone_on());
                // The fully wet delay retains a tiny dry coefficient from cos(pi/2).
                assert!(
                    audio.iter().all(|sample| sample.abs() < 1e-6),
                    "the preexisting mixer delay tail must be cleared immediately"
                );
                assert!(
                    p.transport.playing(),
                    "Play follows the reset in the same block"
                );
                for _ in 0..4 {
                    p.process(&mut audio, 2);
                    assert!(p.transport.playing(), "the reset must only run once");
                }
                assert!(audio.iter().all(|&sample| sample == 0.0));
                assert!(trash.pop().is_err());
                continue;
            }

            let install = |workers: Option<&mut live::LiveWorkerPool>| {
                let mut mix = live::MixInstall {
                    generation: 0,
                    base: 1,
                    revision: 2,
                    changes: live::plan(&old, &new, SR, &memory).unwrap(),
                    live: live::prepare_with_workers(
                        &new,
                        SR,
                        std::iter::empty(),
                        &memory,
                        workers,
                    )
                    .unwrap(),
                    transition: None,
                    installed_at: None,
                };
                if compound {
                    // A source or timeline edit cannot qualify for a single-route transition.
                    let mut transaction = sources(0, 1, vec![], vec![17]);
                    transaction.mix = mix;
                    Msg::Sources(transaction)
                } else {
                    mix.prepare_transition(&old, &new, SR, &memory, || true)
                        .unwrap();
                    assert!(mix.transition_ticket().is_some());
                    Msg::SetMix(Box::new(mix))
                }
            };
            assert!(commands.push(install(Some(&mut pool))).is_ok());
            assert!(commands.push(cmd(Command::Play)).is_ok());

            p.process(&mut audio, 2);
            assert_eq!(commands.slots(), QUEUE_CAPACITY - 2);
            assert_eq!(p.graph.mix_revision(), 1);
            assert_eq!((p.graph.channel_ids(), p.graph.pattern_length()), before);
            assert!(!p.transport.playing());
            assert!(trash.pop().is_err());
            let mix = match p.commands.peek().unwrap() {
                Msg::Sources(t) => {
                    assert!(!t.applied);
                    &t.mix
                }
                Msg::SetMix(mix) => mix,
                _ => panic!("install must still be at the original queue head"),
            };
            assert!(mix.installed_at.is_none());
            assert!(mix.live.as_ref().unwrap().staged.is_some());
            assert_eq!(mix.transition_ticket().is_some(), !compound);

            GATE.release();
            wait_for_worker(|| {
                p.recover_mixer();
                !p.graph.worker_holds_mix()
            });
            let at = p.clock;
            let (mut reference, mut reference_commands, _reference_trash) = processor();
            reference.graph.set_initial_mix(
                live::prepare(&old, SR, std::iter::empty(), &memory).unwrap(),
                1,
            );
            reference.graph.set_tone(true, 370.0, -6.0);
            let mut expected = [0.0; BLOCK * 2];
            for _ in 0..at / BLOCK as u64 {
                reference.process(&mut expected, 2);
            }
            assert!(reference_commands.push(install(None)).is_ok());
            assert!(reference_commands.push(cmd(Command::Play)).is_ok());
            reference.process(&mut expected, 2);
            assert_ne!(expected[0], 0.0, "the install must have unfaded audio");
            for (frame, stereo) in expected.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let gain = frame as f32 / (BLOCK - 1) as f32;
                *stereo = stereo.map(|sample| sample * gain);
            }

            p.process(&mut audio, 2);
            assert_eq!(audio.map(f32::to_bits), expected.map(f32::to_bits));
            assert_eq!(commands.slots(), QUEUE_CAPACITY);
            assert_eq!(p.graph.mix_revision(), 2);
            assert!(p.transport.playing());
            match trash.pop().unwrap() {
                Trash::Sources(t) if compound => {
                    assert!(t.applied);
                    assert_eq!(t.mix.installed_at, Some(at));
                    assert_eq!(p.graph.channel_ids(), [ChannelId(17)]);
                    assert_eq!(p.graph.pattern_length(), 480);
                }
                Trash::Mix(mix) if !compound => {
                    assert_eq!(mix.installed_at, Some(at));
                    assert!(mix.transition_ticket().is_none());
                    assert!(p.graph.transition_ticket().is_some());
                }
                _ => panic!("expected exactly one install receipt"),
            }
            assert!(trash.pop().is_err());
        }
    }

    #[cfg(not(loom))]
    #[test]
    fn panicking_live_worker_releases_its_claim_and_faults_the_whole_block() {
        use crate::mixer::live;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::{Duration, Instant};

        static WORKER_ENTERED: AtomicBool = AtomicBool::new(false);
        static WORKER_MARKED: AtomicBool = AtomicBool::new(false);
        fn panic_on_worker(job: usize, slot: usize) {
            if slot != 0 {
                WORKER_MARKED.store(in_audio_callback(), Ordering::Relaxed);
                WORKER_ENTERED.store(true, Ordering::Release);
                panic!("worker device fault");
            } else if job == 0 {
                let start = Instant::now();
                while !WORKER_ENTERED.load(Ordering::Acquire) {
                    assert!(
                        start.elapsed() < Duration::from_secs(5),
                        "worker rendezvous"
                    );
                    std::hint::spin_loop();
                }
            }
        }

        let (mut p, mut commands, mut trash) = processor();
        let (mut pool, runner) =
            live::LiveWorkerPool::start_for_test(SR, None, panic_on_worker).unwrap();
        let memory = Default::default();
        let (mix, _) = crate::controller::reroute_test_pair();
        p.graph.set_initial_mix(
            live::prepare_with_workers(&mix, SR, std::iter::empty(), &memory, Some(&mut pool))
                .unwrap(),
            1,
        );
        p.graph.start_workers(runner);
        p.graph.set_tone(true, 370.0, -6.0);

        let mut audio = [1.0; BLOCK * 2];
        let start = Instant::now();
        while !p.faulted {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "panic never reached the processor"
            );
            p.process(&mut audio, 2);
            assert!(audio.iter().all(|&sample| sample == 0.0));
        }
        assert!(WORKER_ENTERED.load(Ordering::Acquire));
        assert!(WORKER_MARKED.load(Ordering::Relaxed));
        assert_eq!(p.faults, 1);
        assert_eq!(p.successful_blocks, 0);

        // A graph replacement can immediately use the same runner. The failed
        // generation, including its panic payload, retires off-thread.
        let mut next = Box::new(Graph::new(SR, 0));
        next.set_tone(true, 370.0, -6.0);
        assert!(commands.push(Msg::ReplaceGraph(next)).is_ok());
        p.process(&mut audio, 2);
        assert!(!p.faulted);
        assert!(audio.iter().any(|&sample| sample != 0.0));
        assert!(matches!(trash.pop(), Ok(Trash::FaultedMix(_))));
        p.process(&mut audio, 2);
        assert!(matches!(trash.pop(), Ok(Trash::Graph(_))));
        let start = Instant::now();
        while pool.reclaim_pending_for_test() != 0 {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "claim was stranded"
            );
            std::thread::yield_now();
        }
    }

    #[cfg(not(loom))]
    #[test]
    fn invalid_live_worker_tokens_refuse_the_whole_transaction() {
        use crate::mixer::live;
        let (mut p, mut commands, mut trash) = processor();
        let (mut pool, runner) = live::LiveWorkerPool::start_for_test(SR, None, |_, _| {}).unwrap();
        let (mut foreign, _foreign_runner) =
            live::LiveWorkerPool::start_for_test(SR, None, |_, _| {}).unwrap();
        let memory = Default::default();
        let (mix, _) = crate::controller::reroute_test_pair();
        let prepare = |pool: &mut live::LiveWorkerPool| {
            live::prepare_with_workers(&mix, SR, std::iter::empty(), &memory, Some(pool)).unwrap()
        };
        let older = prepare(&mut pool);
        p.graph.set_initial_mix(prepare(&mut pool), 1);
        p.graph.start_workers(runner);
        for (replacement, base, graph_generation) in [
            (older, 1, 0),
            (prepare(&mut foreign), 1, 0),
            (prepare(&mut pool), 0, 0),
            (prepare(&mut pool), 1, 1),
        ] {
            let mut t = sources(graph_generation, base, vec![], vec![17]);
            t.mix.live = replacement;
            assert!(commands.push(Msg::Sources(t)).is_ok());
            p.process(&mut [0.0; 2 * BLOCK], 2);
            assert_eq!(p.graph.mix_revision(), 1);
            assert!(p.graph.channel_ids().is_empty());
            let Trash::Sources(returned) = trash.pop().unwrap() else {
                unreachable!()
            };
            assert!(returned.mix.live.as_ref().unwrap().staged.is_some());
            assert!(!returned.applied);
            assert!(returned.mix.installed_at.is_none());
        }
    }

    #[cfg(not(loom))]
    #[test]
    fn live_worker_registry_backpressure_preserves_the_controller_revision() {
        use crate::mixer::live;
        use std::time::{Duration, Instant};

        let (pool, runner) = live::LiveWorkerPool::start_for_test(SR, None, |_, _| {}).unwrap();
        let (mix, _) = crate::controller::reroute_test_pair();
        let (mut controller, mut processor) = crate::build_engine(
            crate::EngineConfig { sample_rate: SR },
            crate::EngineState {
                mix: mix.clone(),
                ..Default::default()
            },
            Some(pool),
            Some(runner),
        )
        .unwrap();
        let mut last = 0;
        loop {
            let result = controller.set_mix(mix.clone());
            assert!(
                last < 16,
                "registry must apply backpressure before the command queue fills"
            );
            match result {
                Ok(revision) => last = revision,
                Err(crate::ControlError::Full) => break,
                Err(other) => panic!("unexpected admission error: {other}"),
            }
        }
        assert_eq!(last, 15);
        assert_eq!(controller.mix_revision(), last);
        assert_eq!(processor.graph.mix_revision(), 0);
        processor.process(&mut [0.0; 2 * BLOCK], 2);
        assert_eq!(processor.graph.mix_revision(), last);
        let start = Instant::now();
        loop {
            controller.free_trash();
            match controller.set_mix(mix.clone()) {
                Ok(revision) => {
                    assert_eq!(revision, last + 1);
                    break;
                }
                Err(crate::ControlError::Full) => {
                    assert!(
                        start.elapsed() < Duration::from_secs(5),
                        "retired generations were stranded"
                    );
                    std::thread::yield_now();
                }
                Err(other) => panic!("unexpected admission error: {other}"),
            }
        }
    }

    #[test]
    fn mix_transition_parks_in_graph_behind_full_trash_and_unsent() {
        use crate::mixer::{MixSetup, live};
        let old = tone_mix();
        let MixSetup::Routed(mut dry) = old.clone() else {
            unreachable!()
        };
        dry.mixer.tracks[0].inserts.clear();
        dry.devices.clear();
        let dry = MixSetup::Routed(dry);
        for (old, dry) in [(old, dry), crate::controller::reroute_test_pair()] {
            let (mut p, mut commands, mut trash) = processor();
            let memory = Default::default();
            p.graph.set_initial_mix(
                live::prepare(&old, SR, std::iter::empty(), &memory).unwrap(),
                1,
            );
            let changes = live::plan(&old, &dry, SR, &memory).unwrap();
            let ticket = live::TransitionTicket {
                generation: 0,
                revision: 2,
            };
            let mut install = live::MixInstall {
                base: 1,
                generation: 0,
                revision: 2,
                live: live::prepare(&dry, SR, std::iter::empty(), &memory).unwrap(),
                changes,
                transition: None,
                installed_at: None,
            };
            install
                .prepare_transition(&old, &dry, SR, &memory, || true)
                .unwrap();
            let msg = Msg::SetMix(Box::new(install));
            p.discard(Trash::Pattern(Box::default()));
            assert!(commands.push(msg).is_ok());
            let mut audio = [0.0; BLOCK * 2];
            for _ in 0..6 {
                p.process(&mut audio, 2);
            }
            assert!(p.graph.transition_ticket() == Some(ticket));
            assert!(
                matches!(p.unsent, Some(Trash::Mix(ref install)) if install.transition_ticket().is_none())
            );
            assert!(matches!(trash.pop(), Ok(Trash::Pattern(_))));
            p.process(&mut audio, 2);
            assert!(p.graph.transition_ticket().is_none());
            assert!(matches!(p.unsent, Some(Trash::MixTransition(_))));
            let receipt = trash.pop().unwrap();
            assert!(matches!(&receipt, Trash::Mix(m) if m.installed_at.is_some()));
            assert!(receipt.transition_ticket().is_none());
            p.process(&mut audio, 2);
            assert!(p.unsent.is_none());
            let returned = trash.pop().unwrap();
            assert!(matches!(returned, Trash::MixTransition(_)));
            assert!(returned.transition_ticket() == Some(ticket));
        }
    }

    fn compensated_duck_pair() -> (crate::mixer::MixSetup, crate::mixer::MixSetup) {
        use crate::mixer::*;
        let edited = MixerTrackId(1);
        let anchor = MixerTrackId(2);
        let delay = InsertId(20);
        let first = InsertId(21);
        let second = InsertId(22);
        let inserted = InsertId(23);
        let slot = |id, kind| describe_builtin_insert(id, kind).unwrap();
        let device = |insert, kind: &str| InsertDevice {
            insert,
            kind: kind.into(),
            seed: 0,
            params: vec![],
        };
        let dry = RoutedMix {
            mixer: Mixer {
                tracks: vec![
                    Track {
                        id: edited,
                        output: Some(MASTER),
                        inserts: vec![slot(delay, "delay")],
                    },
                    Track {
                        id: anchor,
                        output: Some(MASTER),
                        inserts: vec![slot(first, "limiter"), slot(second, "limiter")],
                    },
                    Track {
                        id: MASTER,
                        output: None,
                        inserts: vec![],
                    },
                ],
                sources: vec![Source {
                    id: SourceId::System(SystemSource::Tone),
                    destination: edited,
                }],
                ..Mixer::default()
            },
            gains: vec![],
            devices: vec![
                device(delay, "delay"),
                device(first, "limiter"),
                device(second, "limiter"),
            ],
        };
        let mut wet = dry.clone();
        wet.mixer.tracks[0]
            .inserts
            .insert(0, slot(inserted, "limiter"));
        wet.devices.push(device(inserted, "limiter"));
        (MixSetup::Routed(dry), MixSetup::Routed(wet))
    }

    fn recording_fade_mixes() -> (crate::mixer::RoutedMix, crate::mixer::RoutedMix) {
        use crate::mixer::{MixSetup, MixerTrackId, Source, SourceId};
        let (MixSetup::Routed(mut old), MixSetup::Routed(mut new)) = compensated_duck_pair() else {
            unreachable!();
        };
        for mix in [&mut old, &mut new] {
            // The note follows the parallel path fixing Master arrival, not the ducked feed.
            mix.mixer.sources.push(Source {
                id: SourceId::Channel(1),
                destination: MixerTrackId(2),
            });
        }
        (old, new)
    }

    fn recording_fade_engine(
        old: crate::mixer::RoutedMix,
        bpm: f32,
    ) -> (crate::Controller, AudioProcessor) {
        use crate::mixer::MixSetup;
        use crate::{EngineConfig, EngineState, engine_with};
        use grooviq_dsp::sampler::{PARAM_IDS, SPEC};

        let mut params: Vec<_> = SPEC.iter().map(|(_, _, default)| *default).collect();
        for (id, value) in [("one_shot", 0.0), ("declick", 0.0), ("release", 1.0)] {
            params[PARAM_IDS.iter().position(|name| *name == id).unwrap()] = value;
        }
        let sample = std::sync::Arc::new(SampleBuf {
            rate: SR,
            l: vec![0.125; 4096],
            r: vec![0.125; 4096],
        });
        let (mut control, processor) = engine_with(
            EngineConfig { sample_rate: SR },
            EngineState {
                bpm,
                channels: vec![ChannelSetup::sampler(
                    ChannelId(1),
                    Some(sample),
                    params,
                    ChannelMix::default(),
                )],
                mix: MixSetup::Routed(old),
                ..EngineState::default()
            },
        );
        control.send(Command::SetRecording { on: true }).unwrap();
        control.send(Command::Play).unwrap();
        (control, processor)
    }

    fn recording_fade_note(on: bool) -> Command {
        Command::ChannelNote {
            channel: ChannelId(1),
            key: 60,
            velocity: 1.0,
            on,
            id: NoteId(42),
        }
    }

    fn render_recording_to(
        processor: &mut AudioProcessor,
        control: &mut crate::Controller,
        frame: u64,
    ) {
        assert!(frame >= processor.clock && (frame - processor.clock).is_multiple_of(BLOCK as u64));
        let mut audio = [0.0; BLOCK * 2];
        while processor.clock < frame {
            rtsan_standalone::realtime_enter();
            processor.process(&mut audio, 2);
            rtsan_standalone::realtime_exit();
            control.free_trash();
        }
    }

    #[test]
    fn fade_records_late_off_at_playback_when_the_queue_stays_busy() {
        use crate::mixer::MixSetup;

        const EDIT: u64 = 3200;
        let (old, new) = recording_fade_mixes();
        let (mut control, mut processor) = recording_fade_engine(old, 120.0);
        render_recording_to(&mut processor, &mut control, EDIT);
        assert_eq!(control.set_mix(MixSetup::Routed(new)).unwrap(), 1);
        render_recording_to(&mut processor, &mut control, EDIT + 128);
        assert!(processor.graph.has_pending_main_fade());
        control.send(recording_fade_note(true)).unwrap();
        control
            .send_at(EDIT + 384, Command::SetTempo { bpm: 120.0 })
            .unwrap();
        render_recording_to(&mut processor, &mut control, EDIT + 320);
        assert_eq!(processor.graph.mix_revision(), 1);
        assert!(!control.commands_drained());

        control.send(recording_fade_note(false)).unwrap();
        render_recording_to(&mut processor, &mut control, EDIT + 384);
        // Keep the off waiting for a channel slot once the timed command is due.
        for _ in 0..CHANNEL_EVENTS {
            assert!(processor.graph.channel_note(
                ChannelId(1),
                NoteEvent {
                    offset: 0,
                    key: 60,
                    velocity: 0.0,
                    on: false,
                    slide: false,
                    id: 99,
                }
            ));
        }
        render_recording_to(&mut processor, &mut control, EDIT + 448);
        let mut edges = Vec::new();
        assert_eq!(control.take_recorded(&mut edges), 1);
        assert!(!control.commands_drained());

        render_recording_to(&mut processor, &mut control, EDIT + 512);
        assert!(control.commands_drained());
        assert_eq!(control.take_recorded(&mut edges), 1);
        assert_recorded_pair(&edges, (133, 145));
        assert_eq!(control.record_dropped(), 0);
        assert_eq!(control.live().faults, 0);
    }

    #[test]
    fn fade_records_with_a_fresh_hold_after_the_first_ticket_retires() {
        use crate::mixer::MixSetup;

        const EDIT: u64 = 3200;
        const STEP: u64 = BLOCK as u64;
        const SECOND_ARM: u64 = EDIT + 12 * STEP;
        const SECOND_INSTALL: u64 = SECOND_ARM + 4 * STEP;
        let (old, new) = recording_fade_mixes();
        let (mut control, mut processor) = recording_fade_engine(old.clone(), 120.0);
        render_recording_to(&mut processor, &mut control, EDIT);
        assert_eq!(control.set_mix(MixSetup::Routed(new)).unwrap(), 1);
        render_recording_to(&mut processor, &mut control, EDIT + 128);
        assert!(processor.graph.has_pending_main_fade());
        // Keep the FIFO occupied until after the first transition's ticket retires.
        control
            .send_at(SECOND_ARM, Command::SetTempo { bpm: 120.0 })
            .unwrap();
        render_recording_to(&mut processor, &mut control, SECOND_ARM - STEP);
        assert_eq!(processor.graph.mix_revision(), 1);
        assert!(processor.graph.transition_ticket().is_none());
        assert!(!control.commands_drained());

        assert_eq!(control.set_mix(MixSetup::Routed(old)).unwrap(), 2);
        render_recording_to(&mut processor, &mut control, SECOND_ARM + STEP);
        assert_eq!(processor.graph.mix_revision(), 1);
        assert!(processor.graph.has_pending_main_fade());
        control.send(recording_fade_note(true)).unwrap();
        // Ordinary draining cannot reach the off before this timed command's block.
        control
            .send_at(SECOND_ARM + 3 * STEP, Command::SetTempo { bpm: 120.0 })
            .unwrap();
        render_recording_to(&mut processor, &mut control, SECOND_ARM + 2 * STEP);
        control.send(recording_fade_note(false)).unwrap();
        render_recording_to(&mut processor, &mut control, SECOND_INSTALL);
        assert_eq!(processor.graph.mix_revision(), 1);
        let mut edges = Vec::new();
        assert_eq!(control.take_recorded(&mut edges), 0);

        render_recording_to(&mut processor, &mut control, SECOND_INSTALL + STEP);
        assert_eq!(processor.graph.mix_revision(), 2);
        assert!(control.commands_drained());
        assert_eq!(control.take_recorded(&mut edges), 2);
        assert_recorded_pair(&edges, (161, 166));
        assert_eq!(control.record_dropped(), 0);
        assert_eq!(control.live().faults, 0);
    }

    fn record_during_compensated_edit(
        fades: bool,
        (on_after_edit, off_after_edit): (u64, u64),
        on_offset: u64,
        (initial_bpm, queued_bpm): (f32, Option<f32>),
    ) -> Vec<crate::RecordEvent> {
        use crate::mixer::{MixSetup, MixerTrackId, TrackGain};

        const EDIT: u64 = 3200;
        const FADE_INSTALL: u64 = 256;
        const TEMPO_POST: u64 = 64;
        const MASTER_LATENCY: u64 = 142;
        let (old, mut new) = recording_fade_mixes();
        if !fades {
            // Explicit unity on the silent edited feed makes this an ordinary install,
            // while keeping the same device graph, note routing and Master arrival.
            new.gains.push(TrackGain {
                track: MixerTrackId(1),
                left: 1.0,
                right: 1.0,
            });
        }
        let (mut control, mut processor) = recording_fade_engine(old, initial_bpm);
        assert_eq!(processor.graph.mix_revision(), 0);
        assert_eq!(processor.live.output_latency_frames(), 0);
        let master_latency = |processor: &AudioProcessor| {
            processor
                .graph
                .mixer_kernel()
                .and_then(|kernel| kernel.master_latency_frames())
        };
        assert_eq!(master_latency(&processor), Some(MASTER_LATENCY));
        let expected_install = if fades { FADE_INSTALL } else { 0 };
        let expected_on = on_after_edit.max(expected_install);
        let expected_off = off_after_edit.max(expected_install);
        let mut recorded = Vec::new();
        let mut install = None;
        let mut tempo_installed = None;
        let mut on_processed_at = None;
        let mut off_processed_at = None;
        let mut first_pcm = None;
        let mut revision = None;
        for block in (0..EDIT + 512).step_by(BLOCK) {
            assert_eq!(processor.clock, block);
            if block == EDIT {
                revision = Some(control.set_mix(MixSetup::Routed(new.clone())).unwrap());
            }
            if block == EDIT + TEMPO_POST
                && let Some(bpm) = queued_bpm
            {
                control.send(Command::SetTempo { bpm }).unwrap();
            }
            if block == EDIT + on_after_edit {
                assert_eq!(processor.graph.has_pending_main_fade(), fades);
                if on_offset == 0 {
                    control.send(recording_fade_note(true)).unwrap();
                } else {
                    control
                        .send_at(block + on_offset, recording_fade_note(true))
                        .unwrap();
                }
            }
            if block == EDIT + off_after_edit {
                assert_eq!(
                    processor.graph.has_pending_main_fade(),
                    fades && off_after_edit <= FADE_INSTALL,
                );
                control.send(recording_fade_note(false)).unwrap();
            }
            let mut audio = [0.0; BLOCK * 2];
            rtsan_standalone::realtime_enter();
            processor.process(&mut audio, 2);
            rtsan_standalone::realtime_exit();
            if install.is_none() && revision == Some(processor.graph.mix_revision()) {
                install = Some(block - EDIT);
            }
            if tempo_installed.is_none() && queued_bpm == Some(processor.transport.bpm()) {
                tempo_installed = Some(block - EDIT);
            }
            control.free_trash();
            let previous = recorded.len();
            control.take_recorded(&mut recorded);
            for event in &recorded[previous..] {
                match event {
                    crate::RecordEvent::Note { on: true, .. } => {
                        assert!(on_processed_at.replace(block - EDIT).is_none());
                    }
                    crate::RecordEvent::Note { on: false, .. } => {
                        assert!(off_processed_at.replace(block - EDIT).is_none());
                    }
                    _ => panic!("unexpected event {event:?}"),
                }
            }
            if first_pcm.is_none() {
                first_pcm = audio
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .position(|pair| pair.iter().any(|sample| sample.abs() > 0.00001))
                    .map(|offset| block + offset as u64 - EDIT);
            }
        }
        assert_eq!(install, Some(expected_install));
        assert_eq!(
            tempo_installed,
            queued_bpm.map(|_| TEMPO_POST.max(expected_install)),
        );
        assert_eq!(on_processed_at, Some(expected_on));
        assert_eq!(off_processed_at, Some(expected_off));
        let audible_on = expected_on.max(on_after_edit + on_offset);
        assert_eq!(first_pcm, Some(audible_on + MASTER_LATENCY));
        assert_eq!(master_latency(&processor), Some(MASTER_LATENCY));
        assert_eq!(control.live().faults, 0);
        assert_eq!(control.record_dropped(), 0);
        recorded
    }

    fn assert_recorded_pair(recorded: &[crate::RecordEvent], (on_tick, off_tick): (u64, u64)) {
        use crate::{ChannelId, NoteId, RecordEvent};

        let [
            RecordEvent::Note { tick: on, .. },
            RecordEvent::Note { tick: off, .. },
        ] = recorded
        else {
            panic!("expected two recorded note edges, got {recorded:?}");
        };
        assert!(
            on <= off,
            "recorded tick {off} precedes the note-on tick {on}",
        );
        assert!(
            on < off || on_tick == off_tick,
            "tap collapsed from expected ticks {on_tick}/{off_tick} to {on}/{off}",
        );
        let event = |on, tick| RecordEvent::Note {
            channel: ChannelId(1),
            key: 60,
            velocity: 1.0,
            on,
            tick,
            position: tick as u32,
            take: 1,
            id: NoteId(42),
        };
        assert_eq!(recorded, [event(true, on_tick), event(false, off_tick)]);
    }

    fn assert_fade_records_ordinary_ticks(posted: (u64, u64), ticks: (u64, u64), on_offset: u64) {
        let ordinary = record_during_compensated_edit(false, posted, on_offset, (120.0, None));
        let faded = record_during_compensated_edit(true, posted, on_offset, (120.0, None));
        assert_recorded_pair(&ordinary, ticks);
        assert_recorded_pair(&faded, ticks);
        assert_eq!(faded, ordinary);
    }

    #[test]
    fn fade_records_held_ons_and_offs_posted_after_install() {
        for (on, tick) in [(64, 130), (128, 133), (192, 135)] {
            assert_fade_records_ordinary_ticks((on, 384), (tick, 143), 0);
        }
    }

    #[test]
    fn fade_records_both_edges_of_a_held_tap() {
        assert_fade_records_ordinary_ticks((64, 128), (130, 133), 0);
    }

    #[test]
    fn fade_records_tap_crossing_install_boundary() {
        assert_fade_records_ordinary_ticks((192, 256), (135, 138), 0);
    }

    #[test]
    fn fade_records_with_ordinary_due_frame_and_fifo_clamps() {
        // The untimed off reaches the FIFO behind an on scheduled 36 frames into
        // the block. The ordinary callback clamps both edges to that later offset.
        assert_fade_records_ordinary_ticks((64, 64), (132, 132), 36);
    }

    #[test]
    fn fade_records_through_the_tempo_that_actually_played() {
        for (next_bpm, posted, ordinary, faded) in [
            // Both edges were posted before the delayed tempo change took effect.
            (60.0, (128, 192), (131, 133), (133, 135)),
            // The off arrives after install. Applying the hypothetical early tempo
            // to just the held on would put it at 147, after the actual off at 146.
            (400.0, (192, 320), (147, 164), (135, 146)),
        ] {
            let tempo = (120.0, Some(next_bpm));
            assert_recorded_pair(
                &record_during_compensated_edit(false, posted, 0, tempo),
                ordinary,
            );
            assert_recorded_pair(
                &record_during_compensated_edit(true, posted, 0, tempo),
                faded,
            );
        }
    }

    #[test]
    fn fade_records_equal_ticks_when_distinct_frames_share_a_tick() {
        // At 20 BPM one tick spans 150 frames. Both frame 3328 and frame 3392
        // are in tick 22 even though the edges were posted a block apart.
        for fades in [false, true] {
            let events = record_during_compensated_edit(fades, (128, 192), 0, (20.0, None));
            assert_recorded_pair(&events, (22, 22));
        }
    }

    fn compensated_install(
        old: &crate::mixer::MixSetup,
        new: &crate::mixer::MixSetup,
        memory: &crate::mixer::memory::MixerMemory,
        pool: Option<&mut crate::mixer::live::LiveWorkerPool>,
    ) -> Box<crate::mixer::live::MixInstall> {
        use crate::mixer::live;
        let mut install = Box::new(live::MixInstall {
            generation: 0,
            base: 1,
            revision: 2,
            live: live::prepare_with_workers(new, SR, std::iter::empty(), memory, pool).unwrap(),
            changes: live::plan(old, new, SR, memory).unwrap(),
            transition: None,
            installed_at: None,
        });
        install
            .prepare_transition(old, new, SR, memory, || true)
            .unwrap();
        install
    }

    #[test]
    fn compensated_duck_before_install_keeps_the_old_aligned_meter() {
        use crate::InsertMeterTarget;
        use crate::insert_meter::SAMPLE_READS;
        use crate::mixer::live::{self, RenderTransition};
        use crate::mixer::{InsertBypass, MixSetup, MixerControls};

        let (MixSetup::Routed(dry), MixSetup::Routed(wet)) = compensated_duck_pair() else {
            unreachable!()
        };
        let track = &wet.mixer.tracks[0];
        let target = InsertMeterTarget {
            track: track.id,
            insert: track.inserts[0].id,
        };
        let old = MixSetup::Controlled {
            mix: wet,
            controls: MixerControls {
                bypass: vec![InsertBypass {
                    insert: target.insert,
                    bypassed: true,
                }],
                ..MixerControls::default()
            },
        };
        let next = MixSetup::Controlled {
            mix: dry,
            controls: MixerControls::default(),
        };
        let memory = Default::default();
        let mut previous = live::prepare(&old, SR, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        let install = compensated_install(&old, &next, &memory, None);
        let (left, right) = previous.sources.block_mut(0);
        left.fill(0.25);
        right.fill(-0.125);
        let clock = TransportClock::new(SR, 120.0);
        let (mut left, mut right) = ([0.0; BLOCK], [0.0; BLOCK]);
        for frame in [0, BLOCK as u64] {
            previous
                .kernel
                .render_pulled(
                    &clock.host(frame, 0, 0, false, None),
                    &previous.sources,
                    &mut left,
                    &mut right,
                )
                .unwrap();
        }

        let frame = 2 * BLOCK as u64;
        let (fade, install_at) = install.compensated_fade(&previous, frame).unwrap();
        assert_eq!(
            install_at - frame,
            (ramp_len(SR) as u64).div_ceil(BLOCK as u64) * BLOCK as u64,
        );
        let mut capture = InsertCapture {
            target,
            peaks: None,
        };
        SAMPLE_READS.set(0);
        previous
            .kernel
            .render_pulled_with_live_transition(
                &clock.host(frame, 0, 0, false, None),
                &previous.sources,
                &mut left,
                &mut right,
                Some(&mut capture),
                Some(RenderTransition::BeforeInstall(fade)),
            )
            .unwrap();
        let peaks = capture.peaks.expect("the warm old path is still meterable");
        assert_eq!(peaks.before, [0.25, 0.125]);
        assert_eq!(peaks.after, peaks.before);
        assert_eq!(SAMPLE_READS.get(), 4 * BLOCK);
    }

    #[test]
    fn compensated_duck_does_not_reserve_when_removal_changes_master_arrival() {
        use crate::mixer::{MixSetup, describe_builtin_insert, live};
        let (MixSetup::Routed(mut dry), MixSetup::Routed(mut wet)) = compensated_duck_pair() else {
            unreachable!()
        };
        for mix in [&mut wet, &mut dry] {
            let anchor = &mut mix.mixer.tracks[1].inserts;
            let removed = anchor.pop().unwrap().id;
            let retained = anchor[0].id;
            anchor[0] = describe_builtin_insert(retained, "saturation").unwrap();
            mix.devices.retain(|device| device.insert != removed);
            mix.devices
                .iter_mut()
                .find(|device| device.insert == retained)
                .unwrap()
                .kind = "saturation".into();
        }
        let (old, new) = (MixSetup::Routed(wet), MixSetup::Routed(dry));
        let memory = Default::default();
        let prior = live::prepare(&old, SR, std::iter::empty(), &memory)
            .unwrap()
            .unwrap();
        assert_eq!(prior.kernel.master_latency_frames(), Some(71));
        let install = compensated_install(&old, &new, &memory, None);
        assert_eq!(
            install
                .live
                .as_ref()
                .unwrap()
                .kernel
                .master_latency_frames(),
            Some(49),
        );
        assert!(
            install.transition_ticket().is_none(),
            "a 49-frame anchor cannot sustain the outgoing 71-frame arrival",
        );
    }

    #[test]
    fn compensated_duck_waits_for_unsent_then_installs_and_returns_the_exact_ticket() {
        use crate::mixer::live;
        let (old, new) = compensated_duck_pair();
        let (mut p, mut commands, mut trash) = processor();
        let memory = Default::default();
        p.graph.set_initial_mix(
            live::prepare(&old, SR, std::iter::empty(), &memory).unwrap(),
            1,
        );
        let install = compensated_install(&old, &new, &memory, None);
        let ticket = install.transition_ticket();
        assert!(ticket.is_some());
        p.discard(Trash::Pattern(Box::default()));
        p.discard(Trash::Pattern(Box::default()));
        assert!(commands.push(Msg::SetMix(install)).is_ok());
        assert!(commands.push(cmd(Command::Play)).is_ok());
        let mut pcm = [0.0; 2 * BLOCK];
        p.process(&mut pcm, 2);
        assert!(!p.graph.has_pending_main_fade());
        assert_eq!(p.graph.mix_revision(), 1);
        assert!(!p.transport.playing());
        assert!(matches!(trash.pop(), Ok(Trash::Pattern(_))));

        let arm = p.clock;
        let ramp_blocks = (ramp_len(SR) as usize).div_ceil(BLOCK);
        for _ in 0..ramp_blocks {
            p.process(&mut pcm, 2);
            assert!(p.graph.has_pending_main_fade());
            assert_eq!(p.graph.mix_revision(), 1);
            assert!(p.graph.transition_ticket().is_none());
            assert_eq!(commands.slots(), QUEUE_CAPACITY - 2);
        }
        assert!(!p.transport.playing());
        let boundary = arm + (ramp_blocks * BLOCK) as u64;
        p.process(&mut pcm, 2);
        assert!(p.transport.playing());
        assert_eq!(p.graph.mix_revision(), 2);
        assert!(!p.graph.has_pending_main_fade());
        assert!(p.graph.transition_ticket() == ticket);
        assert!(matches!(&p.unsent, Some(Trash::Mix(m))
            if m.installed_at == Some(boundary) && m.live.is_some() && m.transition_ticket().is_none()));
        assert!(matches!(trash.pop(), Ok(Trash::Pattern(_))));
        for _ in 0..8 {
            p.process(&mut pcm, 2);
        }
        let receipt = trash.pop().unwrap();
        assert!(matches!(receipt, Trash::Mix(m) if m.installed_at == Some(boundary)));
        assert!(matches!(&p.unsent, Some(owner) if owner.transition_ticket() == ticket));
        p.process(&mut pcm, 2);
        let returned = trash.pop().unwrap();
        assert!(matches!(&returned, Trash::MixTransition(_)));
        assert!(returned.transition_ticket() == ticket);
    }

    #[test]
    fn compensated_duck_demotion_retires_at_the_ordinary_boundary() {
        use crate::mixer::{MixSetup, live};
        for reason in ["detach", "fault", "stale", "mismatch"] {
            let (old, new) = compensated_duck_pair();
            let mut actual = old.clone();
            if reason == "mismatch" {
                let MixSetup::Routed(mix) = &mut actual else {
                    unreachable!()
                };
                // The old fixed producer is absent in this prepared graph.
                mix.mixer.tracks.remove(1);
                mix.devices.truncate(1);
            }
            let (mut p, mut commands, mut trash) = processor();
            let memory = Default::default();
            p.graph.set_initial_mix(
                live::prepare(&actual, SR, std::iter::empty(), &memory).unwrap(),
                1,
            );
            let mut install = compensated_install(&old, &new, &memory, None);
            let ticket = install.transition_ticket();
            assert!(ticket.is_some());
            if reason == "stale" {
                install.base = 0;
            }
            assert!(commands.push(Msg::SetMix(install)).is_ok());
            let mut pcm = [0.0; 2 * BLOCK];
            let expected = match reason {
                "detach" | "fault" => {
                    p.process(&mut pcm, 2);
                    assert!(p.graph.has_pending_main_fade());
                    assert!(trash.pop().is_err());
                    if reason == "fault" {
                        p.fault();
                    }
                    // Settle a parked processor without an audio callback.
                    assert!(p.recovery_prefix_step());
                    (reason == "detach").then_some(BLOCK as u64)
                }
                _ => {
                    p.process(&mut pcm, 2);
                    (reason == "mismatch").then_some(0)
                }
            };
            assert!(!p.graph.has_pending_main_fade(), "{reason}");
            assert!(p.graph.transition_ticket().is_none(), "{reason}");
            let Ok(Trash::Mix(receipt)) = trash.pop() else {
                panic!("{reason}")
            };
            assert_eq!(receipt.installed_at, expected, "{reason}");
            assert!(receipt.transition_ticket() == ticket, "{reason}");
        }
    }

    #[cfg(not(loom))]
    #[test]
    fn compensated_duck_waits_for_a_held_kernel_and_renders_serially() {
        use crate::mixer::live;
        static GATE: WorkerGate = WorkerGate::new();
        let (old, new) = compensated_duck_pair();
        let (mut p, mut commands, mut trash) = processor();
        let (mut pool, runner) =
            live::LiveWorkerPool::start_for_test(SR, None, |job, slot| GATE.job(job, slot))
                .unwrap();
        let _release = ReleaseWorker(&GATE);
        let memory = Default::default();
        p.graph.set_initial_mix(
            live::prepare_with_workers(&old, SR, std::iter::empty(), &memory, Some(&mut pool))
                .unwrap(),
            1,
        );
        p.graph.start_workers(runner);
        let install = compensated_install(&old, &new, &memory, Some(&mut pool));
        assert!(install.transition_ticket().is_some());
        let mut pcm = [0.0; 2 * BLOCK];
        GATE.arm();
        p.process(&mut pcm, 2);
        assert!(GATE.claimed());
        assert!(p.graph.worker_holds_mix());
        assert!(commands.push(Msg::SetMix(install)).is_ok());
        p.process(&mut pcm, 2);
        assert!(!p.graph.has_pending_main_fade());
        assert!(trash.pop().is_err());
        GATE.release();
        wait_for_worker(|| {
            p.recover_mixer();
            !p.graph.worker_holds_mix()
        });
        // A new worker claim here would park the kernel again. The queued fade needs
        // the canonical serial gather while the installed transition is still absent.
        GATE.arm();
        p.process(&mut pcm, 2);
        assert!(p.graph.has_pending_main_fade());
        assert!(!GATE.claimed());
        assert!(!p.graph.worker_holds_mix());
        assert!(p.graph.transition_ticket().is_none());
        assert_eq!(p.graph.mix_revision(), 1);
        assert!(trash.pop().is_err());
    }

    /// The retired envelope: whether it installed, and whether it carries a mix.
    fn retired(trash: &mut Consumer<Trash>) -> (bool, bool) {
        match trash.pop() {
            Ok(Trash::Mix(m)) => (m.installed_at.is_some(), m.live.is_some()),
            _ => panic!("a mix install always retires its envelope"),
        }
    }

    #[test]
    fn stale_or_foreign_mix_installs_are_refused_whole() {
        let (mut p, mut commands, mut trash) = processor();
        let mut buf = [0.0; BLOCK * 2];
        // Prepared against a revision the graph does not run.
        assert!(commands.push(install(0, 5, 6)).is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 0);
        assert_eq!(retired(&mut trash), (false, true));
        // Prepared for another generation (rate).
        assert!(commands.push(install(1, 0, 1)).is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 0);
        assert_eq!(retired(&mut trash), (false, true));
        // A faulted graph takes nothing; its replacement carries the mirrored mix.
        p.faulted = true;
        assert!(commands.push(install(0, 0, 1)).is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 0);
        assert_eq!(retired(&mut trash), (false, true));
        p.faulted = false;
        // Current: installs, and the leaving LegacyDirect (no mix) retires.
        assert!(commands.push(install(0, 0, 1)).is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 1);
        assert_eq!(retired(&mut trash), (true, false));
        // The next one carries the displaced routed mix back, never dropping it here.
        assert!(commands.push(install(0, 1, 2)).is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 2);
        assert_eq!(retired(&mut trash), (true, true));
    }

    #[test]
    fn insert_meter_does_no_sample_reads_for_pending_revisions_or_expired_selection() {
        use crate::InsertMeterTarget;
        use crate::insert_meter::SAMPLE_READS;
        use crate::mixer::{InsertId, MASTER};
        use std::num::NonZeroU64;

        let (mut p, mut commands, mut trash) = processor();
        let shared = Arc::clone(&p.live);
        let target = InsertMeterTarget {
            track: MASTER,
            insert: InsertId(1),
        };
        let poll = |revision| {
            shared.insert_meter.poll(
                target,
                NonZeroU64::MIN,
                MeterGraph { revision, epoch: 0 },
                shared.frame_clock(),
                2 * BLOCK as u64,
            )
        };
        let mut buf = [0.0; 2 * BLOCK];
        let mut render = |p: &mut AudioProcessor, reads| {
            SAMPLE_READS.set(0);
            p.process(&mut buf, 2);
            assert_eq!(SAMPLE_READS.get(), reads);
        };

        assert!(commands.push(install(0, 0, 1)).is_ok());
        assert!(poll(1).is_none());
        render(&mut p, 4 * BLOCK);
        assert!(poll(1).is_some());
        // The rejected install must retire, but the trash queue is full. The new selection
        // expects revision 2 while revision 1 still contains the same target.
        assert!(commands.push(install(0, 99, 100)).is_ok());
        assert!(commands.push(install(0, 1, 2)).is_ok());
        assert!(poll(2).is_none());
        render(&mut p, 0);
        assert!(p.unsent.is_some());
        assert_eq!(p.graph.mix_revision(), 1);
        assert_eq!(retired(&mut trash), (true, false));

        render(&mut p, 4 * BLOCK);
        assert_eq!(p.graph.mix_revision(), 2);
        render(&mut p, 0); // Selection's deadline was the end of the previous block.
        assert!(poll(2).is_none());
        p.fault();
        render(&mut p, 0); // A faulted mix can still be parked behind full trash.
        assert!(poll(2).is_none());
    }

    fn synth_node(id: u32) -> Box<ChannelNode> {
        let setup = ChannelSetup::synth(ChannelId(id), vec![], ChannelMix::default());
        Box::new(ChannelNode::new(SR, ramp_len(SR), &setup, false))
    }

    fn sources(
        generation: u64,
        base: u64,
        removes: Vec<ChannelId>,
        adds: Vec<u32>,
    ) -> Box<crate::command::SourceTransaction> {
        let Msg::SetMix(mix) = install(generation, base, base + 1) else {
            unreachable!()
        };
        Box::new(crate::command::SourceTransaction {
            removes,
            adds: adds.into_iter().map(|id| Some(synth_node(id))).collect(),
            timeline: Some(Box::new(crate::command::TimelineInstall {
                update: crate::TimelineUpdate {
                    pattern: Box::new(PatternData {
                        length: 480,
                        notes: vec![],
                    }),
                    song: Box::default(),
                    bpm: 90.0,
                    mode: crate::PlaybackMode::Pattern,
                    region: None,
                    remove_channel: None,
                },
                notes: Default::default(),
                mode_changed: false,
                loop_changed: false,
            })),
            mix: *mix,
            applied: false,
        })
    }

    fn retired_sources(trash: &mut Consumer<Trash>) -> (bool, usize) {
        match trash.pop() {
            Ok(Trash::Sources(t)) => (t.applied, t.adds.iter().flatten().count()),
            _ => panic!("a source transaction always retires its envelope"),
        }
    }

    #[test]
    fn a_source_transaction_applies_whole_or_not_at_all() {
        let (mut p, mut commands, mut trash) = processor();
        let mut buf = [0.0; BLOCK * 2];
        assert!(p.graph.add_channel(synth_node(1)).is_none());
        assert!(p.graph.add_channel(synth_node(2)).is_none());
        let state = |p: &AudioProcessor| {
            (
                p.graph.channel_ids(),
                p.graph.pattern_length(),
                p.graph.mix_revision(),
            )
        };
        let before = state(&p);
        // Stale base, foreign generation, an ID still taken, an absent removal, a faulted
        // graph: each refused before any part (sources, timeline, mix) changes.
        for (t, faulted, adds) in [
            (sources(0, 4, vec![ChannelId(1)], vec![1]), false, 1),
            (sources(3, 0, vec![ChannelId(1)], vec![1]), false, 1),
            (sources(0, 0, vec![], vec![2]), false, 1),
            (sources(0, 0, vec![ChannelId(9)], vec![]), false, 0),
            (sources(0, 0, vec![ChannelId(1)], vec![1]), true, 1),
        ] {
            p.faulted = faulted;
            assert!(commands.push(Msg::Sources(t)).is_ok());
            p.process(&mut buf, 2);
            p.faulted = false;
            assert_eq!(state(&p), before);
            let (applied, held) = retired_sources(&mut trash);
            assert!(!applied);
            assert_eq!(held, adds, "refused nodes come back");
        }
        // Replace 1 (it fades), add 3, new timeline and mix: one boundary.
        assert!(
            commands
                .push(Msg::Sources(sources(0, 0, vec![ChannelId(1)], vec![1, 3])))
                .is_ok()
        );
        p.process(&mut buf, 2);
        assert_eq!(
            p.graph.channel_ids(),
            vec![ChannelId(1), ChannelId(2), ChannelId(3)]
        );
        assert_eq!((p.graph.pattern_length(), p.graph.mix_revision()), (480, 1));
        assert_eq!(retired_sources(&mut trash), (true, 0));
    }

    #[test]
    fn a_short_or_full_fade_budget_refuses_the_whole_callback_edit() {
        for (room, detached) in [(1, false), (0, false), (0, true)] {
            let (mut p, mut commands, mut trash) = processor();
            let mut buf = [0.0; BLOCK * 2];
            for id in 0..(crate::graph::MAX_LEAVING - room) as u32 {
                assert!(p.graph.add_channel(synth_node(id)).is_none());
                p.graph.remove_channel(ChannelId(id));
            }
            let ids = [ChannelId(1000), ChannelId(1001)];
            for id in ids {
                assert!(p.graph.add_channel(synth_node(id.0)).is_none());
            }
            let before = (
                p.graph.pattern_length(),
                p.graph.mix_revision(),
                p.transport.bpm(),
                p.graph.playback_mode,
            );
            let mut transaction = sources(0, 0, ids.to_vec(), vec![1000, 1002]);
            let install = transaction.timeline.as_mut().unwrap();
            install.update.mode = crate::PlaybackMode::Song;
            install.mode_changed = true;
            assert!(commands.push(Msg::Sources(transaction)).is_ok());
            if room == 0 {
                let t = sources(0, 0, vec![ids[0]], vec![]);
                let mut timeline = t.timeline.unwrap();
                timeline.mode_changed = true;
                timeline.update.remove_channel = Some(ids[0]);
                timeline.update.mode = crate::PlaybackMode::Song;
                assert!(commands.push(Msg::RemoveChannel(ids[1])).is_ok());
                assert!(commands.push(Msg::Timeline(timeline)).is_ok());
            }
            if detached {
                for _ in 0..3 {
                    assert!(p.recovery_prefix_step());
                }
            } else {
                rtsan_standalone::realtime_enter();
                p.process(&mut buf, 2);
                rtsan_standalone::realtime_exit();
            }
            assert_eq!(commands.slots(), QUEUE_CAPACITY);
            assert_eq!(p.graph.channel_ids(), ids);
            assert_eq!(
                (
                    p.graph.pattern_length(),
                    p.graph.mix_revision(),
                    p.transport.bpm(),
                    p.graph.playback_mode,
                ),
                before
            );
            let Ok(Trash::Sources(t)) = trash.pop() else {
                panic!("a refused transaction hands back its envelope");
            };
            assert!(!t.applied);
            assert_eq!(
                t.adds.iter().flatten().map(|n| n.id()).collect::<Vec<_>>(),
                [ChannelId(1000), ChannelId(1002)]
            );
            assert_eq!(t.timeline.unwrap().update.pattern.length, 480);
            assert!(t.mix.installed_at.is_none() && t.mix.live.is_some());
            if room == 0 {
                assert!(matches!(p.unsent, Some(Trash::Timeline(_))));
                p.retry_trash();
                let Ok(Trash::Timeline(update)) = trash.pop() else {
                    panic!("a refused timeline hands back its envelope");
                };
                assert_eq!(update.update.pattern.length, 480);
                assert_eq!(update.update.remove_channel, Some(ids[0]));
            }
            assert!(trash.pop().is_err());
        }
    }

    #[test]
    fn a_rebuild_keeps_only_a_source_transactions_transport_chronology() {
        let t = sources(0, 0, vec![ChannelId(5)], vec![6]);
        let note = |channel| Msg::Command {
            due: 0,
            posted: 0,
            cmd: Command::ChannelNote {
                channel: ChannelId(channel),
                key: 60,
                velocity: 1.0,
                on: true,
                id: NoteId(1),
            },
            mode_changed: false,
            seek_id: None,
        };
        let kept = crate::command::rebuilt_queue(vec![note(5), note(7), Msg::Sources(t)]);
        assert_eq!(kept.len(), 2, "the removed channel's earlier note is cut");
        assert!(matches!(
            kept[0],
            Msg::Command {
                cmd: Command::ChannelNote {
                    channel: ChannelId(7),
                    ..
                },
                ..
            }
        ));
        assert!(matches!(kept[1], Msg::TimelineRebuilt { bpm: 90.0, .. }));
    }

    #[test]
    fn seek_receipt_waits_behind_deferred_mix_or_sources() {
        for preceding in [
            install(0, 0, 1),
            Msg::Sources(sources(0, 0, vec![], vec![1])),
        ] {
            let (mut p, mut commands, mut trash) = processor();
            let mut out = [0.0; BLOCK * 2];
            for _ in 0..2 {
                assert!(
                    commands
                        .push(Msg::ReplaceGraph(Box::new(Graph::new(SR, 0))))
                        .is_ok()
                );
            }
            assert!(commands.push(preceding).is_ok());
            assert!(
                commands
                    .push(Msg::Command {
                        due: 0,
                        posted: 0,
                        cmd: Command::Seek { tick: 100 },
                        mode_changed: false,
                        seek_id: std::num::NonZeroU64::new(1),
                    })
                    .is_ok()
            );
            p.process(&mut out, 2);
            let before = p.live.snapshot();
            assert_eq!(commands.slots(), QUEUE_CAPACITY - 2);
            assert_eq!((before.applied_seek_id, before.position_ticks), (0, 0));

            assert!(trash.pop().is_ok());
            p.process(&mut out, 2);
            let after = p.live.snapshot();
            assert_eq!(commands.slots(), QUEUE_CAPACITY);
            assert_eq!((after.applied_seek_id, after.position_ticks), (1, 100));
        }
    }

    #[test]
    fn a_mix_install_waits_for_trash_room() {
        let (mut p, mut commands, mut trash) = processor();
        let mut buf = [0.0; BLOCK * 2];
        for _ in 0..2 {
            assert!(
                commands
                    .push(Msg::ReplaceGraph(Box::new(Graph::new(SR, 0))))
                    .is_ok()
            );
        }
        assert!(commands.push(install(0, 0, 1)).is_ok());
        p.process(&mut buf, 2);
        // One graph in the queue, one parked: the install waits, nothing changed.
        assert!(p.unsent.is_some());
        assert_eq!(p.graph.mix_revision(), 0);
        assert_eq!(commands.slots(), QUEUE_CAPACITY - 1);
        assert!(trash.pop().is_ok());
        p.process(&mut buf, 2);
        assert_eq!(p.graph.mix_revision(), 1);
        assert!(matches!(trash.pop(), Ok(Trash::Graph(_))));
        p.process(&mut buf, 2);
        assert_eq!(retired(&mut trash), (true, false));
    }
}

#[cfg(test)]
mod transport_delivery_tests {
    use super::*;
    use crate::*;
    use std::sync::{Arc, Mutex};
    struct Observe {
        pending: Option<grooviq_dsp::HostTransport>,
        seen: Arc<Mutex<Vec<grooviq_dsp::HostTransport>>>,
    }
    impl grooviq_dsp::Device for Observe {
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
            _: &[grooviq_dsp::NoteEvent],
        ) {
            let h = self
                .pending
                .take()
                .expect("actual host producer must deliver facts");
            assert_eq!(h.frames as usize, l.len());
            self.seen.lock().unwrap().push(h);
            l.fill(0.);
            r.fill(0.);
        }
    }
    #[test]
    fn processor_delivers_grid_targets_and_stop_restores_base() {
        let ch = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
        let schedule = AutomationSchedule::build(
            vec![AutomationClip {
                target: AutomationTarget::ChannelVolume(ch.id),
                priority: 1,
                start_tick: 0,
                offset_tick: 0,
                length_ticks: 960,
                points: vec![
                    AutomationPoint {
                        tick: 0,
                        value: 0.,
                        segment: AutomationSegment::Linear,
                    },
                    AutomationPoint {
                        tick: 960,
                        value: 2.,
                        segment: AutomationSegment::Hold,
                    },
                ],
            }],
            std::slice::from_ref(&ch),
        )
        .unwrap();
        let (mut c, mut p) = engine_with(
            EngineConfig {
                sample_rate: 48000.,
            },
            EngineState {
                bpm: 120.,
                channels: vec![ch],
                playback_mode: PlaybackMode::Song,
                song: SongData {
                    automation: schedule,
                    end_tick: 1000,
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        p.graph.observe_synth(Box::new(Observe {
            pending: None,
            seen: seen.clone(),
        }));
        c.send(Command::Play).unwrap();
        p.process(&mut [0.; 2], 2);
        assert_eq!(p.graph.channel_gain_target(), 0.);
        // Consume the cached remainder, then enter the next absolute block using a one-frame callback.
        p.process(&mut [0.; 126], 2);
        p.process(&mut [0.; 2], 2);
        assert_eq!(p.graph.channel_gain_target(), (2. * 2.56 / 960.) as f32);
        p.process(&mut [0.; 126], 2);
        c.send(Command::Stop).unwrap();
        p.process(&mut [0.; 128], 2);
        assert_eq!(p.graph.channel_gain_target(), 1.);
        let facts = seen.lock().unwrap();
        assert_eq!(
            facts.iter().map(|h| h.frame).collect::<Vec<_>>(),
            [0, 64, 128]
        );
        assert!(facts[0].playing);
        assert!(!facts[2].playing);
        assert_ne!(facts[0].discontinuity, facts[2].discontinuity);
    }
    #[test]
    fn processor_loop_edge_matches_scheduled_frame() {
        let (mut c, mut p) = engine_with(
            EngineConfig { sample_rate: 8000. },
            EngineState {
                bpm: 120.,
                playback_mode: PlaybackMode::Song,
                song: SongData {
                    end_tick: 30,
                    ..Default::default()
                },
                ..Default::default()
            },
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        p.graph.observe_synth(Box::new(Observe {
            pending: None,
            seen: seen.clone(),
        }));
        c.send(Command::SetSongLoop {
            region: Some(SongLoop {
                start_tick: 0,
                end_tick: 30,
            }),
        })
        .unwrap();
        c.send(Command::Play).unwrap();
        p.process(&mut [0.; 256], 2);
        let facts = seen.lock().unwrap();
        let first_wrap = facts
            .iter()
            .flat_map(|h| {
                h.edges()
                    .map(move |e| (h.frame + u64::from(e.offset), e.iteration))
            })
            .find(|(_, i)| *i == 1)
            .unwrap();
        assert_eq!(first_wrap.0, 125);
    }
    #[test]
    fn processor_delivers_command_and_rate_transition_contexts() {
        let (mut c, mut p) = engine(EngineConfig {
            sample_rate: 48000.,
        });
        let seen = Arc::new(Mutex::new(Vec::new()));
        p.graph.observe_synth(Box::new(Observe {
            pending: None,
            seen: seen.clone(),
        }));
        for command in [
            Command::Play,
            Command::SetTempo { bpm: 137. },
            Command::Stop,
            Command::Play,
            Command::SetPlaybackMode {
                mode: PlaybackMode::Song,
            },
            Command::Seek { tick: 0 },
            Command::Seek { tick: 0 },
        ] {
            c.send(command).unwrap();
            p.process(&mut [0.; 128], 2);
        }
        {
            let facts = seen.lock().unwrap();
            assert_eq!(facts.len(), 7);
            assert_eq!(facts[1].bpm, 137.);
            assert_eq!(facts[0].discontinuity, facts[1].discontinuity);
            assert!(!facts[2].playing);
            assert_ne!(facts[2].discontinuity, facts[3].discontinuity);
            assert_eq!(facts[4].domain, grooviq_dsp::HostDomain::Song);
            assert_ne!(facts[5].discontinuity, facts[6].discontinuity);
        }
        c.reconfigure(
            &mut p,
            EngineConfig {
                sample_rate: 44100.,
            },
        );
        p.graph.observe_synth(Box::new(Observe {
            pending: None,
            seen: seen.clone(),
        }));
        p.process(&mut [0.; 128], 2);
        let facts = seen.lock().unwrap();
        assert_eq!(facts[7].sample_rate, 44100.);
        assert_ne!(facts[6].stream_generation, facts[7].stream_generation);
    }
    #[test]
    fn faulted_rebuild_preserves_automation_and_current_host_stop() {
        let channel = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
        let automated = SongData {
            end_tick: 9600,
            automation: AutomationSchedule::build(
                vec![AutomationClip {
                    target: AutomationTarget::ChannelVolume(channel.id),
                    priority: 1,
                    start_tick: 0,
                    offset_tick: 0,
                    length_ticks: 9600,
                    points: vec![AutomationPoint {
                        tick: 0,
                        value: 0.5,
                        segment: AutomationSegment::Hold,
                    }],
                }],
                std::slice::from_ref(&channel),
            )
            .unwrap(),
            ..Default::default()
        };
        let (mut control, mut processor) = engine_with(
            EngineConfig {
                sample_rate: 48000.0,
            },
            EngineState {
                channels: vec![channel],
                song: automated.clone(),
                ..Default::default()
            },
        );
        let mut block = [0.0; BLOCK * 2];
        control
            .send(Command::SetPlaybackMode {
                mode: PlaybackMode::Song,
            })
            .unwrap();
        control.send(Command::SetTempo { bpm: 137.0 }).unwrap();
        control.send(Command::Play).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        processor.fault();
        assert!(control.reconfigure(
            &mut processor,
            EngineConfig {
                sample_rate: 44100.0
            }
        ));
        let seen = Arc::new(Mutex::new(Vec::new()));
        processor.graph.observe_synth(Box::new(Observe {
            pending: None,
            seen: seen.clone(),
        }));
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        let running = *seen.lock().unwrap().last().unwrap();
        assert!(running.playing);
        assert_eq!(running.bpm, 137.0);
        assert_eq!(running.sample_rate, 44100.0);
        assert_eq!(running.domain, grooviq_dsp::HostDomain::Song);
        // Exercise direct exhaustion settlement with no callback to publish Stop.
        processor.finish_recovery_stop(71);
        assert!(!control.live().playing);
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 1.0);
        let stopped = *seen.lock().unwrap().last().unwrap();
        assert!(!stopped.playing);
        assert_ne!(running.discontinuity, stopped.discontinuity);
        assert_eq!(stopped.bpm, running.bpm);
        assert_eq!(stopped.domain, running.domain);
    }
    #[test]
    fn idle_automation_transitions_restore_and_resume_current_targets() {
        let channel = ChannelSetup::sampler(ChannelId(1), None, vec![], ChannelMix::default());
        let automated = SongData {
            end_tick: 9600,
            automation: AutomationSchedule::build(
                vec![AutomationClip {
                    target: AutomationTarget::ChannelVolume(channel.id),
                    priority: 1,
                    start_tick: 0,
                    offset_tick: 0,
                    length_ticks: 9600,
                    points: vec![AutomationPoint {
                        tick: 0,
                        value: 0.5,
                        segment: AutomationSegment::Hold,
                    }],
                }],
                std::slice::from_ref(&channel),
            )
            .unwrap(),
            ..Default::default()
        };
        let (mut control, mut processor) = engine_with(
            EngineConfig {
                sample_rate: 48000.0,
            },
            EngineState {
                channels: vec![channel],
                song: automated.clone(),
                ..Default::default()
            },
        );
        let mut block = [0.0; BLOCK * 2];
        // No automation in Pattern, including a manual base edit while idle.
        control.send(Command::Play).unwrap();
        control
            .send(Command::SetChannelMix {
                channel: ChannelId(1),
                mix: ChannelMix {
                    volume: 0.25,
                    ..Default::default()
                },
            })
            .unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.25);
        control
            .send(Command::SetPlaybackMode {
                mode: PlaybackMode::Song,
            })
            .unwrap();
        control.send(Command::Play).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        // Clear a live schedule: restore once, then remain at the updated base.
        control
            .set_song(SongData {
                end_tick: 9600,
                ..Default::default()
            })
            .unwrap();
        for _ in 0..3 {
            processor.process(&mut block, 2);
            assert_eq!(processor.graph.channel_gain_target(), 0.25);
        }
        control.set_song(automated).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        control
            .send(Command::SetPlaybackMode {
                mode: PlaybackMode::Pattern,
            })
            .unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.25);
        control
            .send(Command::SetChannelMix {
                channel: ChannelId(1),
                mix: ChannelMix {
                    volume: 0.75,
                    ..Default::default()
                },
            })
            .unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.75);
        control
            .send(Command::SetPlaybackMode {
                mode: PlaybackMode::Song,
            })
            .unwrap();
        control.send(Command::Play).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        control.send(Command::Stop).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.75);
        control.send(Command::Play).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        control.reconfigure(
            &mut processor,
            EngineConfig {
                sample_rate: 44100.0,
            },
        );
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.5);
        control.send(Command::Stop).unwrap();
        processor.process(&mut block, 2);
        assert_eq!(processor.graph.channel_gain_target(), 0.75);
    }
}
