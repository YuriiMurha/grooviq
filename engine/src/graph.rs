//! The audio graph: a sine test tone, the synth and the channels (in ID order), mixed
//! into the master bus. A channel holds a sampler or a synth of its own. A removed channel
//! fades out over 5 ms first: it stays in place, "leaving" (no id lookup finds it and it takes
//! no new notes), until the processor collects it for the trash queue. After each node, a NaN
//! guard silences and resets a node whose block holds NaN or infinity, so one bad device cannot
//! poison the mix. The graph also holds the pattern and the sequencer that plays it into the
//! channels, so a rebuilt graph replays the pattern from where the transport is.
//!
//! The controller builds a graph on its own thread: `Graph::new`, then the setters to replay
//! its state. Once the graph is handed to the processor, everything here runs on the audio
//! thread.

use crate::BLOCK;
use crate::channel::ChannelNode;
use crate::insert_meter::InsertCapture;
use crate::mixer::live::{
    LiveWorkerRunner, MainFeedFade, MixInstall, MixTransition, RenderTransition, TransitionTicket,
    WorkerRender,
};
use crate::sequencer::{Delivery, Sequencer};
use crate::state::{ChannelId, ChannelMix, MAX_CHANNELS, PatternData};
use crate::transport::TransportClock;
use grooviq_dsp::sampler::{RegionBank, SampleBuf};
use grooviq_dsp::{Device, NoteEvent, db_to_gain};
use std::f64::consts::TAU;
use std::sync::Arc;

/// Length of every de-click ramp: tone changes and the synth fade on `AllSoundOff`.
const RAMP_SECONDS: f32 = 0.005;
/// Maximum number of leaving channels the graph can hold in place.
pub(crate) const MAX_LEAVING: usize = MAX_CHANNELS;
/// Note-ons of grouped channels one block chokes with. Past that, the further note-ons of the
/// block (in channel order, then offset) choke nothing; they still play.
const MAX_CHOKES: usize = 256;

/// A note-on that chokes its group: `(group, offset, channel)`.
type Choke = (u8, u32, ChannelId);

pub(crate) struct Graph {
    pub(crate) preview: Option<Box<crate::sampler_preview::Player>>,
    pub(crate) outgoing: Option<Box<crate::sampler_preview::Player>>,
    /// The controller's `reconfigure` count when the graph was built.
    generation: u64,
    pub(crate) host_epoch: u64,
    host: Option<grooviq_dsp::HostTransport>,
    automation_active: bool,
    tone: ToneNode,
    synth: SynthNode,
    /// Created with room for [`MAX_CHANNELS`] plus [`MAX_LEAVING`], so adding and removing
    /// never reallocate. Leaving channels keep their place until collected.
    #[allow(
        clippy::vec_box,
        reason = "a node arrives and leaves as a Box: moving it in or out never allocates"
    )]
    channels: Vec<Box<ChannelNode>>,
    pattern: Box<PatternData>,
    sequencer: Sequencer,
    song: Box<crate::SongData>,
    audio: crate::audio_clip::AudioRuntime,
    releases: crate::audio_clip::Releases,
    audio_block: bool,
    audio_l: [f32; BLOCK],
    audio_r: [f32; BLOCK],
    song_sequencer: crate::song::SongSequencer,
    pub(crate) playback_mode: crate::PlaybackMode,
    pub(crate) song_loop: Option<crate::SongLoop>,
    /// The grouped note-ons of the block being rendered, and one channel's split offsets.
    chokes: [Choke; MAX_CHOKES],
    splits: [u32; MAX_CHOKES],
    /// The block of the node being rendered, checked by the guard before it joins the master.
    node_l: [f32; BLOCK],
    node_r: [f32; BLOCK],
    /// `None`: LegacyDirect. Otherwise the prepared mixer supplies the source
    /// order, post-fader taps and Master routing.
    mix: Option<Box<crate::mixer::live::LiveMix>>,
    mix_transition: Option<Box<MixTransition>>,
    pending_main_fade: Option<PendingMainFade>,
    worker: Option<LiveWorkerRunner>,
    pub(crate) worker_panicked: bool,
    /// The controller's revision of the mix this graph runs.
    mix_revision: u64,
    /// Which controller build made this graph; fade routes recorded before it retire with it.
    epoch: u64,
}

struct PendingMainFade {
    ticket: TransitionTicket,
    base: u64,
    install_at: u64,
    gain: MainFeedFade,
}

impl PendingMainFade {
    fn matches(&self, install: &MixInstall) -> bool {
        install.generation == self.ticket.generation
            && install.base == self.base
            && install.revision == self.ticket.revision
            && install.transition_ticket() == Some(self.ticket)
    }
}

/// Samples in a de-click ramp at `sample_rate`.
pub(crate) fn ramp_len(sample_rate: f32) -> u32 {
    (RAMP_SECONDS * sample_rate).round().max(1.0) as u32
}

impl Graph {
    /// Builds the tone and the synth for `sample_rate`, with no channels and an empty pattern
    /// (allocates: call it off the audio thread).
    pub(crate) fn new(sample_rate: f32, generation: u64) -> Self {
        let ramp_len = ramp_len(sample_rate);
        Self {
            preview: None,
            outgoing: None,
            generation,
            host_epoch: 0,
            host: None,
            automation_active: false,
            tone: ToneNode::new(sample_rate, ramp_len),
            synth: SynthNode::new(sample_rate, ramp_len),
            channels: Vec::with_capacity(MAX_CHANNELS + MAX_LEAVING),
            pattern: Box::new(PatternData::default()),
            sequencer: Sequencer::new(),
            song: Box::default(),
            audio: Default::default(),
            releases: crate::audio_clip::Releases::new(sample_rate),
            audio_block: false,
            audio_l: [0.0; BLOCK],
            audio_r: [0.0; BLOCK],
            song_sequencer: crate::song::SongSequencer::new(),
            playback_mode: crate::PlaybackMode::Pattern,
            song_loop: None,
            chokes: [(0, 0, ChannelId(0)); MAX_CHOKES],
            splits: [0; MAX_CHOKES],
            node_l: [0.0; BLOCK],
            node_r: [0.0; BLOCK],
            mix: None,
            mix_transition: None,
            pending_main_fade: None,
            worker: None,
            worker_panicked: false,
            mix_revision: 0,
            epoch: 0,
        }
    }

