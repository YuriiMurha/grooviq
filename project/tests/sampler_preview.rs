//! Compare the actual control-side preview gates with the notes in a planned write.
use grooviq_engine::{ChannelId, SampleBuf, SamplerPreview, ticks_to_frames};
use grooviq_project::{
    Project, SampleFile, TimeSignature, engine_state,
    notes::sampler_write::{WriteMode, plan},
    sampler_edit::{Accepted, Playback, Provenance, SamplerEdit, SliceSettings},
};
use std::sync::Arc;

#[test]
fn preview_gates_follow_written_notes_in_project_time() {
    let file = SampleFile {
        name: "blip.flac".into(),
        bytes: Arc::new(include_bytes!("../../engine/tests/data/blip.flac").to_vec()),
    };
    for (sample_bpm, beats, trim, tail, spare) in [
        (None, 4, 0, false, false),
        (None, 4, 0, false, true),
        (Some(120.), 4, 127, true, false),
        (Some(90.), 3, 280, false, false),
        (Some(160.), 4, 121, true, false),
        (Some(97.25), 3, 145, true, false),
        (Some(90.), 3, 77, true, true),
    ] {
        let bpm = sample_bpm.unwrap_or(120.);
        let bar = beats as u32 * 960;
        let frame = |tick: u32| trim + ticks_to_frames(tick as f64, bpm, 48000.);
        let end = frame(bar + 3);
        let frames = if tail { frame(bar + 260) } else { end };
        let audio = Arc::new(
            SampleBuf::try_new(
                48000.,
                vec![0.25; frames as usize],
                vec![-0.25; frames as usize],
            )
            .unwrap(),
        );
        let mut edit = SamplerEdit::new(&file, 48000, frames).unwrap();
        edit.mode = Playback::Slices;
        edit.tempo = sample_bpm.map(|value| Accepted {
            value,
            provenance: Provenance::Manual,
        });
        let mut starts = vec![0, frame(477), frame(900), frame(1535)];
        if tail {
            starts.push(end);
        }
        edit.map = edit
            .map
            .recut(&starts, 0)
            .unwrap()
            .trim(trim..frames)
            .unwrap();
        starts[2] += 137;
        edit.map = edit.map.with_triggers(&starts).unwrap();
        for id in [1, 4] {
            if id == 1 || tail {
                edit.map = edit
                    .map
                    .with_settings(
                        id,
                        SliceSettings {
                            muted: true,
                            ..Default::default()
                        },
                    )
                    .unwrap();
            }
        }
        let mut project = Project::new();
        project.bpm = 120.;
        project.patterns[0].steps = if spare { 32 } else { bar / 240 };
        project.time_signature = TimeSignature { beats, unit: 4 };
        let mut source: grooviq_project::Channel =
            serde_json::from_str(r#"{"id":1,"name":"Loop","sample":{"path":"blip.flac"}}"#)
                .unwrap();
        source.sampler_edit = Some(Box::new(edit.into()));
        project.channels.push(source);
        project.next_id = 2;
        let written = plan(&project, 1, WriteMode::Notes).unwrap();
        let notes = &written.project.patterns[0].notes;
        assert_eq!(notes.len(), 3);
        let last = notes.last().unwrap();
        assert_eq!(last.tick + last.length, if spare { bar + 3 } else { bar });
        let state = engine_state(&project, &[(1, audio)].into()).unwrap();
        for rate in [44100., 48000.] {
            let hits = SamplerPreview::slice_hits_for_test(&state, ChannelId(1), rate);
            assert_eq!(hits.len(), notes.len());
            for ((key, start, end), note) in hits.into_iter().zip(notes) {
                let frame = |tick| ticks_to_frames(f64::from(tick), project.bpm, rate);
                assert_eq!(key, note.key);
                assert!(
                    start.abs_diff(frame(note.tick)) <= 1,
                    "{bpm} BPM at {rate} Hz, key {key}, start {start}"
                );
                assert!(
                    end.abs_diff(frame(note.tick + note.length)) <= 1,
                    "{bpm} BPM at {rate} Hz, key {key}, end {end}"
                );
            }
        }
    }
}
