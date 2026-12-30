//! Quitting: when a window close or a quit waits for the person, and what each way of ending
//! leaves in the recovery folder. Pure of Tauri, so every case is tested here; the run loop in
//! `lib.rs` only calls these.

use crate::lock;
use grooviq_project::recovery::RecoveryDir;
use grooviq_project::session::Session;
use std::io;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

/// The UI may hold an adjustment before the session has its first unsaved edit.
#[derive(Debug, Default)]
pub(crate) struct ExitState {
    confirmed: AtomicBool,
    pending_input: AtomicBool,
}

impl ExitState {
    pub(crate) fn update_input(&self, session: &Session, generation: u64, pending: bool) {
        if session.generation() == generation {
            self.set_pending_input(pending);
        }
    }

    pub(crate) fn page_started(&self, label: &str) {
        if label == "main" {
            self.set_pending_input(false);
        }
    }

    pub(crate) fn set_pending_input(&self, pending: bool) {
        self.pending_input.store(pending, Ordering::Release);
    }

    pub(crate) fn hold(&self, session: &Mutex<Session>, forced: bool) -> bool {
        !forced
            && !self.confirmed.load(Ordering::Acquire)
            && (self.pending_input.load(Ordering::Acquire) || lock(session).needs_confirmation())
    }
}

/// Removes the autosave and the lock: the next launch offers nothing. Once only; later calls
/// do nothing.
fn clean_exit(recovery: &Mutex<Option<RecoveryDir>>) -> io::Result<()> {
    match lock(recovery).take() {
        Some(dir) => dir.clean_exit(),
        None => Ok(()),
    }
}

/// The person chose to quit (they saved, or chose to lose the changes): from now on nothing
/// holds the exit, and the recovery folder is cleaned.
pub(crate) fn confirm_exit(
    exit: &ExitState,
    recovery: &Mutex<Option<RecoveryDir>>,
) -> io::Result<()> {
    exit.confirmed.store(true, Ordering::Release);
    clean_exit(recovery)
}

