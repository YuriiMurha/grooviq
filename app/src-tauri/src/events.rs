//! What the UI hears about the output and the engine: [`OutputEvent`] and [`HealthEvent`]
//! turned into `audio-event` payloads and audio-log lines.

use crate::audio_log::Level;
use grooviq_engine::{HealthEvent, OutputEvent, OutputInfo, OutputKind};
use grooviq_project::session::RecordingStopped;
use serde::Serialize;
use std::marker::PhantomData;
use tauri::AppHandle;

pub(crate) struct Event<P> {
    name: &'static str,
    payload: PhantomData<fn(P)>,
}

impl<P: Serialize + Clone> Event<P> {
    pub(crate) fn emit(&self, app: &AppHandle, payload: P) -> tauri::Result<()> {
        use tauri::Emitter;

        app.emit(self.name, payload)
    }
}

macro_rules! events {
    ($($(#[$attr:meta])* $constant:ident: $payload:ty = $name:literal;)+) => {
        $($(#[$attr])*
        pub(crate) const $constant: Event<$payload> = Event {
            name: $name,
            payload: PhantomData,
        };)+

        #[cfg(feature = "ipc-contract")]
        pub(crate) fn contract(
            declarations: &mut crate::ipc_contract::Declarations,
        ) -> Vec<(&'static str, String)> {
            fn entry<P: ts_rs::TS + 'static>(
                event: Event<P>,
                declarations: &mut crate::ipc_contract::Declarations,
            ) -> (&'static str, String) {
                (event.name, declarations.reference::<P>())
            }
            vec![$(entry($constant, declarations)),+]
        }
    };
}

events! {
    AUDIO_EVENT: AudioEvent = "audio-event";
    AUTOSAVED: AutosaveTime = "project-autosaved";
    AUTOSAVE_FAILED: String = "autosave-failed";
    CLOSE_REQUESTED: () = "close-requested";
    #[cfg(any(feature = "ipc-contract", target_os = "macos"))]
    EDIT_HISTORY: bool = "edit-history";
    NOTES_CHANGED: u32 = "notes-changed";
    RECORDING_STOPPED: RecordingStopped = "recording-stopped";
    MIDI_INPUTS_CHANGED: () = "midi-inputs-changed";
    EXPORT_PROGRESS: f32 = "export-progress";
}

#[derive(Clone, Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct AutosaveTime(
    /// JSON range: 0 through 2^53 - 1 Unix seconds; current system clocks fit.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    pub(crate) u64,
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum OutputKindDto {
    Headphones,
    Speakers,
    Unknown,
}

/// One output, as the `audio_outputs` command and `audio-event` describe it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct OutputDto {
    pub id: String,
    pub name: String,
    pub kind: OutputKindDto,
    pub is_default: bool,
    /// The output plays now.
    pub current: bool,
    /// The rate it runs at (for the output that plays) or will be asked for, in Hz: the UI
    /// turns the live latency in frames into milliseconds with it.
    pub sample_rate: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum AudioEventKind {
    Opened,
    Switched,
    GuardStopped,
    Lost,
    NoDevice,
    OpenFailed,
    Restarted,
    RecoveryStopped,
    RecoveryFailed,
    RecoveryReset,
    Silenced,
}

/// An output or health notice before the log assigns the event's identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AudioNotice {
    pub kind: AudioEventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<OutputDto>,
    pub message: String,
}

/// The emitted payload always has the identity of its audio-log line.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct AudioEvent {
    /// JSON range: 1 through 2^53 - 1 log entries in a single launch.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    pub(crate) id: u64,
    pub(crate) kind: AudioEventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub(crate) output: Option<OutputDto>,
    pub(crate) message: String,
}

/// `info` for the UI; `current` is the output that plays now ([`AudioOutput::current`]).
///
/// [`AudioOutput::current`]: grooviq_engine::AudioOutput::current
pub fn output_dto(info: &OutputInfo, current: Option<&OutputInfo>) -> OutputDto {
    let playing = current.filter(|c| c.id == info.id);
    OutputDto {
        id: info.id.clone(),
        name: info.name.clone(),
        kind: match info.kind {
            OutputKind::Headphones => OutputKindDto::Headphones,
            OutputKind::Speakers => OutputKindDto::Speakers,
            OutputKind::Unknown => OutputKindDto::Unknown,
        },
        is_default: info.is_default,
        current: playing.is_some(),
        // The open stream's rate is the true one.
        sample_rate: playing.map_or(info.sample_rate, |c| c.sample_rate),
    }
}

