//! Native sampler editor. Lock order is session, editor, controller.
//! Analysis and waveform scans borrow an immutable PCM snapshot off-lock.
#[path = "sampler_cmds/types.rs"]
mod types;
use grooviq_engine::{AudioOutput, ChannelId, ControlError, Controller, SampleBuf, SamplerPreview};
use grooviq_project::{
    ProjectKey, TimeSignature,
    notes::sampler_write::WriteMode,
    sampler_edit::{SourceView, Suggestions, suggest_cancellable},
    session::{
        RenderedBank, SamplerDecision, SamplerPlan, SamplerStamp, Session, SessionError,
        SliceWritePlan,
    },
};
use std::{
    num::NonZeroU64,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicUsize, Ordering},
    },
    time::Instant,
};
use tauri::{AppHandle, State, webview::PageLoadEvent};
pub use types::*;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}
const STALE: &str = "This sound has changed in the meantime. Nothing was applied. Try again.";
// A try_lock miss on a later poll cannot undo a cancellation already observed.
fn remember_cancellation(check: impl Fn() -> bool) -> impl Fn() -> bool {
    let stopped = std::cell::Cell::new(false);
    move || {
        if !stopped.get() && check() {
            stopped.set(true);
        }
        stopped.get()
    }
}

fn text(e: SessionError) -> String {
    match e {
        SessionError::Engine(ControlError::Full) => {
            "The sound engine is busy. Try again in a moment.".into()
        }
        other => other.to_string(),
    }
}

fn view(s: &Session, channel: u32) -> Result<SamplerView, String> {
    let trim = s.sampler_trim_view(channel).map_err(text)?;
    let row = s
        .project()
        .channels
        .iter()
        .find(|row| row.id == channel)
        .ok_or(STALE)?;
    Ok(SamplerView {
        channel,
        name: row.name.clone(),
        bpm: s.project().bpm,
        beats: s.project().time_signature.beats,
        unit: s.project().time_signature.unit,
        trim,
        rate: s.sample(channel).map(|p| p.rate as u32),
        quarantined: row.sampler_quarantined(),
        recipe: row.recipe().map(Into::into),
        pattern: s.project().current_pattern,
        revision: s.arrangement_version().revision.to_string(),
    })
}

fn reply(s: &Session, channel: u32, result: Result<SamplerResult, String>) -> SamplerReply {
    SamplerReply {
        state: view(s, channel).ok(),
        result: result.unwrap_or_else(|message| SamplerResult::Refused { message }),
    }
}

impl SamplerTarget {
    fn check(&self, s: &Session) -> Result<(), String> {
        if s.sampler_trim_view(self.channel)
            .is_ok_and(|v| v.stamp == self.stamp)
        {
            Ok(())
        } else {
            Err(STALE.into())
        }
    }
}

#[derive(Clone, PartialEq)]
struct Timing {
    bpm: f32,
    meter: TimeSignature,
    key: Option<ProjectKey>,
}
impl Timing {
    fn read(s: &Session) -> Self {
        let p = s.project();
        Self {
            bpm: p.bpm,
            meter: p.time_signature,
            key: p.key.clone(),
        }
    }
}
struct Analysis {
    stamp: SamplerStamp,
    channel: u32,
    id: String,
    timing: Timing,
    one_shot: bool,
    started: bool,
    suggestions: Option<Suggestions>,
}
impl Analysis {
    fn check(&self, s: &Session, target: &SamplerTarget, id: &str) -> Result<(), String> {
        if self.channel != target.channel
            || self.id != id
            || self.timing != Timing::read(s)
            || !s
                .sampler_stamp(target.channel)
                .is_ok_and(|stamp| self.stamp.same_source(&stamp))
        {
            return Err(STALE.into());
        }
        Ok(())
    }
}

struct Snapshot {
    source: Arc<SampleBuf>,
    filename: String,
    timing: Timing,
    one_shot: bool,
}
impl Snapshot {
    fn run(&self, cancelled: impl Fn() -> bool) -> Result<Suggestions, String> {
        let pcm = &self.source;
        suggest_cancellable(
            SourceView {
                left: &pcm.l,
                right: &pcm.r,
                rate: pcm.rate as u32,
                filename: &self.filename,
                loop_bpm: None,
                one_shot: self.one_shot,
            },
            self.timing.bpm,
            self.timing.meter,
            cancelled,
        )
        .map_err(|_| {
            "Couldn't find hits or a tempo in this sound. You can still cut it by hand.".into()
        })
    }
}

