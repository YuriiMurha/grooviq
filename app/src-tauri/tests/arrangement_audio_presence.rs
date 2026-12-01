//! Verifies the JSON reply independently of the replay process's media request IDs.
use grooviq_app::arrangement_core::arrangement_view;
use grooviq_engine::{EngineConfig, engine};
use grooviq_project::{
    AudioAsset, Loaded, Project, ProjectKey, SampleFile, SampleRef,
    session::{MediaTarget, Session, decode_samples},
};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

const MEDIA_FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../tests/fixtures/arrangement-media-replay.json"
);

#[test]
fn arrangement_audio_asset_reports_decoded_presence_without_changing_saved_metadata() {
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(MEDIA_FIXTURE).unwrap()).unwrap();
    let (controller, _processor) = engine(EngineConfig {
        sample_rate: 48_000.0,
    });
    let session = Mutex::new(Session::new(Arc::new(Mutex::new(controller))));
    let mut project = Project::new();
    let asset = AudioAsset {
        id: project.next_id,
        sample: SampleRef {
            path: "original.wav".into(),
            file: Some("samples/1-original.wav".into()),
        },
        source_rate: 32_000,
        source_frames: 8,
        original_tempo: Some(123.4),
        original_key: Some(ProjectKey {
            root: 1,
            scale: "minor".into(),
        }),
    };
    project.next_id += 1;
    project.arrangement.audio_assets.push(asset.clone());

    for (source, missing, mismatch) in [
        (None, true, false),
        (Some("/qa/generated.wav"), false, false),
        (Some("/qa/relinked.wav"), false, true),
        (None, true, false),
    ] {
        let loaded = Loaded {
            project: project.clone(),
            samples: source
                .into_iter()
                .map(|path| {
                    (
                        asset.id,
                        SampleFile {
                            name: "original.wav".into(),
                            bytes: Arc::new(
                                serde_json::from_value(fixture["files"][path].clone()).unwrap(),
                            ),
                        },
                    )
                })
                .collect(),
            warnings: vec![],
        };
        let decoded = decode_samples(&loaded);
        let saved_bytes = {
            let mut s = session.lock().unwrap();
            s.open(Path::new("presence.grooviq"), loaded, decoded)
                .unwrap();
            serde_json::to_vec(s.project()).unwrap()
        };
        let assert_asset = |page: &Value| {
            let mut row = page["audioAssets"][0].as_object().unwrap().clone();
            assert_eq!(
                row.remove("missing"),
                Some(json!(missing)),
                "source: {source:?}"
            );
            assert_eq!(Value::Object(row), json!(asset));
            assert_eq!(
                page["warnings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|warning| warning
                        .as_str()
                        .unwrap()
                        .contains("decoded geometry differs")),
                mismatch
            );
        };
        let read_page = || {
            let page = arrangement_view(&session, 0, 1).unwrap();
            serde_json::from_str::<Value>(&serde_json::to_string(&page).unwrap()).unwrap()
        };
        assert_asset(&read_page());
        let request = {
            let mut s = session.lock().unwrap();
            let stamp = s.arrangement_view();
            let intent = s
                .media_intent(
                    stamp.generation,
                    stamp.revision,
                    MediaTarget::Relink { asset: asset.id },
                )
                .unwrap();
            s.accept_media_request(&intent).unwrap();
            intent.request()
        };
        let pending = read_page();
        assert_eq!(pending["pendingRequests"], json!([request]));
        assert_asset(&pending);
        assert_eq!(
            serde_json::to_vec(session.lock().unwrap().project()).unwrap(),
            saved_bytes
        );
        assert!(
            !serde_json::from_slice::<Value>(&saved_bytes).unwrap()["arrangement"]["audioAssets"]
                [0]
            .as_object()
            .unwrap()
            .contains_key("missing")
        );
    }
}