/// The payload and log level for an output event. `current` is read after the event, as the
/// truth about what plays (a `Switched` can be followed by a failed open).
pub fn from_output(event: &OutputEvent, current: Option<&OutputInfo>) -> (Level, AudioNotice) {
    let (level, kind, output, message) = match event {
        OutputEvent::Opened(o) => (
            Level::Info,
            AudioEventKind::Opened,
            Some(o),
            format!("Playing on {}", o.name),
        ),
        OutputEvent::Switched { from, to } => (
            Level::Info,
            AudioEventKind::Switched,
            Some(to),
            format!("Output moved from {} to {}", from.name, to.name),
        ),
        OutputEvent::GuardStopped { to } => (
            Level::Warn,
            AudioEventKind::GuardStopped,
            Some(to),
            format!(
                "Playback stopped: sound would have moved to {}, which may be heard in the room",
                to.name
            ),
        ),
        OutputEvent::Lost {
            fallback: Some(fallback),
        } => (
            Level::Warn,
            AudioEventKind::Lost,
            Some(fallback),
            format!(
                "The chosen output is gone; using {} until it is back",
                fallback.name
            ),
        ),
        OutputEvent::Lost { fallback: None } => (
            Level::Warn,
            AudioEventKind::Lost,
            None,
            "The chosen output is gone, and there is no other".to_owned(),
        ),
        OutputEvent::NoDevice => (
            Level::Warn,
            AudioEventKind::NoDevice,
            None,
            "No output device: nothing can play".to_owned(),
        ),
        OutputEvent::OpenFailed { output, error } => (
            Level::Warn,
            AudioEventKind::OpenFailed,
            Some(output),
            format!("Could not open {} ({error}); trying again", output.name),
        ),
    };
    let event = AudioNotice {
        kind,
        output: output.map(|o| output_dto(o, current)),
        message,
    };
    (level, event)
}