enum Plan {
    Edit(Box<SamplerPlan>, Option<String>),
    Write(SliceWritePlan),
}
struct Pending {
    id: String,
    target: SamplerTarget,
    plan: Plan,
}

// The window owns at most one suggestion set and one confirmation.
// Replacing either invalidates its old ticket, even on the same sound.
#[derive(Default)]
struct Editor {
    serial: u64,
    analysis: Option<Analysis>,
    pending: Option<Pending>,
    planning: Option<String>,
}

impl Editor {
    fn ticket(&mut self) -> Result<String, String> {
        self.serial = self
            .serial
            .checked_add(1)
            .ok_or("Sampler tickets exhausted.")?;
        Ok(self.serial.to_string())
    }
    fn begin_analysis(
        &mut self,
        s: &Session,
        target: SamplerTarget,
        one_shot: bool,
    ) -> Result<SamplerResult, String> {
        target.check(s)?;
        let ticket = self.ticket()?;
        self.analysis = Some(Analysis {
            stamp: s.sampler_stamp(target.channel).map_err(text)?,
            channel: target.channel,
            id: ticket.clone(),
            one_shot,
            timing: Timing::read(s),
            started: false,
            suggestions: None,
        });
        Ok(SamplerResult::AnalysisReady { ticket })
    }
    fn snapshot(
        &mut self,
        s: &Session,
        target: &SamplerTarget,
        id: &str,
    ) -> Result<Snapshot, String> {
        let a = self.analysis.as_mut().ok_or(STALE)?;
        target.check(s)?;
        a.check(s, target, id)?;
        if a.started {
            return Err(STALE.into());
        }
        let source = s
            .sample(target.channel)
            .ok_or("Relink this sample first.")?;
        let row = s
            .project()
            .channels
            .iter()
            .find(|r| r.id == target.channel)
            .ok_or(STALE)?;
        let filename = row
            .sample
            .as_ref()
            .and_then(|sample| sample.path.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        a.started = true;
        Ok(Snapshot {
            source,
            filename,
            timing: a.timing.clone(),
            one_shot: a.one_shot,
        })
    }
    fn finish(
        &mut self,
        s: &Session,
        target: &SamplerTarget,
        id: String,
        snapshot: &Snapshot,
        suggestions: Suggestions,
    ) -> Result<SamplerResult, String> {
        let a = self.analysis.as_mut().ok_or(STALE)?;
        a.check(s, target, &id)?;
        if !s
            .sample(target.channel)
            .is_some_and(|pcm| Arc::ptr_eq(&pcm, &snapshot.source))
        {
            return Err(STALE.into());
        }
        let public = SamplerSuggestions::new(&suggestions, s.project().key.as_ref());
        a.suggestions = Some(suggestions);
        Ok(SamplerResult::Analysed {
            ticket: id,
            suggestions: public,
        })
    }

    fn change(
        &self,
        s: &Session,
        target: &SamplerTarget,
        action: SamplerAction,
    ) -> Result<(Option<String>, grooviq_project::session::SamplerChange), String> {
        target.check(s)?;
        if let SamplerAction::Accept { ticket, .. } = &action {
            let a = self.analysis.as_ref().ok_or(STALE)?;
            a.check(s, target, ticket)?;
            Ok((Some(ticket.clone()), action.change(a.suggestions.as_ref())?))
        } else {
            Ok((None, action.change(None)?))
        }
    }

    fn plan_write(
        &mut self,
        s: &Session,
        target: SamplerTarget,
        revision: String,
        mode: SamplerWriteMode,
    ) -> Result<SamplerResult, String> {
        target.check(s)?;
        let mut stamp = s.arrangement_version();
        stamp.revision = number(&revision)?;
        let mode = match mode {
            SamplerWriteMode::Notes => WriteMode::Notes,
            SamplerWriteMode::Steps => WriteMode::Steps,
        };
        let plan = s
            .plan_slice_write(stamp, target.channel, mode)
            .map_err(text)?;
        let ticket = self.ticket()?;
        let row = s
            .project()
            .channels
            .iter()
            .find(|r| r.id == target.channel)
            .ok_or(STALE)?;
        let mut warnings = Vec::new();
        let n = plan.replaced_notes();
        if n > 0 {
            let noun = if n == 1 { "note" } else { "notes" };
            warnings.push(format!(
                "Replaces {n} {noun} of {} in this pattern.",
                row.name
            ));
        }
        let existing = plan.existing_channels();
        if existing > 0 {
            let plays = if existing == 1 {
                "channel already plays"
            } else {
                "channels already play"
            };
            warnings.push(format!(
                "{existing} {plays} this sound. Add {} more?",
                plan.new_channels()
            ));
        }
        self.planning = None;
        let result = SamplerResult::WritePlanned {
            confirmation: (!warnings.is_empty()).then(|| warnings.join(" ")),
            ticket: ticket.clone(),
            replaced_notes: plan.replaced_notes() as u32,
            added_notes: plan.added_notes() as u32,
            new_channels: plan.new_channels() as u32,
            existing_channels: plan.existing_channels() as u32,
        };
        self.pending = Some(Pending {
            id: ticket,
            target,
            plan: Plan::Write(plan),
        });
        Ok(result)
    }

    fn decide(
        &mut self,
        s: &mut Session,
        target: SamplerTarget,
        id: String,
        decision: SamplerChoice,
        write: bool,
        bank: Option<RenderedBank>,
    ) -> Result<SamplerResult, String> {
        let pending = self.pending.as_ref().filter(|p| {
            p.target == target && p.id == id && matches!(p.plan, Plan::Write(_)) == write
        });
        let decision = match decision {
            SamplerChoice::Discard => {
                if pending.is_some() {
                    self.pending = None;
                }
                return Ok(SamplerResult::Current);
            }
            SamplerChoice::Apply => SamplerDecision::Apply,
            SamplerChoice::Confirm => SamplerDecision::Confirm,
        };
        target.check(s)?;
        let needs = match &pending.ok_or(STALE)?.plan {
            Plan::Edit(plan, origin) => {
                if let Some(ticket) = origin {
                    self.analysis
                        .as_ref()
                        .ok_or(STALE)?
                        .check(s, &target, ticket)?;
                }
                plan.affected_notes() != 0
            }
            Plan::Write(plan) => plan.needs_confirmation(),
        };
        if needs && decision != SamplerDecision::Confirm {
            return Err("Confirm the changes first.".into());
        }
        let now = Instant::now();
        let before = s.arrangement_version();
        let view = match self.pending.take().ok_or(STALE)?.plan {
            Plan::Edit(plan, _) => s.apply_sampler_edit_with_bank(*plan, decision, now, bank),
            Plan::Write(plan) => s.write_slices(plan, decision, now),
        }
        .map_err(text)?;
        if s.arrangement_version() == before {
            return Ok(SamplerResult::Current);
        }
        Ok(SamplerResult::Applied {
            view: Box::new(view),
        })
    }
}

#[derive(Clone)]
pub struct SamplerState {
    session: Arc<Mutex<Session>>,
    controller: Arc<Mutex<Controller>>,
    output: Arc<AudioOutput>,
    editor: Arc<Mutex<Editor>>,
    audition: Arc<Mutex<Option<NonZeroU64>>>,
    jobs: Arc<Jobs>,
    page: Arc<AtomicUsize>,
}

// Register the latest request before waiting. Only one expensive preparation
// runs at a time, and nobody waits for it while holding the session lock.
#[derive(Default)]
struct Jobs {
    analysis: Mutex<()>,
    waveform: Mutex<()>,
    plan: Mutex<()>,
    apply: Mutex<()>,
    #[cfg(test)]
    waiting_for_apply: tests::Gate,
    relinks: Mutex<std::collections::HashMap<u32, std::sync::Weak<()>>>,
    #[cfg(test)]
    during_render: tests::Gate,
    #[cfg(test)]
    before_publish: tests::Gate,
    #[cfg(test)]
    busy_on_last_check: std::sync::atomic::AtomicBool,
    #[cfg(test)]
    after_plan_snapshot: tests::Gate,
    #[cfg(test)]
    before_audition: tests::Gate,
}

impl SamplerState {
    pub fn new(
        session: Arc<Mutex<Session>>,
        controller: Arc<Mutex<Controller>>,
        output: Arc<AudioOutput>,
    ) -> Self {
        Self {
            session,
            controller,
            output,
            editor: Default::default(),
            audition: Default::default(),
            jobs: Default::default(),
            page: Default::default(),
        }
    }
    pub fn page_load(&self, event: PageLoadEvent) {
        match event {
            PageLoadEvent::Started => self.close(),
            // Stop a late audition from the old document without revoking new tickets.
            PageLoadEvent::Finished => self.stop_audition(&mut lock(&self.audition)),
        }
    }

