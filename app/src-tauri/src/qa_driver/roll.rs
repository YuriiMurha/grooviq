//! Native readback and bounded controls for the private QA Roll bundle.
use std::{
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use objc2::runtime::NSObjectProtocol;
use objc2_app_kit::NSWindow;
use objc2_foundation::{NSNumber, NSPoint, ns_string};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewWindow, WindowEvent};

use crate::display::ApplySource;

pub(super) const ROLL_BUNDLE_ID: &str = "io.github.yuriimurha.grooviq.qa-roll";
const PLACEMENT_VAR: &str = "GROOVIQ_QA_ROLL_PLACEMENT";

pub(crate) fn monotonic_ns() -> Option<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the local timespec is writable. The runner reads the same monotonic clock.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut time) } != 0 {
        return None;
    }
    let seconds = u64::try_from(time.tv_sec).ok()?;
    let nanos = u64::try_from(time.tv_nsec).ok()?;
    seconds.checked_mul(1_000_000_000)?.checked_add(nanos)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Placement {
    display_id: u32,
    x: f64,
    y: f64,
}

fn parse_placement(value: &str) -> Result<Placement, String> {
    if value.len() > 256 {
        return Err("window placement exceeds its size limit".into());
    }
    let point: Placement = serde_json::from_str(value).map_err(|error| error.to_string())?;
    if point.display_id == 0 || ![point.x, point.y].iter().all(|n| n.abs() <= 100_000.0) {
        return Err("invalid display or window position".into());
    }
    Ok(point)
}

pub(crate) fn relaunch_placement(present: bool) -> Result<Option<Placement>, String> {
    match std::env::var(PLACEMENT_VAR) {
        Err(std::env::VarError::NotPresent) => Ok(None),
        Ok(value) if present => parse_placement(&value).map(Some),
        _ => Err("window placement requires the authorized visible QA Roll launch".into()),
    }
}

fn display_info(window: &NSWindow) -> Option<(u32, Option<isize>)> {
    let screen = window.screen()?;
    // This is the CGDirectDisplayID used by Tao's macOS current_monitor().
    let id = screen
        .deviceDescription()
        .objectForKey(ns_string!("NSScreenNumber"))?
        .downcast::<NSNumber>()
        .ok()?
        .unsignedIntValue();
    let max_hz = screen
        .respondsToSelector(objc2::sel!(maximumFramesPerSecond))
        .then(|| screen.maximumFramesPerSecond());
    (id != 0).then_some((id, max_hz))
}

fn with_native<T>(window: &WebviewWindow, read: impl FnOnce(&NSWindow) -> T) -> Result<T, String> {
    let _main = objc2::MainThreadMarker::new().ok_or("QA Roll requires the main thread")?;
    let ptr = window
        .ns_window()
        .map_err(|error| error.to_string())?
        .cast::<NSWindow>();
    // SAFETY: this live Tauri window owns its NSWindow. The borrow stays on the main thread
    // and ends before the Tauri window handle can be dropped.
    let native = unsafe { ptr.as_ref() }.ok_or("missing native QA Roll window")?;
    Ok(read(native))
}

fn restore(window: &WebviewWindow, point: Placement) -> Result<(), String> {
    let same_display = with_native(window, |native| {
        // AppKit frame points retain their meaning across screens with different backing scales.
        native.setFrameTopLeftPoint(NSPoint::new(point.x, point.y));
        display_info(native).is_some_and(|(id, _)| id == point.display_id)
    })?;
    if !same_display {
        return Err(format!(
            "Could not restore the QA Roll window to display {}",
            point.display_id
        ));
    }
    // Wry's unfocused build does not make the WKWebView the first responder.
    window
        .as_ref()
        .set_focus()
        .map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Apply {
    id: u64,
    ordinal: u64,
    source: &'static str,
    requested_at_ns: Option<u64>,
    outcome: &'static str,
    message: String,
}

pub(crate) struct RollWatch {
    present: bool,
    window_epoch: AtomicU64,
    apply: Mutex<Option<Apply>>,
    placement_error: Option<String>,
}

impl RollWatch {
    pub(crate) fn applied(
        &self,
        id: u64,
        source: ApplySource,
        on: bool,
        success: bool,
        message: String,
    ) {
        let (source, requested_at_ns) = match source {
            ApplySource::Startup => ("startup", None),
            ApplySource::Menu { requested_at_ns } => ("menu", requested_at_ns),
        };
        let outcome = match (success, on) {
            (false, _) => "unavailable",
            (true, true) => "on",
            (true, false) => "off",
        };
        let mut latest = crate::lock(&self.apply);
        let ordinal = latest.as_ref().map_or(1, |last| last.ordinal + 1);
        *latest = Some(Apply {
            id,
            ordinal,
            source,
            requested_at_ns,
            outcome,
            message,
        });
    }
}

pub(crate) fn watch_roll(
    app: &AppHandle,
    present: bool,
    placement: Option<Placement>,
    saved_on: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("missing QA Roll window")?;
    let placement_error = placement.and_then(|point| {
        if saved_on {
            restore(&window, point).err()
        } else {
            Some("QA Roll relaunch placement requires High Refresh Rate saved on".into())
        }
    });
    app.manage(RollWatch {
        present,
        placement_error,
        window_epoch: AtomicU64::new(0),
        apply: Mutex::new(None),
    });
    let app = app.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Moved(_)
                | WindowEvent::Focused(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. }
        ) {
            app.state::<RollWatch>()
                .window_epoch
                .fetch_add(1, Ordering::Relaxed);
        }
    });
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Readback {
    pid: u32,
    checked: bool,
    configured_on: bool,
    visible: bool,
    focused: bool,
    silent: bool,
    window_epoch: u64,
    placement: Option<Placement>,
    display_max_hz: Option<isize>,
    placement_error: Option<String>,
    apply: Option<Apply>,
}