    pub(crate) fn set_epoch(&mut self, epoch: u64) {
        self.epoch = epoch;
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch
    }

    /// The mix a freshly built graph starts with (off the audio thread).
    pub(crate) fn set_initial_mix(
        &mut self,
        mix: Option<Box<crate::mixer::live::LiveMix>>,
        revision: u64,
    ) {
        self.mix = mix;
        self.mix_revision = revision;
    }

    pub(crate) fn mix_revision(&self) -> u64 {
        self.mix_revision
    }

    pub(crate) fn start_workers(&mut self, mut worker: LiveWorkerRunner) {
        let mut none = None;
        worker.publish(self.mix.as_mut().map_or(&mut none, |mix| &mut mix.staged));
        self.worker = Some(worker);
    }

    pub(crate) fn hand_workers_to(&mut self, next: &mut Self) -> bool {
        if next.worker.is_some() || !self.accepts_worker_mix(next.mix.as_deref()) {
            return false;
        }
        if let Some(worker) = self.worker.take() {
            next.start_workers(worker);
        }
        true
    }

    fn accepts_worker_mix(&self, mix: Option<&crate::mixer::live::LiveMix>) -> bool {
        let token = mix.and_then(|mix| mix.staged.as_ref());
        match &self.worker {
            Some(worker) => worker.accepts(token),
            None => token.is_none(),
        }
    }

    pub(crate) fn set_track_gain(&mut self, gain: crate::mixer::TrackGain) {
        if let Some(mix) = &mut self.mix {
            mix.kernel.set_track_gain(gain);
        }
        // Both sides of an audible transition must follow the same gesture.
        if let Some(outgoing) = self
            .mix_transition
            .as_mut()
            .and_then(|fade| fade.outgoing.as_mut())
        {
            outgoing.kernel.set_track_gain(gain);
        }
    }