    fn stop_audition(&self, current: &mut Option<NonZeroU64>) {
        if let Some(token) = current.take() {
            lock(&self.controller).stop_sampler_preview(token);
        }
    }

    pub fn close(&self) {
        {
            let mut current = lock(&self.audition);
            self.page.fetch_add(1, Ordering::Release);
            self.stop_audition(&mut current);
        }
        let mut editor = lock(&self.editor);
        editor.analysis = None;
        editor.pending = None;
        editor.planning = None;
    }

    fn preview_status(&self, token: String, stop: bool) -> SamplerReply {
        let mut current = lock(&self.audition);
        let id = number(&token).ok().and_then(NonZeroU64::new);
        let position = id.filter(|id| Some(*id) == *current).and_then(|id| {
            let controller = lock(&self.controller);
            if stop {
                controller.stop_sampler_preview(id);
                *current = None;
            }
            controller.sampler_preview_position(id)
        });
        SamplerReply {
            state: None,
            result: SamplerResult::Preview { token, position },
        }
    }

    // Take this before any session/editor lock. A plan holds it only for its
    // snapshot. An accepted Apply holds it until its bank has been published.
    fn apply_guard(&self) -> MutexGuard<'_, ()> {
        #[cfg(test)]
        if self.jobs.apply.try_lock().is_err() {
            self.jobs.waiting_for_apply.run();
        }
        lock(&self.jobs.apply)
    }

