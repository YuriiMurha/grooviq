//! Small canonical sampler repair replies; model publication stays inside Session admission.
use crate::{Audio, lock};
use grooviq_project::session::sampler_trim::{TrimAck, TrimView};
use serde::Serialize;
use std::time::Instant;
use tauri::State;
#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS), ts(rename = "TrimReply"))]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Reply {
    Applied {
        state: TrimView,
        changed: bool,
    },
    Refused {
        state: Option<TrimView>,
        message: String,
    },
}
#[tauri::command]
pub fn sampler_trim_view(audio: State<'_, Audio>, channel: u32) -> Result<TrimView, String> {
    lock(&audio.session)
        .sampler_trim_view(channel)
        .map_err(|e| e.to_string())
}
fn reply(
    s: &grooviq_project::session::Session,
    channel: u32,
    result: Result<TrimAck, grooviq_project::session::SessionError>,
) -> Reply {
    match result {
        Ok(ack) => Reply::Applied {
            state: ack.state,
            changed: ack.changed,
        },
        Err(e) => Reply::Refused {
            state: s.sampler_trim_view(channel).ok(),
            message: e.to_string(),
        },
    }
}
#[tauri::command]
pub fn sampler_trim_reset(audio: State<'_, Audio>, channel: u32, stamp: String) -> Reply {
    let mut s = lock(&audio.session);
    let result = s.sampler_trim_reset(channel, &stamp, Instant::now());
    reply(&s, channel, result)
}
#[tauri::command]
pub async fn sampler_trim_undo(
    audio: State<'_, Audio>,
    channel: u32,
    stamp: String,
    token: String,
) -> Result<Reply, String> {
    let ack = {
        let mut s = lock(&audio.session);
        let result = s.sampler_trim_undo(channel, &stamp, &token, Instant::now());
        reply(&s, channel, result)
    };
    audio.clear_retired_autosaves().await;
    Ok(ack)
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_engine::{EngineConfig, SampleBuf, engine};
    use grooviq_project::{
        SampleFile,
        session::{Edit, Session},
    };
    use serde_json::{json, to_value};
    use std::{
        path::Path,
        sync::{Arc, Mutex},
    };

    #[test]
    fn trim_replies_keep_canonical_state_and_use_null_for_a_missing_channel() {
        let now = Instant::now();
        let (controller, _processor) = engine(EngineConfig {
            sample_rate: 48_000.0,
        });
        let mut session = Session::new(Arc::new(Mutex::new(controller)));
        let channel = session
            .add_channel(
                Path::new("one.wav"),
                SampleFile {
                    name: "one.wav".into(),
                    bytes: Arc::new(vec![]),
                },
                Arc::new(SampleBuf {
                    rate: 48_000.0,
                    l: vec![0.5],
                    r: vec![0.5],
                }),
                now,
            )
            .unwrap()
            .channels[0]
            .id;
        session
            .apply(
                Edit::SetSamplerParam {
                    channel,
                    param: "end".into(),
                    value: 0.75,
                },
                now,
            )
            .unwrap();
        let before = session.sampler_trim_view(channel).unwrap();
        let reset = session.sampler_trim_reset(channel, &before.stamp, now);
        let reset_state = session.sampler_trim_view(channel).unwrap();
        let reset_json = to_value(reply(&session, channel, reset)).unwrap();
        assert_eq!(
            reset_json,
            json!({"status": "applied", "state": reset_state, "changed": true})
        );
        assert_eq!(reset_json["state"]["frames"], 1);
        assert_eq!(reset_json["state"]["end"], 1.0);

        let stale = session.sampler_trim_reset(channel, &before.stamp, now);
        assert_eq!(
            to_value(reply(&session, channel, stale)).unwrap(),
            json!({"status": "refused", "state": reset_state, "message": "Sample or trim changed; reload trim"})
        );

        let token = reset_state.undo.as_deref().unwrap();
        let undo = session.sampler_trim_undo(channel, &reset_state.stamp, token, now);
        let undo_json = to_value(reply(&session, channel, undo)).unwrap();
        assert_eq!(undo_json["status"], "applied");
        assert_eq!(undo_json["changed"], true);
        assert_eq!(undo_json["state"]["end"], 0.75);
        assert_eq!(undo_json["state"]["undo"], serde_json::Value::Null);

        let missing = session.sampler_trim_reset(u32::MAX, &before.stamp, now);
        assert_eq!(
            to_value(reply(&session, u32::MAX, missing)).unwrap(),
            json!({
                "status": "refused", "state": null,
                "message": format!("There is no channel {} in this project.", u32::MAX)
            })
        );
    }
}