    pub(crate) fn worker_holds_mix(&self) -> bool {
        self.mix.as_ref().is_some_and(|mix| !mix.kernel.available())
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn worker_workgroup(&self) -> Option<crate::rt_workers::WorkgroupStatus> {
        self.worker.as_ref().map(|worker| worker.workgroup_status())
    }

    pub(crate) fn recover_workers(&mut self, resume_frame: u64) {
        if self.worker_holds_mix() {
            self.worker_panicked = self
                .worker
                .as_mut()
                .unwrap()
                .recover(self.mix.as_mut().unwrap(), resume_frame);
        }
    }

    pub(crate) fn mix_waits_for_worker(&self, install: &MixInstall) -> bool {
        self.mix_installable(install) && self.worker_holds_mix()
    }

    pub(crate) fn sources_wait_for_worker(
        &self,
        transaction: &crate::command::SourceTransaction,
    ) -> bool {
        self.has_fade_room(transaction.removes.len())
            && self.sources_admissible(transaction)
            && self.worker_holds_mix()
    }

    /// Installs a prepared mix at this block boundary if it was prepared for this graph's
    /// generation (rate) and the revision it replaces is the one running; otherwise it is
    /// refused and stays in `install`. Surviving devices move into the new mix first. The
    /// leaving mix ends up in `install` either way, to retire off-thread. Real-time safe:
    /// boxes and devices are swapped, nothing is allocated or freed.
    pub(crate) fn install_mix(&mut self, install: &mut crate::mixer::live::MixInstall, at: u64) {
        if self.mix_installable(install) && !self.worker_holds_mix() {
            self.apply_mix(install, at);
        }
    }

    fn mix_installable(&self, install: &crate::mixer::live::MixInstall) -> bool {
        install.generation == self.generation
            && install.base == self.mix_revision
            && self.accepts_worker_mix(install.live.as_deref())
    }

    /// Called only on the owning FIFO head, after ordinary backpressure checks.
    pub(crate) fn wait_for_main_fade(&mut self, install: &MixInstall, at: u64) -> bool {
        if !self.mix_installable(install)
            || install.base.checked_add(1) != Some(install.revision)
            || self.mix_transition.is_some()
        {
            self.cancel_pending_main_fade();
            return false;
        }
        if let Some(fade) = &self.pending_main_fade {
            if fade.matches(install) {
                return at < fade.install_at;
            }
            self.cancel_pending_main_fade();
        }
        let Some((gain, install_at)) = self
            .mix
            .as_ref()
            .and_then(|old| install.compensated_fade(old, at))
        else {
            return false;
        };
        let Some(ticket) = install.transition_ticket() else {
            return false;
        };
        if ticket.generation != install.generation || ticket.revision != install.revision {
            return false;
        }
        self.pending_main_fade = Some(PendingMainFade {
            ticket,
            base: install.base,
            install_at,
            gain,
        });
        true
    }

    pub(crate) fn has_pending_main_fade(&self) -> bool {
        self.pending_main_fade.is_some()
    }

    pub(crate) fn cancel_pending_main_fade(&mut self) {
        self.pending_main_fade = None;
    }

    fn apply_mix(&mut self, install: &mut crate::mixer::live::MixInstall, at: u64) {
        let fade = self
            .pending_main_fade
            .take()
            .and_then(|fade| (fade.matches(install) && fade.install_at == at).then_some(fade.gain));
        let compensated = install.begin_compensated_fade(fade, at);
        if let (Some(new), Some(old)) = (install.live.as_mut(), self.mix.as_mut()) {
            new.adopt(old, &install.changes, install.transition.as_deref_mut());
            if let Some(owner) = &mut install.transition
                && (!compensated || fade.is_some())
            {
                debug_assert!(self.mix_transition.is_none());
                if !compensated {
                    std::mem::swap(&mut owner.outgoing, &mut self.mix);
                }
                std::mem::swap(&mut self.mix_transition, &mut install.transition);
            }
        }
        if let Some(worker) = &mut self.worker {
            let mut none = None;
            worker.publish(
                install
                    .live
                    .as_mut()
                    .map_or(&mut none, |mix| &mut mix.staged),
            );
        }
        std::mem::swap(&mut self.mix, &mut install.live);
        self.mix_revision = install.revision;
        install.installed_at = Some(at);
    }

    pub(crate) fn transition_ticket(&self) -> Option<TransitionTicket> {
        self.mix_transition.as_ref().map(|owner| owner.ticket)
    }

    pub(crate) fn stop_mix_transition(&mut self) {
        self.cancel_pending_main_fade();
        if let Some(owner) = &mut self.mix_transition {
            owner.stop();
        }
    }

    pub(crate) fn take_finished_transition(&mut self) -> Option<Box<MixTransition>> {
        if self
            .mix_transition
            .as_ref()
            .is_some_and(|owner| owner.done())
        {
            self.mix_transition.take()
        } else {
            None
        }
    }

    pub(crate) fn mixer_kernel(&self) -> Option<&crate::mixer::PreparedMixer> {
        let mix = self.mix.as_ref()?;
        mix.kernel.available().then(|| &*mix.kernel)
    }

    pub(crate) fn mixer_history_frames(&self) -> u64 {
        let current = self
            .mixer_kernel()
            .and_then(|kernel| kernel.master_latency_frames());
        let outgoing = self
            .mix_transition
            .as_ref()
            .and_then(|transition| transition.outgoing.as_ref())
            .filter(|mix| mix.kernel.available())
            .and_then(|mix| mix.kernel.master_latency_frames());
        current.unwrap_or(0).max(outgoing.unwrap_or(0))
    }

    pub(crate) fn take_faulted_mix(&mut self) -> Option<Box<crate::mixer::live::LiveMix>> {
        if let Some(worker) = &mut self.worker {
            worker.publish(&mut None);
        }
        self.mix.take()
    }

    pub(crate) fn capture_automation(
        &self,
        instance: u64,
        output: &crate::automation_meter::AutomationMeterShared,
        frames: u64,
        seek: u64,
    ) {
        if let Some(channel) = self.present().find(|c| c.instance == instance) {
            channel.capture_automation(output, frames, seek);
        } else {
            output.clear();
        }
    }

    pub(crate) fn synth_meter(&self, instance: u64) -> Option<crate::SynthMeter> {
        self.present()
            .find(|c| c.instance == instance)?
            .synth_meter()
    }

    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    pub(crate) fn set_tone(&mut self, on: bool, hz: f32, gain_db: f32) {
        self.tone.set(on, hz, gain_db);
    }

    pub(crate) fn set_synth_param(&mut self, index: u32, value: f32) {
        self.synth.device.set_param(index, value);
    }

    /// Fades the tone and the synth out over 5 ms (each resets once silent) and chokes every
    /// channel: the notes it holds or has queued fade over 3 ms, and later notes play in full.
    /// A routed mix also clears its insert tails (delay lines, reverbs) at once: all sound
    /// off includes what the mixer still rings with. Seek, stop and loops keep the tails.
    pub(crate) fn all_sound_off(&mut self) {
        self.stop_mix_transition();
        self.tone.switch_off();
        self.synth.fade_out();
        for channel in &mut self.channels {
            channel.choke_all();
        }
        if let Some(mix) = &mut self.mix
            && mix.kernel.available()
        {
            mix.kernel.reset();
        }
    }

    /// Whether every part of a source transaction can apply to this graph now: its mix was
    /// prepared against this generation and revision, each removed channel is present, and
    /// each added one finds its ID free (after the removals) and room. The caller also
    /// checks fade room for every removal before applying any part. Real-time safe.
    pub(crate) fn sources_admissible(&self, t: &crate::command::SourceTransaction) -> bool {
        if !self.mix_installable(&t.mix) {
            return false;
        }
        let present = self.present().count();
        if t.removes
            .iter()
            .any(|id| !self.present().any(|c| c.id() == *id))
        {
            return false;
        }
        let adds = t.adds.iter().flatten();
        if adds
            .clone()
            .any(|n| !t.removes.contains(&n.id()) && self.present().any(|c| c.id() == n.id()))
        {
            return false;
        }
        present + adds.count() <= MAX_CHANNELS + t.removes.len()
    }

    /// Starts the admitted removals on their prepared instance routes, then adds channels
    /// in order. Both [`Self::has_fade_room`] and [`Self::sources_admissible`] must pass first.
    pub(crate) fn apply_sources(&mut self, t: &mut crate::command::SourceTransaction) {
        for &id in &t.removes {
            self.start_channel_fade(id);
        }
        for slot in &mut t.adds {
            if let Some(node) = slot.take() {
                *slot = self.add_channel(node);
            }
        }
    }

    pub(crate) fn apply_transaction_mix(
        &mut self,
        t: &mut crate::command::SourceTransaction,
        at: u64,
    ) {
        self.apply_mix(&mut t.mix, at);
    }

    /// The channels that are not leaving.
    fn present(&self) -> impl Iterator<Item = &ChannelNode> {
        self.channels.iter().filter(|c| !c.leaving()).map(|c| &**c)
    }

    fn channel(&mut self, id: ChannelId) -> Option<&mut ChannelNode> {
        self.channels
            .iter_mut()
            .find(|c| c.id() == id && !c.leaving())
            .map(|c| &mut **c)
    }

    /// Points every present channel's gains at its mix, given which channels are soloed now (a
    /// leaving one counts for nothing and keeps its gains).
    fn retarget(&mut self) {
        let any_solo = self.present().any(ChannelNode::solo);
        for channel in self.channels.iter_mut().filter(|c| !c.leaving()) {
            channel.retarget(any_solo);
        }
    }

    /// Puts every channel's gains at their targets at once: for a graph being built.
    pub(crate) fn settle(&mut self) {
        let any_solo = self.present().any(ChannelNode::solo);
        for channel in &mut self.channels {
            channel.settle(any_solo);
        }
    }

    /// Mix in ID order so restoring a channel sums the same way as rebuilding the graph.
    /// Refuse a full graph or a duplicate live ID. A fading instance stays before its successor.
    pub(crate) fn add_channel(&mut self, node: Box<ChannelNode>) -> Option<Box<ChannelNode>> {
        if self.present().count() >= MAX_CHANNELS || self.present().any(|c| c.id() == node.id()) {
            return Some(node);
        }
        // Within the capacity reserved in `new` (at most MAX_CHANNELS present and MAX_LEAVING
        // leaving): no allocation.
        let at = self.channels.partition_point(|c| c.id() <= node.id());
        self.channels.insert(at, node);
        debug_assert!(self.channels.is_sorted_by_key(|c| c.id()));
        // A soloed newcomer silences the others (it starts at its own gains already).
        self.retarget();
        None
    }

    pub(crate) fn has_fade_room(&self, removals: usize) -> bool {
        removals == 0
            || self.channels.iter().filter(|c| c.leaving()).count() + removals <= MAX_LEAVING
    }

    /// Starts the 5 ms fade of a single removal if there is room.
    pub(crate) fn remove_channel(&mut self, id: ChannelId) {
        if self.has_fade_room(1) {
            self.start_channel_fade(id);
        }
    }

    /// The caller has checked room. The channel takes no new notes, and its pending sequenced
    /// note-offs are dropped. [`Self::take_departed`] hands it over once silent.
    fn start_channel_fade(&mut self, id: ChannelId) {
        let Some(index) = self
            .channels
            .iter()
            .position(|c| c.id() == id && !c.leaving())
        else {
            return;
        };
        self.sequencer.forget_channel(id);
        self.song_sequencer.forget_channel(id);
        let instance = self.channels[index].instance;
        for player in [&self.preview, &self.outgoing].into_iter().flatten() {
            if player.ticket.instance == instance {
                player.ticket.finish();
            }
        }
        self.channels[index].leave();
        self.retarget();
    }

    /// Takes out a removed channel whose fade has ended, if any, keeping the others in order;
    /// the caller frees it elsewhere.
    pub(crate) fn take_departed(&mut self) -> Option<Box<ChannelNode>> {
        let index = self.channels.iter().position(|c| c.departed())?;
        Some(self.channels.remove(index))
    }

    pub(crate) fn set_channel_mix(&mut self, id: ChannelId, mix: ChannelMix) {
        if let Some(channel) = self.channel(id) {
            channel.set_mix(mix);
            self.retarget();
        }
    }

    pub(crate) fn preview_waits(&self, player: &crate::sampler_preview::Player) -> bool {
        player.ticket.position().is_some()
            && self.outgoing.is_some()
            && self.preview.as_ref().is_some_and(|p| !p.silent())
    }

    pub(crate) fn preview_releasing(&self) -> bool {
        self.outgoing.is_some()
            || self
                .preview
                .as_ref()
                .is_some_and(|p| p.ticket.position().is_none() && !p.silent())
    }

    fn has_preview_route(&self, player: &crate::sampler_preview::Player) -> bool {
        self.present()
            .any(|c| c.instance == player.ticket.instance && c.id() == player.ticket.channel)
    }

    pub(crate) fn inherit_preview(&mut self, old: &mut Graph) {
        if let Some(player) = &old.preview {
            if player.ticket.position().is_some() && self.has_preview_route(player) {
                self.preview = old.preview.take();
            } else {
                // Leave ownership with the old graph for off-thread disposal.
                player.ticket.finish();
            }
        }
    }

    pub(crate) fn start_preview(
        &mut self,
        mut player: Box<crate::sampler_preview::Player>,
    ) -> Option<Box<crate::sampler_preview::Player>> {
        if player.ticket.position().is_none() || !self.has_preview_route(&player) {
            player.ticket.finish();
            return Some(player);
        }
        // The retiring player keeps its own channel route. A second swap
        // waits for this slot, except for starts cancelled before rendering.
        if self.preview.as_ref().is_some_and(|p| !p.silent()) {
            player.fade_in();
            let old = self.preview.replace(player).unwrap();
            old.ticket.finish();
            return self.outgoing.replace(old);
        }
        self.preview.replace(player)
    }

    fn preview_param(&mut self, instance: u64, index: u32, value: f32) {
        if let Some(p) = &mut self.preview
            && p.ticket.instance == instance
            && p.ticket.position().is_some()
        {
            p.param(index, value);
        }
    }

    pub(crate) fn set_sampler_trim(
        &mut self,
        id: ChannelId,
        instance: u64,
        params: &[f32; grooviq_dsp::sampler::SPEC.len()],
    ) {
        if let Some(channel) = self.channel(id)
            && channel.instance == instance
        {
            for (index, value) in params.iter().enumerate() {
                channel.set_param(index as u32, *value);
            }
            for (index, value) in params.iter().enumerate() {
                self.preview_param(instance, index as u32, *value);
            }
        }
    }

    pub(crate) fn set_sampler_param(&mut self, id: ChannelId, index: u32, value: f32) {
        if let Some(channel) = self.channel(id) {
            channel.set_sampler_param(index, value);
            let instance = channel.instance;
            self.preview_param(instance, index, value);
        }
    }

    pub(crate) fn set_channel_param(&mut self, id: ChannelId, index: u32, value: f32) {
        if let Some(channel) = self.channel(id) {
            channel.set_param(index, value);
            let instance = channel.instance;
            self.preview_param(instance, index, value);
        }
    }

    pub(crate) fn set_choke(&mut self, id: ChannelId, group: u8) {
        if let Some(channel) = self.channel(id) {
            channel.set_choke_group(group);
        }
    }

    /// Gives the channel `sample` and returns the buffer to free elsewhere: its old sample,
    /// or `sample` itself if there is no such channel or it holds a synth.
    pub(crate) fn set_channel_sample(
        &mut self,
        id: ChannelId,
        sample: Option<Arc<SampleBuf>>,
    ) -> Option<Arc<SampleBuf>> {
        match self.channel(id) {
            Some(channel) => channel.set_sample(sample),
            None => sample,
        }
    }

    pub(crate) fn publish_sampler(&mut self, update: &mut crate::command::SamplerUpdate) {
        if let Some(channel) = self.channel(update.channel)
            && channel.instance == update.instance
        {
            channel.publish_sampler(update);
            if let Some(p) = &mut self.preview
                && p.ticket.instance == update.instance
            {
                if update.replace {
                    p.ticket.finish();
                } else {
                    p.stage(&mut update.preview);
                }
            }
        }
    }

    pub(crate) fn take_retired_revision(&mut self) -> Option<Arc<RegionBank>> {
        self.channels
            .iter_mut()
            .find_map(|channel| channel.take_retired_revision())
    }

    /// Whether the channel's note buffer for this block is full (false for no such channel).
    pub(crate) fn channel_events_full(&self, id: ChannelId) -> bool {
        self.present()
            .find(|c| c.id() == id)
            .is_some_and(ChannelNode::events_full)
    }

    /// Queues a note for the channel's next block. False (and dropped) if the buffer is full
    /// or there is no such channel.
    pub(crate) fn channel_note(&mut self, id: ChannelId, event: NoteEvent) -> bool {
        self.channel(id).is_some_and(|c| c.push_event(event))
    }

    /// Swaps in a pattern and returns the old one, to be freed elsewhere. Playback goes on at
    /// the same tick, in the new pattern (notes already sounding end as booked).
    pub(crate) fn swap_pattern(&mut self, pattern: &mut Box<PatternData>) {
        self.host_epoch = self.host_epoch.wrapping_add(1);
        self.sequencer.reseek();
        std::mem::swap(&mut self.pattern, pattern);
    }

    /// The pattern's length in ticks.
    pub(crate) fn pattern_length(&self) -> u32 {
        self.pattern.length
    }

    /// The transport started: the sequencer finds its place again.
    pub(crate) fn transport_started(&mut self) {
        self.audio.reset();
        self.sequencer.reseek();
        self.song_sequencer.reseek();
    }

    /// The transport stopped: every pending note-off goes out at the next block's start.
    pub(crate) fn transport_stopped(&mut self) {
        self.audio.reset();
        self.sequencer.stop();
        self.song_sequencer.stop();
    }

    /// Queues into the channels the sequenced notes of the block that starts at frame `f0`
    /// (call it before [`Self::render`]).
    pub(crate) fn sequence(&mut self, clock: &TransportClock, f0: u64) {
        self.audio_l.fill(0.0);
        self.audio_r.fill(0.0);
        // Song audio accumulates here. Otherwise defer clearing until we know
        // whether this block needs the general-purpose source buffers at all.
        self.audio_block = self.playback_mode == crate::PlaybackMode::Song
            && (!self.song.audio.is_empty() || self.audio.edited());
        if self.audio_block {
            if let Some(mix) = &mut self.mix {
                mix.sources.clear(BLOCK);
            }
            match &mut self.mix {
                None => self.audio.render(
                    &self.song.audio,
                    self.song_loop,
                    clock,
                    f0,
                    &mut self.releases,
                    &mut crate::audio_clip::Direct(&mut self.audio_l, &mut self.audio_r),
                ),
                Some(mix) => self.audio.render(
                    &self.song.audio,
                    self.song_loop,
                    clock,
                    f0,
                    &mut self.releases,
                    &mut crate::audio_clip::Routed {
                        sources: &mut mix.sources,
                    },
                ),
            }
        }
        let channels = &mut self.channels;
        let mut sink = |id, event| match channels.iter_mut().find(|c| c.id() == id && !c.leaving())
        {
            None => Delivery::NoChannel,
            Some(channel) => {
                if channel.push_event(event) {
                    Delivery::Taken
                } else {
                    Delivery::Full
                }
            }
        };
        if self.playback_mode == crate::PlaybackMode::Song {
            self.sequencer
                .flush(clock, f0, f0 + BLOCK as u64 - 1, &mut sink);
            self.song_sequencer
                .run(&self.song, self.song_loop, clock, f0, &mut sink);
        } else {
            self.song_sequencer
                .flush(clock, f0, f0 + BLOCK as u64 - 1, &mut sink);
            self.sequencer.run(&self.pattern, clock, f0, &mut sink);
        }
    }

    pub(crate) fn swap_song(
        &mut self,
        song: &mut Box<crate::SongData>,
        notes: &crate::song::NoteRemap,
        remaps: &mut crate::song::RemapBudget,
    ) {
        self.host_epoch = self.host_epoch.wrapping_add(1);
        self.song_sequencer.reconcile(notes, remaps);
        self.audio
            .exchange(&self.song.audio, &song.audio, remaps, &mut self.releases);
        std::mem::swap(&mut self.song, song);
    }

    pub(crate) fn reset_audio(&mut self) {
        self.audio.reset();
    }
    pub(crate) fn audio_active(&self) -> bool {
        self.audio.active()
    }
    pub(crate) fn keep_audio(&mut self, old: &Self, queued: &[crate::command::Msg]) {
        use crate::command::Msg;
        if self.song_loop != old.song_loop || self.playback_mode != old.playback_mode {
            return;
        }
        let mut previous = &old.song.audio;
        let mut budget = crate::song::RemapBudget::default();
        self.audio = old.audio.clone();
        for msg in queued {
            let next = match msg {
                Msg::SetSong(song, _) => &song.audio,
                Msg::Timeline(t) => &t.update.song.audio,
                Msg::Sources(t) if let Some(timeline) = &t.timeline => &timeline.update.song.audio,
                _ => continue,
            };
            self.audio
                .exchange(previous, next, &mut budget, &mut self.releases);
            previous = next;
        }
        if !previous.shares_bank(&self.song.audio) {
            self.audio.reset();
        }
    }
    pub(crate) fn song(&self) -> &crate::SongData {
        &self.song
    }

    pub(crate) fn position(&self, tick: u64) -> u64 {
        if self.playback_mode == crate::PlaybackMode::Song {
            if let Some(r) = self.song_loop
                && tick >= r.end_tick
            {
                return r.start_tick + (tick - r.start_tick) % (r.end_tick - r.start_tick);
            }
            tick.min(self.song.end_tick)
        } else {
            tick
        }
    }

    #[cfg(test)]
    pub(crate) fn pattern(&self) -> &PatternData {
        &self.pattern
    }

    /// The present channels' ids, in order.
    #[cfg(test)]
    pub(crate) fn channel_ids(&self) -> Vec<ChannelId> {
        self.present().map(ChannelNode::id).collect()
    }

    pub(crate) fn tone_on(&self) -> bool {
        self.tone.on
    }

    #[cfg(feature = "test-hooks")]
    pub(crate) fn inject_nan(&mut self) {
        self.synth.nan_next = true;
    }

    #[cfg(feature = "test-hooks")]
    pub(crate) fn inject_panic(&mut self) {
        self.synth.panic_next = true;
    }

    pub(crate) fn set_host(&mut self, host: grooviq_dsp::HostTransport) {
        self.host = Some(host);
    }

    pub(crate) fn automate(&mut self, clock: &TransportClock, start: u64) {
        let active = clock.playing()
            && self.playback_mode == crate::PlaybackMode::Song
            && !self.song.automation.is_empty();
        // Leaving automation needs one restoration pass; an already-idle graph
        // must not walk every channel's parameter table on every audio block.
        if !active && !self.automation_active {
            return;
        }
        self.automation_active = active;
        let tick = active.then(|| {
            let tick = clock.tick_at(start);
            self.song_loop.map_or(tick, |r| {
                if tick >= r.end_tick as f64 {
                    r.start_tick as f64
                        + (tick - r.start_tick as f64) % (r.end_tick - r.start_tick) as f64
                } else {
                    tick
                }
            })
        });
        let any_solo = self.present().any(ChannelNode::solo);
        for c in self.channels.iter_mut().filter(|c| !c.leaving()) {
            c.automate(&self.song.automation, tick, any_solo);
        }
    }

    /// Renders one block into the master bus `l`/`r` (overwritten); `events` are sorted by
    /// offset.
    /// Returns the guard hit count and whether this render filled the routed taps.
    // Keep the block renderer separate so the compiler can vectorize its finite-sample guard.
    #[inline(never)]
    #[cfg(test)]
    pub(crate) fn render(
        &mut self,
        l: &mut [f32; BLOCK],
        r: &mut [f32; BLOCK],
        events: &[NoteEvent],
        insert: Option<&mut InsertCapture>,
    ) -> (u32, bool) {
        self.render_with_clock(l, r, events, insert, None)
    }

    #[inline(never)]
    pub(crate) fn render_with_clock(
        &mut self,
        l: &mut [f32; BLOCK],
        r: &mut [f32; BLOCK],
        events: &[NoteEvent],
        insert: Option<&mut InsertCapture>,
        history: Option<&crate::mixer::clock::ClockHistory>,
    ) -> (u32, bool) {
        if let Some(mix) = &mut self.mix {
            if !self.audio_block {
                if self.mix_transition.is_none()
                    && self.pending_main_fade.is_none()
                    && mix.kernel.available()
                    && let Some(taps) = mix
                        .kernel
                        .channel_taps(self.channels.iter().map(|c| (!c.leaving()).then(|| c.id())))
                {
                    let mut silenced = 0;
                    l.fill(0.0);
                    r.fill(0.0);
                    let chokes = collect_chokes(&self.channels, &mut self.chokes);
                    // Each compiled strip has one stereo pre and one post tap.
                    let post = taps.iter_mut().skip(1).step_by(2);
                    for (channel, tap) in self.channels.iter_mut().zip(post) {
                        let splits = splits_for(channel, chokes, &mut self.splits);
                        channel.set_host(self.host);
                        let [left, right] = tap;
                        if !channel.render_with_preview(
                            left,
                            right,
                            splits,
                            self.preview.as_deref_mut(),
                            self.outgoing.as_deref_mut(),
                        ) {
                            tap.fill([0.0; BLOCK]);
                            continue;
                        }
                        // A stereo tap is contiguous. Check every sample without
                        // short-circuiting so the compiler can vectorize the guard.
                        let finite = tap
                            .as_flattened()
                            .iter()
                            .fold(true, |ok, x| ok & x.is_finite());
                        if finite {
                            mix_in(l, r, &tap[0], &tap[1]);
                        } else {
                            tap.fill([0.0; BLOCK]);
                            channel.reset_guarded(
                                self.preview.as_deref_mut(),
                                self.outgoing.as_deref_mut(),
                            );
                            silenced += 1;
                        }
                    }
                    let (left, right) = (&mut self.node_l, &mut self.node_r);
                    self.tone.render(left, right);
                    if guard(left, right) {
                        self.tone.reset();
                        silenced += 1;
                    }
                    mix_in(l, r, left, right);
                    if let Some(host) = self.host {
                        self.synth.device.set_transport(&host);
                    }
                    self.synth.render(left, right, events);
                    if guard(left, right) {
                        self.synth.reset();
                        silenced += 1;
                    }
                    mix_in(l, r, left, right);
                    return (silenced + u32::from(guard(l, r)), true);
                }
                mix.sources.clear(BLOCK);
            }
            return self.render_routed(l, r, events, insert, history);
        }
        let mut silenced = 0;
        let (node_l, node_r) = (&mut self.node_l, &mut self.node_r);

        self.tone.render(node_l, node_r);
        if guard(node_l, node_r) {
            self.tone.reset();
            silenced += 1;
        }
        *l = *node_l;
        *r = *node_r;

        if let Some(host) = self.host {
            self.synth.device.set_transport(&host);
        }
        self.synth.render(node_l, node_r, events);
        if guard(node_l, node_r) {
            self.synth.reset();
            silenced += 1;
        }
        mix_in(l, r, node_l, node_r);

        let chokes = collect_chokes(&self.channels, &mut self.chokes);
        for channel in &mut self.channels {
            // Waiting to be collected: silent for good.
            if channel.departed() {
                continue;
            }
            let splits = splits_for(channel, chokes, &mut self.splits);
            // A silent channel adds nothing.
            channel.set_host(self.host);
            if !channel.render_with_preview(
                node_l,
                node_r,
                splits,
                self.preview.as_deref_mut(),
                self.outgoing.as_deref_mut(),
            ) {
                continue;
            }
            if guard(node_l, node_r) {
                channel.reset_guarded(self.preview.as_deref_mut(), self.outgoing.as_deref_mut());
                silenced += 1;
                continue;
            }
            mix_in(l, r, node_l, node_r);
        }
        if self.audio_block {
            if guard(&mut self.audio_l, &mut self.audio_r) {
                silenced += 1;
            }
            mix_in(l, r, &self.audio_l, &self.audio_r);
        }
        (silenced, false)
    }
}

impl Graph {
    /// The routed form of [`Self::render`]: the same nodes, in the same order, with the
    /// same guards, chokes and fades, each added into its own keyed source buffer instead of
    /// the master; then the prepared mixer renders the master from those buffers. A source
    /// the mix does not name still renders. Song audio was pulled in [`Self::sequence`].
    fn render_routed(
        &mut self,
        l: &mut [f32; BLOCK],
        r: &mut [f32; BLOCK],
        events: &[NoteEvent],
        insert: Option<&mut InsertCapture>,
        history: Option<&crate::mixer::clock::ClockHistory>,
    ) -> (u32, bool) {
        use crate::mixer::{SourceId, SystemSource};
        let Self {
            tone,
            synth,
            channels,
            preview,
            outgoing,
            chokes,
            splits,
            node_l,
            node_r,
            host,
            mix,
            mix_transition,
            pending_main_fade,
            worker,
            worker_panicked,
            ..
        } = self;
        let Some(mix) = mix.as_mut() else {
            return (0, false);
        };
        let mut silenced = 0;

        tone.render(node_l, node_r);
        if guard(node_l, node_r) {
            tone.reset();
            silenced += 1;
        }
        pull(mix, SourceId::System(SystemSource::Tone), node_l, node_r);

        if let Some(host) = host {
            synth.device.set_transport(host);
        }
        synth.render(node_l, node_r, events);
        if guard(node_l, node_r) {
            synth.reset();
            silenced += 1;
        }
        pull(mix, SourceId::System(SystemSource::Synth), node_l, node_r);

        let chokes = collect_chokes(channels, chokes);
        for channel in channels.iter_mut() {
            if channel.departed() {
                continue;
            }
            let splits = splits_for(channel, chokes, splits);
            channel.set_host(*host);
            if !channel.render_with_preview(
                node_l,
                node_r,
                splits,
                preview.as_deref_mut(),
                outgoing.as_deref_mut(),
            ) {
                continue;
            }
            if guard(node_l, node_r) {
                channel.reset_guarded(preview.as_deref_mut(), outgoing.as_deref_mut());
                silenced += 1;
                continue;
            }
            // A leaving channel keeps the route its instance had when removed, until it is
            // collected; its ID may already name a new channel on another route.
            let id = if channel.leaving() {
                SourceId::Instance(channel.instance)
            } else {
                SourceId::Channel(u64::from(channel.id().0))
            };
            pull(mix, id, node_l, node_r);
        }
        for index in 0..mix.sources.ids().len() {
            if matches!(mix.sources.ids()[index], SourceId::AudioTrack(_)) {
                let (bl, br) = mix.sources.block_mut(index);
                if guard(bl, br) {
                    silenced += 1;
                }
            }
        }
        if !mix.kernel.available() {
            l.fill(0.0);
            r.fill(0.0);
            return (silenced, false);
        }
        let transport = host.unwrap_or_else(|| idle_host(mix.kernel.sample_rate()));
        if insert.is_none()
            && mix_transition.is_none()
            && pending_main_fade.is_none()
            && let Some(worker) = worker.as_mut().filter(|worker| worker.active())
        {
            return match worker.render(mix, &transport, history, l, r) {
                WorkerRender::Complete(report) => (silenced + report.silenced, true),
                failure => {
                    *worker_panicked = matches!(failure, WorkerRender::DevicePanic);
                    l.fill(0.0);
                    r.fill(0.0);
                    (silenced, false)
                }
            };
        }
        let transition = mix_transition
            .as_deref_mut()
            .map(RenderTransition::Installed)
            .or_else(|| {
                pending_main_fade
                    .as_ref()
                    .map(|fade| RenderTransition::BeforeInstall(fade.gain))
            });
        match mix.kernel.render_pulled_with_clock(
            (&transport, history),
            &mix.sources,
            l,
            r,
            insert,
            transition,
        ) {
            Ok(report) => (silenced + report.silenced, report.frames as usize == BLOCK),
            Err(_) => {
                l.fill(0.0);
                r.fill(0.0);
                (silenced, false)
            }
        }
    }
}

/// Adds a rendered node into its source buffer, if the mix names that source.
fn pull(
    mix: &mut crate::mixer::live::LiveMix,
    id: crate::mixer::SourceId,
    node_l: &[f32; BLOCK],
    node_r: &[f32; BLOCK],
) {
    if let Some(index) = mix.sources.index(id) {
        let (l, r) = mix.sources.block_mut(index);
        for (a, x) in l.iter_mut().zip(node_l) {
            *a += x;
        }
        for (a, x) in r.iter_mut().zip(node_r) {
            *a += x;
        }
    }
}

/// Stopped pattern-domain facts for a graph rendered before the processor gave it a host.
fn idle_host(sample_rate: f32) -> grooviq_dsp::HostTransport {
    grooviq_dsp::HostTransport {
        domain: grooviq_dsp::HostDomain::Pattern,
        frame: 0,
        frames: BLOCK as u32,
        sample_rate,
        bpm: 120.0,
        playing: false,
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

/// Fills `chokes` with the queued note-ons of every grouped channel, in channel order (at most
/// [`MAX_CHOKES`]), and returns them.
fn collect_chokes<'a>(
    channels: &[Box<ChannelNode>],
    chokes: &'a mut [Choke; MAX_CHOKES],
) -> &'a [Choke] {
    let mut n = 0;
    for channel in channels {
        let group = channel.choke_group();
        if group == 0 {
            continue;
        }
        for offset in channel.note_on_offsets() {
            if n == MAX_CHOKES {
                return chokes;
            }
            chokes[n] = (group, offset, channel.id());
            n += 1;
        }
    }
    &chokes[..n]
}

/// The offsets, sorted and distinct, at which other channels of `channel`'s group start notes.
fn splits_for<'a>(
    channel: &ChannelNode,
    chokes: &[Choke],
    splits: &'a mut [u32; MAX_CHOKES],
) -> &'a [u32] {
    let group = channel.choke_group();
    if group == 0 || chokes.is_empty() {
        return &[];
    }
    let mut n = 0;
    for &(g, offset, id) in chokes {
        if g == group && id != channel.id() {
            splits[n] = offset;
            n += 1;
        }
    }
    let splits = &mut splits[..n];
    // In place: no allocation.
    splits.sort_unstable();
    let mut distinct = 0;
    for i in 0..n {
        if i == 0 || splits[i] != splits[distinct - 1] {
            splits[distinct] = splits[i];
            distinct += 1;
        }
    }
    &splits[..distinct]
}