    fn plan(
        &self,
        page: usize,
        target: SamplerTarget,
        action: SamplerAction,
    ) -> Result<SamplerResult, String> {
        let (ticket, input, origin, change) = {
            let _guard = self.apply_guard();
            let s = lock(&self.session);
            let mut editor = lock(&self.editor);
            if self.page.load(Ordering::Acquire) != page {
                return Err(STALE.into());
            }
            let (origin, change) = editor.change(&s, &target, action)?;
            let stamp = s.sampler_stamp(target.channel).map_err(text)?;
            let input = s.sampler_plan_snapshot(&stamp).map_err(text)?;
            let ticket = editor.ticket()?;
            editor.pending = None;
            editor.planning = Some(ticket.clone());
            (ticket, input, origin, change)
        };
        #[cfg(test)]
        self.jobs.after_plan_snapshot.run();
        let _plan = lock(&self.jobs.plan);
        let suggested_cuts = origin.is_some()
            && matches!(
                change,
                grooviq_project::session::SamplerChange::Recut { .. }
            );
        let plan = {
            let cancelled = remember_cancellation(|| {
                self.page.load(Ordering::Acquire) != page
                    || self
                        .editor
                        .try_lock()
                        .is_ok_and(|e| e.planning.as_ref() != Some(&ticket))
            });
            if cancelled() {
                return Err(STALE.into());
            }
            let plan = input.plan_cancellable(change, &cancelled);
            if cancelled() {
                return Err(STALE.into());
            }
            plan.map_err(text)?
        };
        if suggested_cuts && let Some(edit) = plan.recipe() {
            let trim = edit.map.trim_range();
            // The first slice always starts at frame zero, even on a trimmed sound.
            if edit
                .map
                .slices()
                .iter()
                .skip(1)
                .any(|cut| !trim.contains(&cut.start))
            {
                return Err(
                    "Some hits are outside the trim. Adjust the trim and try again.".into(),
                );
            }
        }
        let mut editor = lock(&self.editor);
        if editor.planning.as_ref() != Some(&ticket) {
            return Err(STALE.into());
        }
        let result = SamplerResult::Planned {
            ticket: ticket.clone(),
            affected_notes: plan.affected_notes() as u32,
            recipe: plan.recipe().map(Into::into),
        };
        editor.planning = None;
        editor.pending = Some(Pending {
            id: ticket,
            target,
            plan: Plan::Edit(Box::new(plan), origin),
        });
        Ok(result)
    }