/// The app is ending. With unsaved changes the person did not choose to lose (a forced quit),
/// a last autosave is written and the lock stays, so the next launch offers the work back;
/// otherwise the exit is clean.
pub(crate) fn end_session(
    exit: &ExitState,
    session: &Mutex<Session>,
    recovery: &Mutex<Option<RecoveryDir>>,
) -> io::Result<()> {
    // A UI preview alone has no project data to recover.
    if exit.confirmed.load(Ordering::Acquire) || !lock(session).needs_confirmation() {
        return clean_exit(recovery);
    }
    let snapshot = lock(session).autosave_snapshot(Instant::now());
    // Taken out and dropped without a clean exit: the lock file stays behind.
    let Some(dir) = lock(recovery).take() else {
        return Ok(());
    };
    match snapshot {
        Some((project, samples, original)) => {
            dir.write_autosave(&project, &samples, original.as_deref())
        }
        // Everything unsaved is in the last autosave already.
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::session::Edit;
    use std::path::Path;
    use std::sync::Arc;

    #[test]
    fn page_load_steps_share_one_builder_hook() {
        let mut hooks = include_str!("lib.rs").split(".on_page_load(").skip(1);
        let hook = hooks.next().expect("shared page-load hook");
        assert!(hooks.next().is_none());
        let body = hook.split_once("\n        })").unwrap().0;
        for step in [
            "exit.page_started(",
            "cancel_live_previews(",
            "sampler.page_load(",
        ] {
            assert!(body.contains(step), "missing page-load step {step}");
        }
    }

    fn session(dirty: bool) -> Mutex<Session> {
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut session = Session::new(Arc::new(Mutex::new(controller)));
        if dirty {
            session
                .apply(Edit::SetTempo { bpm: 99.0 }, Instant::now())
                .unwrap();
        }
        Mutex::new(session)
    }

    fn recovery(root: &Path) -> Mutex<Option<RecoveryDir>> {
        let (dir, found) = RecoveryDir::start(root).unwrap();
        assert!(found.is_empty());
        Mutex::new(Some(dir))
    }

    /// What the next launch finds: the newest recovered project's tempo, if any is offered.
    fn next_launch(root: &Path) -> Option<f32> {
        let (dir, found) = RecoveryDir::start(root).unwrap();
        let bpm = found
            .first()
            .map(|r| grooviq_project::load(&r.file).unwrap().project.bpm);
        dir.clean_exit().unwrap();
        bpm
    }

    #[test]
    fn close_and_quit_hold_only_unconfirmed_work() {
        for dirty in [false, true] {
            let session = session(dirty);
            for (pending, confirmed, forced, expected) in [
                (false, false, false, dirty),
                (true, false, false, true),
                (false, true, false, false),
                (true, true, false, false),
                (false, false, true, false),
                (true, false, true, false),
                (false, true, true, false),
                (true, true, true, false),
            ] {
                let exit = ExitState::default();
                exit.set_pending_input(pending);
                exit.confirmed.store(confirmed, Ordering::Release);
                assert_eq!(
                    exit.hold(&session, forced),
                    expected,
                    "dirty={dirty}, pending={pending}, confirmed={confirmed}, forced={forced}"
                );
            }
        }
    }

    #[test]
    fn forced_exit_with_only_a_preview_leaves_no_recovery() {
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        let session = session(false);
        let recovery = recovery(root.path());
        exit.set_pending_input(true);
        assert!(!exit.hold(&session, true));
        end_session(&exit, &session, &recovery).unwrap();
        assert!(!root.path().join("session.lock").exists());
        assert_eq!(next_launch(root.path()), None);
    }

    #[test]
    fn closing_without_unsaved_changes_is_not_held() {
        let exit = ExitState::default();
        assert!(!exit.hold(&session(false), false));
    }

    #[test]
    fn closing_with_unsaved_changes_waits_for_the_person() {
        let exit = ExitState::default();
        let session = session(true);
        assert!(
            exit.hold(&session, false),
            "window close and quit are both held"
        );
        assert!(
            exit.hold(&session, false),
            "and stay held until the person chooses"
        );
    }

    #[test]
    fn after_app_exit_nothing_holds_and_nothing_is_left_to_recover() {
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        let session = session(true);
        let recovery = recovery(root.path());
        lock(&recovery)
            .as_ref()
            .unwrap()
            .write_autosave(&lock(&session).project().clone(), &Default::default(), None)
            .unwrap();
        confirm_exit(&exit, &recovery).unwrap();
        assert!(
            !exit.hold(&session, false),
            "the quit app_exit asks for goes through"
        );
        assert!(lock(&recovery).is_none());
        assert!(!root.path().join("session.lock").exists());
        assert!(!root.path().join("autosave.grooviq").exists());
        // The run loop then ends the session again: nothing changes.
        end_session(&exit, &session, &recovery).unwrap();
        assert_eq!(next_launch(root.path()), None);
    }

    #[test]
    fn a_forced_exit_with_unsaved_changes_offers_them_on_the_next_launch() {
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        let session = session(true);
        let recovery = recovery(root.path());
        end_session(&exit, &session, &recovery).unwrap();
        assert!(lock(&recovery).is_none());
        assert!(root.path().join("session.lock").exists(), "the lock stays");
        assert_eq!(next_launch(root.path()), Some(99.0));
    }

    #[test]
    fn a_forced_exit_after_an_autosave_offers_that_autosave() {
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        let session = session(true);
        let recovery = recovery(root.path());
        let (project, samples, _) = lock(&session).autosave_snapshot(Instant::now()).unwrap();
        lock(&recovery)
            .as_ref()
            .unwrap()
            .write_autosave(&project, &samples, None)
            .unwrap();
        end_session(&exit, &session, &recovery).unwrap();
        assert_eq!(next_launch(root.path()), Some(99.0));
    }

    #[test]
    fn the_menu_quit_is_held_until_the_person_chooses() {
        // Cmd+Q calls `AppHandle::exit`, whose `ExitRequested` the run loop holds with
        // `hold`: asked while dirty, let through when clean or once `app_exit` confirmed.
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        assert!(
            !exit.hold(&session(false), false),
            "nothing unsaved: Cmd+Q quits"
        );
        let dirty = session(true);
        assert!(exit.hold(&dirty, false), "unsaved: Cmd+Q asks first");
        confirm_exit(&exit, &recovery(root.path())).unwrap();
        assert!(
            !exit.hold(&dirty, false),
            "the app.exit(0) after app_exit goes through"
        );
    }

    #[test]
    fn ending_without_unsaved_changes_is_clean() {
        let root = tempfile::tempdir().unwrap();
        let exit = ExitState::default();
        let session = session(false);
        let recovery = recovery(root.path());
        end_session(&exit, &session, &recovery).unwrap();
        assert!(!root.path().join("session.lock").exists());
        assert_eq!(next_launch(root.path()), None);
    }
}