/// Adds a node's block to the master bus.
fn mix_in(
    l: &mut [f32; BLOCK],
    r: &mut [f32; BLOCK],
    node_l: &[f32; BLOCK],
    node_r: &[f32; BLOCK],
) {
    for (master, node) in l.iter_mut().zip(node_l.iter()) {
        *master += node;
    }
    for (master, node) in r.iter_mut().zip(node_r.iter()) {
        *master += node;
    }
}

/// Zeroes a block that holds NaN or infinity. Returns true if it had to.
fn guard(l: &mut [f32], r: &mut [f32]) -> bool {
    if l.iter().chain(r.iter()).all(|x| x.is_finite()) {
        return false;
    }
    l.fill(0.0);
    r.fill(0.0);
    true
}

/// A linear ramp that reaches its target after a fixed number of samples.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Ramp {
    value: f32,
    target: f32,
    step: f32,
    left: u32,
}

impl Ramp {
    pub(crate) fn at(value: f32) -> Self {
        Self {
            value,
            target: value,
            step: 0.0,
            left: 0,
        }
    }

    /// Heads for `target`, arriving after `samples` samples.
    pub(crate) fn start(&mut self, target: f32, samples: u32) {
        self.target = target;
        self.left = samples.max(1);
        self.step = (target - self.value) / self.left as f32;
    }