    fn scan(
        &self,
        snapshot: &Snapshot,
        target: &SamplerTarget,
        ticket: &str,
    ) -> Result<Suggestions, String> {
        snapshot.run(|| {
            // Do not block a scan behind a save. Publication rechecks ownership.
            let Ok(s) = self.session.try_lock() else {
                return false;
            };
            let editor = lock(&self.editor);
            !editor
                .analysis
                .as_ref()
                .is_some_and(|a| a.check(&s, target, ticket).is_ok())
        })
    }

    fn analyse(&self, target: &SamplerTarget, ticket: String) -> Result<SamplerResult, String> {
        let _worker = self
            .jobs
            .analysis
            .try_lock()
            .map_err(|_| "Sampler analysis is busy. Try again.")?;
        let snapshot = {
            let s = lock(&self.session);
            lock(&self.editor).snapshot(&s, target, &ticket)?
        };
        let suggestions = self.scan(&snapshot, target, &ticket);
        let s = lock(&self.session);
        let mut editor = lock(&self.editor);
        match suggestions {
            Ok(result) => editor.finish(&s, target, ticket, &snapshot, result),
            Err(error) => {
                let a = editor.analysis.as_ref().ok_or(STALE)?;
                a.check(&s, target, &ticket)?;
                Err(error)
            }
        }
    }

    fn peaks(
        &self,
        target: &SamplerTarget,
        start: u32,
        end: u32,
        bins: u32,
    ) -> Result<SamplerResult, String> {
        let _worker = self
            .jobs
            .waveform
            .try_lock()
            .map_err(|_| "The waveform is busy. Try again.")?;
        let source = {
            let s = lock(&self.session);
            target.check(&s)?;
            s.sample(target.channel)
                .ok_or("Relink this sample first.")?
        };
        if start >= end
            || end as usize > source.len()
            || !(1..=4096).contains(&bins)
            || bins > end - start
        {
            return Err("Invalid sampler waveform range or bin count.".into());
        }
        let edge =
            |i| start as usize + (u64::from(end - start) * u64::from(i) / u64::from(bins)) as usize;
        let pairs = (0..bins)
            .map(|i| {
                let range = edge(i)..edge(i + 1);
                let peak = grooviq_engine::waveform::Peak::from_frames(
                    &source.l[range.clone()],
                    &source.r[range],
                );
                [peak.l_min.min(peak.r_min), peak.l_max.max(peak.r_max)]
            })
            .collect();
        Ok(SamplerResult::Peaks { pairs })
    }

    // A plan awaiting confirmation owns no rendered PCM. Keep the work permit
    // through admission so the next render cannot overlap this temporary bank.
    fn render_for_apply(
        &self,
        page: usize,
        request: &SamplerRequest,
    ) -> Result<Option<(MutexGuard<'_, ()>, RenderedBank)>, String> {
        let SamplerRequest::Apply {
            target,
            ticket,
            decision,
        } = request
        else {
            return Ok(None);
        };
        if matches!(decision, SamplerChoice::Discard) {
            return Ok(None);
        }
        let job = {
            let s = lock(&self.session);
            let editor = lock(&self.editor);
            let pending = editor
                .pending
                .as_ref()
                .filter(|p| p.id == *ticket && p.target == *target)
                .ok_or(STALE)?;
            let Plan::Edit(plan, _) = &pending.plan else {
                return Err(STALE.into());
            };
            if plan.affected_notes() != 0 && !matches!(decision, SamplerChoice::Confirm) {
                return Ok(None);
            }
            s.sampler_render(plan).map_err(text)?
        };
        let Some(job) = job else { return Ok(None) };
        let permit = lock(&self.jobs.plan);
        let cancelled = remember_cancellation(|| {
            #[cfg(test)]
            self.jobs.during_render.run();
            self.page.load(Ordering::Acquire) != page
                || self
                    .editor
                    .try_lock()
                    .is_ok_and(|e| e.pending.as_ref().is_none_or(|p| p.id != *ticket))
                || self
                    .session
                    .try_lock()
                    .is_ok_and(|s| target.check(&s).is_err())
        });
        let bank = job.render(&cancelled);
        #[cfg(test)]
        let _busy = self
            .jobs
            .busy_on_last_check
            .load(Ordering::Relaxed)
            .then(|| lock(&self.editor));
        if cancelled() {
            return Err(STALE.into());
        }
        Ok(Some((permit, bank.map_err(text)?)))
    }