/// The payload and log level for a health event.
pub fn from_health(event: HealthEvent) -> (Level, AudioNotice) {
    let (kind, message) = match event {
        HealthEvent::Restarted { faults } => (
            AudioEventKind::Restarted,
            format!("The sound engine hit an error and restarted ({faults} so far)"),
        ),
        HealthEvent::Stopped { faults } => (
            AudioEventKind::RecoveryStopped,
            format!(
                "Sound engine stopped after repeated errors ({faults}). Reopen the project or restart the app to retry."
            ),
        ),
        HealthEvent::RecoveryFailed { faults } => (
            AudioEventKind::RecoveryFailed,
            format!("Sound engine rebuild failed ({faults}); project settings were preserved."),
        ),
        HealthEvent::RecoveryReset => (
            AudioEventKind::RecoveryReset,
            "Sound engine recovery budget reset.".into(),
        ),
        HealthEvent::DeviceSilenced { total } => (
            AudioEventKind::Silenced,
            format!("A device produced invalid audio and was muted for a moment ({total} so far)"),
        ),
    };
    let event = AudioNotice {
        kind,
        output: None,
        message,
    };
    (Level::Warn, event)
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_project::session::RecordingStopReason;
    use serde_json::json;

    #[test]
    fn wire_events_keep_unit_null_and_omit_a_missing_output() {
        fn serialized<P: Serialize>(_: Event<P>, payload: P) -> serde_json::Value {
            serde_json::to_value(payload).unwrap()
        }
        assert_eq!(serialized(CLOSE_REQUESTED, ()), json!(null));
        assert_eq!(serialized(MIDI_INPUTS_CHANGED, ()), json!(null));
        assert_eq!(
            serialized(AUTOSAVED, AutosaveTime(1_800_000_000)),
            json!(1_800_000_000)
        );
        assert_eq!(serialized(EXPORT_PROGRESS, 0.25), json!(0.25));
        assert_eq!(serialized(NOTES_CHANGED, u32::MAX), json!(u32::MAX));
        assert_eq!(
            serialized(
                RECORDING_STOPPED,
                RecordingStopped {
                    reason: RecordingStopReason::EngineRecovery,
                    dropped: 2,
                    message: "Recording stopped".into(),
                },
            ),
            json!({ "reason": "engineRecovery", "dropped": 2, "message": "Recording stopped" })
        );
        let notice = AudioEvent {
            id: 8,
            kind: AudioEventKind::NoDevice,
            output: None,
            message: "No output device".into(),
        };
        assert_eq!(
            serialized(AUDIO_EVENT, notice),
            json!({ "id": 8, "kind": "no-device", "message": "No output device" })
        );
    }

    fn info(id: &str, name: &str, kind: OutputKind) -> OutputInfo {
        OutputInfo {
            id: id.into(),
            name: name.into(),
            kind,
            is_default: false,
            sample_rate: 48_000,
        }
    }

    fn airpods() -> OutputInfo {
        OutputInfo {
            is_default: true,
            ..info("ap", "AirPods Pro", OutputKind::Headphones)
        }
    }

    fn speakers() -> OutputInfo {
        info("spk", "MacBook Pro Speakers", OutputKind::Speakers)
    }

    #[test]
    fn an_output_serialises_in_camel_case_with_its_kind_and_current_flag() {
        let ap = airpods();
        let dto = output_dto(&ap, Some(&ap));
        assert_eq!(
            serde_json::to_value(&dto).unwrap(),
            json!({ "id": "ap", "name": "AirPods Pro", "kind": "headphones", "isDefault": true, "current": true, "sampleRate": 48000 })
        );
        assert!(!output_dto(&ap, None).current);
        assert!(!output_dto(&ap, Some(&speakers())).current);
        assert_eq!(output_dto(&speakers(), None).kind, OutputKindDto::Speakers);
        let usb = info("usb", "DAC", OutputKind::Unknown);
        assert_eq!(output_dto(&usb, None).kind, OutputKindDto::Unknown);
    }

    #[test]
    fn every_output_event_has_its_kind_level_and_output() {
        let (ap, spk) = (airpods(), speakers());
        let cases = [
            (
                OutputEvent::Opened(ap.clone()),
                AudioEventKind::Opened,
                Level::Info,
                Some("ap"),
            ),
            (
                OutputEvent::Switched {
                    from: ap.clone(),
                    to: spk.clone(),
                },
                AudioEventKind::Switched,
                Level::Info,
                Some("spk"),
            ),
            (
                OutputEvent::GuardStopped { to: spk.clone() },
                AudioEventKind::GuardStopped,
                Level::Warn,
                Some("spk"),
            ),
            (
                OutputEvent::Lost {
                    fallback: Some(spk.clone()),
                },
                AudioEventKind::Lost,
                Level::Warn,
                Some("spk"),
            ),
            (
                OutputEvent::Lost { fallback: None },
                AudioEventKind::Lost,
                Level::Warn,
                None,
            ),
            (
                OutputEvent::NoDevice,
                AudioEventKind::NoDevice,
                Level::Warn,
                None,
            ),
            (
                OutputEvent::OpenFailed {
                    output: spk.clone(),
                    error: "busy".into(),
                },
                AudioEventKind::OpenFailed,
                Level::Warn,
                Some("spk"),
            ),
        ];
        for (event, kind, level, output) in cases {
            let (got_level, payload) = from_output(&event, Some(&ap));
            assert_eq!(payload.kind, kind, "{event:?}");
            assert_eq!(got_level, level, "{event:?}");
            assert_eq!(
                payload.output.as_ref().map(|o| o.id.as_str()),
                output,
                "{event:?}"
            );
            assert!(!payload.message.is_empty());
        }
    }

    #[test]
    fn messages_name_the_devices_and_the_error() {
        let (ap, spk) = (airpods(), speakers());
        let (_, opened) = from_output(&OutputEvent::Opened(ap.clone()), Some(&ap));
        assert!(opened.message.contains("AirPods Pro"));
        let (_, guard) = from_output(&OutputEvent::GuardStopped { to: spk.clone() }, Some(&ap));
        assert!(guard.message.contains("MacBook Pro Speakers"));
        let failed = OutputEvent::OpenFailed {
            output: spk,
            error: "device busy".into(),
        };
        let (_, failed) = from_output(&failed, None);
        assert!(
            failed.message.contains("MacBook Pro Speakers")
                && failed.message.contains("device busy")
        );
    }

    #[test]
    fn the_current_flag_comes_from_what_plays_not_from_the_event() {
        // The switch to the speakers was announced, but their stream failed to open: the
        // AirPods still play.
        let (ap, spk) = (airpods(), speakers());
        let switched = OutputEvent::Switched {
            from: ap.clone(),
            to: spk,
        };
        let (_, payload) = from_output(&switched, Some(&ap));
        assert!(!payload.output.unwrap().current);
    }

    #[test]
    fn health_events_warn_and_serialise_without_an_output() {
        let (level, restarted) = from_health(HealthEvent::Restarted { faults: 2 });
        assert_eq!(
            (level, restarted.kind),
            (Level::Warn, AudioEventKind::Restarted)
        );
        assert!(restarted.message.contains('2'));
        assert_eq!(
            serde_json::to_value(&restarted).unwrap(),
            json!({ "kind": "restarted", "message": restarted.message })
        );
        let (level, silenced) = from_health(HealthEvent::DeviceSilenced { total: 5 });
        assert_eq!(
            (level, silenced.kind),
            (Level::Warn, AudioEventKind::Silenced)
        );
    }
}