    /// The value for the next sample.
    pub(crate) fn tick(&mut self) -> f32 {
        if self.left > 0 {
            self.left -= 1;
            self.value = if self.left == 0 {
                self.target
            } else {
                self.value + self.step
            };
        }
        self.value
    }

    pub(crate) fn remaining(&self) -> u32 {
        self.left
    }

    pub(crate) fn done(&self) -> bool {
        self.left == 0
    }

    pub(crate) fn target(&self) -> f32 {
        self.target
    }

    /// Ticks `samples` times, discarding the values (bit for bit the same state).
    pub(crate) fn advance(&mut self, samples: u32) {
        for _ in 0..samples.min(self.left) {
            self.tick();
        }
    }
}

/// A sine test tone. The phase is f64 so the pitch stays exact; every change of level ramps.
struct ToneNode {
    sample_rate: f64,
    ramp_len: u32,
    on: bool,
    /// Linear gain while on.
    gain: f32,
    /// Cycles, 0..1.
    phase: f64,
    /// Cycles per sample.
    step: f64,
    level: Ramp,
}

impl ToneNode {
    fn new(sample_rate: f32, ramp_len: u32) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            ramp_len,
            on: false,
            gain: 0.0,
            phase: 0.0,
            step: 0.0,
            level: Ramp::at(0.0),
        }
    }

    fn target(&self) -> f32 {
        if self.on { self.gain } else { 0.0 }
    }

    fn set(&mut self, on: bool, hz: f32, gain_db: f32) {
        self.on = on;
        self.step = f64::from(hz) / self.sample_rate;
        self.gain = db_to_gain(gain_db);
        self.level.start(self.target(), self.ramp_len);
    }

    fn switch_off(&mut self) {
        self.on = false;
        self.level.start(0.0, self.ramp_len);
    }

    fn render(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (a, b) in l.iter_mut().zip(r.iter_mut()) {
            let level = self.level.tick();
            let s = if level == 0.0 {
                // Silent: the next start begins at phase 0.
                self.phase = 0.0;
                0.0
            } else {
                let s = libm::sin(self.phase * TAU) as f32 * level;
                self.phase = (self.phase + self.step).fract();
                s
            };
            *a = s;
            *b = s;
        }
    }

    /// Clears the phase and ramps back in from silence, keeping the settings.
    fn reset(&mut self) {
        self.phase = 0.0;
        self.level = Ramp::at(0.0);
        self.level.start(self.target(), self.ramp_len);
    }
}