    pub(crate) fn relink_job(&self, channel: u32, stamp: SamplerStamp) -> RelinkJob {
        let token = Arc::new(());
        let mut jobs = lock(&self.jobs.relinks);
        jobs.retain(|_, job| job.strong_count() > 0);
        jobs.insert(channel, Arc::downgrade(&token));
        RelinkJob {
            state: self.clone(),
            page: self.page.load(Ordering::Acquire),
            channel,
            stamp,
            token,
        }
    }

    fn command(
        &self,
        page: usize,
        request: SamplerRequest,
        notify: impl FnOnce(u32, u32),
    ) -> SamplerReply {
        use SamplerRequest::*;
        let (target, result) = match request {
            Stop { token } => return self.preview_status(token, true),
            Progress { token } => return self.preview_status(token, false),
            Analyse { target, ticket } => {
                let result = self.analyse(&target, ticket);
                (target, result)
            }
            Peaks {
                target,
                start,
                end,
                bins,
            } => {
                let result = self.peaks(&target, start, end, bins);
                (target, result)
            }
            Plan { target, action } => {
                let result = self.plan(page, target.clone(), action);
                (target, result)
            }
            request => {
                let _guard = matches!(
                    request,
                    PlanWrite { .. }
                        | PrepareAnalysis { .. }
                        | CancelAnalysis { .. }
                        | Apply {
                            decision: SamplerChoice::Apply | SamplerChoice::Confirm,
                            ..
                        }
                )
                .then(|| self.apply_guard());
                let (_permit, bank) = match self.render_for_apply(page, &request) {
                    Ok(Some((permit, bank))) => (Some(permit), Some(bank)),
                    Ok(None) => (None, None),
                    Err(message) => {
                        let Apply { target, .. } = request else {
                            unreachable!()
                        };
                        return reply(&lock(&self.session), target.channel, Err(message));
                    }
                };
                #[cfg(test)]
                if bank.is_some() {
                    self.jobs.before_publish.run();
                }
                let mut s = lock(&self.session);
                let before = s.notes_revision();
                let mut editor = lock(&self.editor);
                // A request may have been queued on the blocking pool when the page closed.
                if page != self.page.load(Ordering::Acquire) {
                    return SamplerReply {
                        state: None,
                        result: SamplerResult::Refused {
                            message: STALE.into(),
                        },
                    };
                }
                let channel = match &request {
                    View {
                        channel,
                        generation,
                    } => {
                        let state = (*generation == s.generation())
                            .then(|| view(&s, *channel).ok())
                            .flatten();
                        return SamplerReply {
                            result: if state.is_some() {
                                SamplerResult::Current
                            } else {
                                SamplerResult::Refused {
                                    message: STALE.into(),
                                }
                            },
                            state,
                        };
                    }
                    PrepareAnalysis { target, .. }
                    | CancelAnalysis { target, .. }
                    | PlanWrite { target, .. }
                    | Apply { target, .. }
                    | Write { target, .. }
                    | Preview { target, .. } => target.channel,
                    _ => unreachable!(),
                };
                let result = (|| match request {
                    PrepareAnalysis { target, one_shot } => {
                        editor.begin_analysis(&s, target, one_shot)
                    }
                    CancelAnalysis { target, ticket } => {
                        if editor
                            .analysis
                            .as_ref()
                            .is_some_and(|a| a.id == ticket && a.channel == target.channel)
                        {
                            editor.analysis = None;
                        }
                        Ok(SamplerResult::Current)
                    }
                    PlanWrite {
                        target,
                        revision,
                        mode,
                    } => editor.plan_write(&s, target, revision, mode),
                    Apply {
                        target,
                        ticket,
                        decision,
                    } => editor.decide(&mut s, target, ticket, decision, false, bank),
                    Write {
                        target,
                        ticket,
                        decision,
                    } => editor.decide(&mut s, target, ticket, decision, true, None),
                    Preview {
                        target,
                        sound,
                        repeat,
                    } => {
                        target.check(&s)?;
                        let id = ChannelId(channel);
                        let instance = lock(&self.controller).channel_instance(id).ok_or(STALE)?;
                        let mode = match sound {
                            SamplerAudition::Edited => SamplerPreview::Edited,
                            SamplerAudition::Original => SamplerPreview::Original,
                            SamplerAudition::OriginalKey { key } => {
                                SamplerPreview::OriginalKey(key)
                            }
                        };
                        #[cfg(test)]
                        self.jobs.before_audition.run();
                        let mut current = lock(&self.audition);
                        if self.page.load(Ordering::Acquire) != page {
                            return Err(STALE.into());
                        }
                        let token = self
                            .output
                            .begin_sampler_preview(id, instance, mode, repeat)
                            .map_err(|error| text(SessionError::Engine(error)))?;
                        *current = Some(token);
                        Ok(SamplerResult::Preview {
                            token: token.to_string(),
                            position: lock(&self.controller).sampler_preview_position(token),
                        })
                    }
                    _ => unreachable!(),
                })();
                let response = reply(&s, channel, result);
                let after = s.notes_revision();
                drop(editor);
                drop(s);
                drop(_guard);
                if before != after {
                    notify(before, after);
                }
                return response;
            }
        };
        self.publish(&target, result)
    }