fn readback(app: &AppHandle, watch: &RollWatch) -> Result<Readback, String> {
    let window = app
        .get_webview_window("main")
        .ok_or("missing QA Roll window")?;
    let audio = app
        .try_state::<crate::Audio>()
        .ok_or("QA audio is not initialized")?;
    let (visible, focused, display) = with_native(&window, |native| {
        let display = display_info(native).map(|(display_id, max_hz)| {
            let frame = native.frame();
            (
                Placement {
                    display_id,
                    x: frame.origin.x,
                    y: frame.origin.y + frame.size.height,
                },
                max_hz,
            )
        });
        (
            native.isVisible() && native.isOnActiveSpace() && !native.isMiniaturized(),
            native.isKeyWindow(),
            display,
        )
    })?;
    Ok(Readback {
        pid: std::process::id(),
        checked: crate::menu::high_refresh_checked(app)?,
        configured_on: crate::lock(&audio.settings).high_refresh,
        visible,
        focused,
        silent: crate::lock(&audio.log).entries().iter().any(|entry| {
            entry
                .message
                .starts_with("Silent QA mode (GROOVIQ_AUDIO=null)")
        }),
        window_epoch: watch.window_epoch.load(Ordering::Relaxed),
        placement: display.map(|(point, _)| point),
        display_max_hz: display.and_then(|(_, hz)| hz),
        placement_error: watch.placement_error.clone(),
        apply: crate::lock(&watch.apply).clone(),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RollRequest {
    roll: RollAction,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RollAction {
    State {},
    Toggle {
        on: bool,
        display_id: u32,
        after_apply_id: u64,
    },
}

impl RollRequest {
    pub(super) fn dispatch(self, app: &AppHandle) -> Result<serde_json::Value, String> {
        let deadline = Instant::now() + Duration::from_secs(3);
        let (tx, rx) = mpsc::sync_channel(1);
        let handle = app.clone();
        app.run_on_main_thread(move || {
            // Do not execute a queued mutation after its server-side deadline.
            if Instant::now() < deadline {
                let _ = tx.try_send(self.execute(&handle));
            }
        })
        .map_err(|error| error.to_string())?;
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| error.to_string())?
    }

    fn execute(self, app: &AppHandle) -> Result<serde_json::Value, String> {
        let watch = app
            .try_state::<RollWatch>()
            .ok_or("control requires the private QA Roll bundle")?;
        let state = readback(app, &watch)?;
        match self.roll {
            RollAction::State {} => serde_json::to_value(state).map_err(|error| error.to_string()),
            RollAction::Toggle {
                on,
                display_id,
                after_apply_id,
            } => {
                if !watch.present
                    || !state.visible
                    || !state.focused
                    || !state.silent
                    || !state
                        .placement
                        .is_some_and(|point| point.display_id == display_id)
                    || state.checked != state.configured_on
                    || state.configured_on == on
                    || !state.apply.is_some_and(|apply| {
                        apply.id == after_apply_id && apply.outcome == if on { "off" } else { "on" }
                    })
                {
                    return Err("refresh toggle requires the focused QA Roll window and verified prior state".into());
                }
                crate::toggle_high_refresh(app);
                Ok(serde_json::Value::Null)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roll_control_has_one_typed_action_and_rejects_mixed_requests() {
        assert!(serde_json::from_str::<RollRequest>(r#"{"roll":{"action":"state"}}"#).is_ok());
        assert!(
            serde_json::from_str::<RollRequest>(
                r#"{"roll":{"action":"toggle","on":false,"displayId":123,"afterApplyId":5}}"#
            )
            .is_ok()
        );
        for request in [
            r#"{"roll":{"action":"state","on":true}}"#,
            r#"{"roll":{"action":"toggle","on":false}}"#,
            r#"{"roll":{"action":"toggle","on":"false","displayId":123,"afterApplyId":5}}"#,
            r#"{"roll":{"action":"toggle","on":false,"displayId":-1,"afterApplyId":5}}"#,
            r#"{"roll":{"action":"focus"}}"#,
            r#"{"roll":{"action":"state"},"script":"return 1"}"#,
            r#"{"roll":{"action":"state"},"shutdown":true}"#,
        ] {
            assert!(
                serde_json::from_str::<RollRequest>(request).is_err(),
                "{request}"
            );
        }
    }

    #[test]
    fn relaunch_placement_is_bounded() {
        assert!(parse_placement(r#"{"displayId":9,"x":-1366,"y":767.5}"#).is_ok());
        for request in [
            r#"{"displayId":0,"x":0,"y":0}"#,
            r#"{"displayId":9,"x":1e300,"y":0}"#,
            r#"{"displayId":9,"x":0,"y":0,"focus":true}"#,
        ] {
            assert!(parse_placement(request).is_err(), "{request}");
        }
    }
}
