use crate::{Audio, lock};
use grooviq_engine::Controller;
use grooviq_project::{mixer_delay::MixerDelay, session::Session};
use serde::Serialize;
use std::sync::Mutex;
use tauri::State;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MixerDelayReply {
    generation: u64,
    revision: u64,
    mix_revision: String,
    sample_rate: f32,
    #[serde(flatten)]
    delay: MixerDelay,
}

#[tauri::command]
pub(crate) async fn mixer_delay(
    audio: State<'_, Audio>,
    generation: u64,
    revision: u64,
) -> Result<Option<MixerDelayReply>, String> {
    read_delay(&audio.session, &audio.controller, generation, revision).map_err(str::to_owned)
}

fn read_delay(
    session: &Mutex<Session>,
    controller: &Mutex<Controller>,
    generation: u64,
    revision: u64,
) -> Result<Option<MixerDelayReply>, &'static str> {
    if generation > MAX_SAFE_INTEGER || revision > MAX_SAFE_INTEGER {
        return Err("Invalid mixer delay stamp");
    }
    let (mix_revision, sample_rate, snapshot) = {
        let session = lock(session);
        if session.mixer_stamp() != (generation, revision) {
            return Ok(None);
        }
        let controller = lock(controller);
        (
            controller.mix_revision(),
            controller.sample_rate(),
            controller.mixer_latency_snapshot(),
        )
    };
    // Planning can visit every edge. Hold neither application lock for this work.
    let delay = MixerDelay::read(snapshot.as_ref())?;
    // A rate change can replace the prepared graph without changing either revision.
    let session = lock(session);
    if session.mixer_stamp() != (generation, revision) {
        return Ok(None);
    }
    let controller = lock(controller);
    if controller.mix_revision() != mix_revision || controller.sample_rate() != sample_rate {
        return Ok(None);
    }
    Ok(Some(MixerDelayReply {
        generation,
        revision,
        mix_revision: mix_revision.to_string(),
        sample_rate,
        delay,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_engine::{EngineConfig, engine};
    use grooviq_project::mixer_delay::Input;
    use grooviq_project::{
        mixer::Tap,
        mixer_edit::{IdRef, MixerEdit},
    };
    use std::{sync::Arc, time::Instant};

    #[test]
    fn delay_read_is_stamped_and_keeps_parallel_and_detector_waits_separate() {
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let controller = Arc::new(Mutex::new(controller));
        let session = Mutex::new(Session::new(controller.clone()));
        let (g, r) = lock(&session).mixer_stamp();
        let dry = read_delay(&session, &controller, g, r).unwrap().unwrap();
        assert_eq!(dry.delay.master_frames, 0);
        assert_eq!(dry.delay.tracks.len(), 1);
        assert_eq!(dry.delay.tracks[0].track, 0);
        assert!(read_delay(&session, &controller, MAX_SAFE_INTEGER + 1, r).is_err());
        let create = |name: &str| MixerEdit::CreateTrack {
            name: name.into(),
            output: IdRef::Id(0),
        };
        let insert = |track, device: &str| MixerEdit::AddInsert {
            track: IdRef::Created(track),
            index: 0,
            device: device.into(),
            params: grooviq_dsp::param_spec(device)
                .unwrap()
                .iter()
                .map(|&(_, _, v)| v)
                .collect(),
            preset: None,
        };
        lock(&session)
            .edit_mixer(
                g,
                r,
                vec![
                    create("Key"),
                    create("Bass"),
                    create("Dry"),
                    insert(0, "limiter"),
                    insert(1, "comp"),
                    MixerEdit::SetSidechain {
                        previous: None,
                        from: IdRef::Created(0),
                        to: IdRef::Created(4),
                        tap: Tap::Pre,
                    },
                    MixerEdit::CreateSend {
                        from: IdRef::Created(2),
                        to: IdRef::Id(0),
                        tap: Tap::Post,
                        gain: 0.5,
                    },
                ],
                Instant::now(),
            )
            .unwrap();
        assert!(read_delay(&session, &controller, g, r).unwrap().is_none());
        let (g, r) = lock(&session).mixer_stamp();
        assert!(
            read_delay(&session, &controller, g + 1, r)
                .unwrap()
                .is_none()
        );
        let before = lock(&session).history_usage();
        let revision = lock(&controller).mix_revision();
        let reply = read_delay(&session, &controller, g, r).unwrap().unwrap();
        assert_eq!(reply.delay.master_frames, 71);
        assert_eq!(reply.sample_rate, 48_000.0);
        assert_eq!(reply.mix_revision, revision.to_string());
        let row = |id| reply.delay.tracks.iter().find(|t| t.track == id).unwrap();
        assert_eq!(row(1).stages[0].effect_frames, 71);
        assert_eq!(row(2).input_frames, 0);
        assert_eq!(row(2).output_frames, 71);
        let stage = &row(2).stages[0];
        assert_eq!((stage.effect_frames, stage.wait_frames), (0, 71));
        let key = &stage.detectors[0];
        assert_eq!((key.from, key.pre, key.wait_frames), (1, true, 0));
        let inputs = &row(0).inputs;
        assert_eq!(inputs.len(), 4);
        assert!(matches!(inputs[2].source, Input::Main(3)));
        assert!(matches!(inputs[3].source, Input::Send { id: 1, from: 3 }));
        assert_eq!((inputs[2].wait_frames, inputs[3].wait_frames), (71, 71));
        assert_eq!(lock(&session).history_usage(), before);
        assert_eq!(lock(&session).mixer_stamp(), (g, r));
        assert_eq!(lock(&controller).mix_revision(), revision);
    }
}