    fn publish(
        &self,
        target: &SamplerTarget,
        result: Result<SamplerResult, String>,
    ) -> SamplerReply {
        let s = lock(&self.session);
        let current = match &result {
            Ok(SamplerResult::Analysed { ticket, .. }) => lock(&self.editor)
                .analysis
                .as_ref()
                .ok_or_else(|| STALE.to_owned())
                .and_then(|a| a.check(&s, target, ticket)),
            _ => target.check(&s),
        };
        reply(&s, target.channel, current.and(result))
    }
}

pub(crate) struct RelinkJob {
    state: SamplerState,
    page: usize,
    channel: u32,
    stamp: SamplerStamp,
    token: Arc<()>,
}
impl RelinkJob {
    pub(crate) fn run(
        self,
        snapshot: grooviq_project::session::SamplerRelinkSnapshot,
        path: &std::path::Path,
        decode: impl FnOnce() -> Result<(grooviq_project::SampleFile, Arc<SampleBuf>), String>,
    ) -> Result<grooviq_project::session::ProjectView, String> {
        let cancelled = || {
            self.state.page.load(Ordering::Acquire) != self.page
                || lock(&self.state.jobs.relinks)
                    .get(&self.channel)
                    .is_none_or(|active| !active.ptr_eq(&Arc::downgrade(&self.token)))
        };
        let stale_source =
            |s: &Session| s.sampler_stamp(self.channel).ok().as_ref() != Some(&self.stamp);
        if cancelled() {
            return Err(STALE.into());
        }
        let (file, sample) = decode()?;
        let _permit = lock(&self.state.jobs.plan);
        let stopped = || {
            cancelled()
                || self
                    .state
                    .session
                    .try_lock()
                    .is_ok_and(|s| stale_source(&s))
        };
        if stopped() {
            return Err(STALE.into());
        }
        let prepared = snapshot.prepare(file, sample, &stopped);
        let mut s = lock(&self.state.session);
        if cancelled() || stale_source(&s) {
            return Err(STALE.into());
        }
        s.apply_sampler_relink(prepared.map_err(text)?, path, Instant::now())
            .map_err(text)
    }
}

#[tauri::command]
pub async fn sampler_command(
    app: AppHandle,
    state: State<'_, SamplerState>,
    request: self::SamplerRequest,
) -> Result<self::SamplerReply, String> {
    let state = state.inner().clone();
    let page = state.page.load(Ordering::Acquire);
    if matches!(
        request,
        SamplerRequest::Stop { .. } | SamplerRequest::Progress { .. }
    ) {
        return Ok(state.command(page, request, |_, _| {}));
    }
    tauri::async_runtime::spawn_blocking(move || {
        state.command(page, request, |before, after| {
            crate::notes_cmds::notes_changed(&app, before, after)
        })
    })
    .await
    .map_err(|_| "Sampler work stopped. Try again.".to_string())
}

#[cfg(test)]
#[path = "sampler_cmds/tests.rs"]
mod tests;