/// The synth, plus the fade `AllSoundOff` starts.
struct SynthNode {
    device: Box<dyn Device>,
    ramp_len: u32,
    /// Output gain while fading out after `AllSoundOff`; the synth resets when it reaches 0.
    fade: Option<Ramp>,
    #[cfg(feature = "test-hooks")]
    nan_next: bool,
    #[cfg(feature = "test-hooks")]
    panic_next: bool,
}

impl SynthNode {
    fn new(sample_rate: f32, ramp_len: u32) -> Self {
        Self {
            device: grooviq_dsp::create("synth", sample_rate)
                .expect("grooviq-dsp always provides the synth"),
            ramp_len,
            fade: None,
            #[cfg(feature = "test-hooks")]
            nan_next: false,
            #[cfg(feature = "test-hooks")]
            panic_next: false,
        }
    }

    fn fade_out(&mut self) {
        if self.fade.is_none() {
            let mut fade = Ramp::at(1.0);
            fade.start(0.0, self.ramp_len);
            self.fade = Some(fade);
        }
    }

    fn render(&mut self, l: &mut [f32], r: &mut [f32], events: &[NoteEvent]) {
        #[cfg(feature = "test-hooks")]
        if std::mem::take(&mut self.panic_next) {
            panic!("{}", crate::INJECTED_PANIC);
        }
        self.device.process(l, r, None, events);
        if let Some(fade) = &mut self.fade {
            for (a, b) in l.iter_mut().zip(r.iter_mut()) {
                let gain = fade.tick();
                *a *= gain;
                *b *= gain;
            }
            let silent = fade.done();
            if silent {
                // Every voice is released at once now that nothing can be heard.
                self.reset();
            }
        }
        #[cfg(feature = "test-hooks")]
        if std::mem::take(&mut self.nan_next) {
            l[0] = f32::NAN;
        }
    }

    fn reset(&mut self) {
        self.device.reset();
        self.fade = None;
    }
}

#[cfg(test)]
impl Graph {
    pub(crate) fn observe_synth(&mut self, device: Box<dyn grooviq_dsp::Device>) {
        self.synth.device = device;
    }
    pub(crate) fn channel_gain_target(&self) -> f32 {
        self.channels[0].gain_target()
    }
}
