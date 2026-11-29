//! A two-route Song render with an exact stereo PCM oracle.

use std::sync::Arc;

use grooviq_engine::mixer::{
    InsertDevice, InsertId, MASTER, MixSetup, Mixer, MixerTrackId, RoutedMix, Source, SourceId,
    Track, describe_builtin_insert,
};
use grooviq_engine::{
    AudioAsset, AudioClip, AudioSchedule, Command, EngineState, PlaybackMode, SampleBuf, SongData,
};

use super::PerfScene;
use crate::SAMPLE_RATE;

pub const NAME: &str = "compensated_routed";
pub const FRAMES: usize = 512;
const CLIP_FRAMES: usize = 384;
const LATENCY: usize = 71;
const LIMITER: &str = "limiter";

pub fn scene() -> (PerfScene, Vec<f32>) {
    let rate = SAMPLE_RATE as f32;
    let limiter = grooviq_dsp::create(LIMITER, rate).unwrap();
    assert_eq!(limiter.latency_frames() as usize, LATENCY);

    // Different signed, exactly representable patterns in each channel and route.
    // Every input stays below the Limiter's default ceiling at its default unity gain.
    let signal = |span: usize, step: usize, offset: usize| {
        (0..CLIP_FRAMES)
            .map(|i| (((i * step + offset) % span) as f32 - (span / 2) as f32) / 64.0)
            .collect()
    };
    let inputs = [
        SampleBuf {
            rate,
            l: signal(17, 3, 0),
            r: signal(13, 5, 12),
        },
        SampleBuf {
            rate,
            l: signal(11, 7, 9),
            r: signal(19, 2, 4),
        },
    ];
    assert!(
        inputs
            .iter()
            .all(|input| input.l[0] != 0.0 && input.r[0] != 0.0),
        "the oracle onset must require both routes in both channels"
    );
    // The wet path is a pure lookahead delay here. Compensation must delay the dry
    // path by the same 71 frames. Master adds the two tracks in track ID order.
    let mut expected = vec![0.0; FRAMES * 2];
    for i in 0..CLIP_FRAMES {
        let output = (i + LATENCY) * 2;
        expected[output] = inputs[0].l[i] + inputs[1].l[i];
        expected[output + 1] = inputs[0].r[i] + inputs[1].r[i];
    }

    let ids = [1, 2];
    let [wet, dry] = ids;
    let assets = ids
        .into_iter()
        .zip(inputs)
        .map(|(id, sample)| AudioAsset {
            id,
            source_rate: SAMPLE_RATE,
            source_frames: CLIP_FRAMES as u64,
            decoded: Some(Arc::new(sample)),
        })
        .collect();
    let clips = ids
        .map(|id| AudioClip {
            id,
            asset: id,
            start_tick: 0,
            source_start: 0,
            source_end: CLIP_FRAMES as u64,
            gain: 1.0,
            reverse: false,
            fade_in: 0,
            fade_out: 0,
        })
        .to_vec();
    let (audio, diagnostics) = AudioSchedule::build(assets, clips).unwrap();
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    let audio = audio
        .with_tracks(&ids.map(|id| (id, u64::from(id))))
        .unwrap();

    let track_id = |id| MixerTrackId(u64::from(id));
    let insert = InsertId(1);
    let mix = MixSetup::Routed(RoutedMix {
        mixer: Mixer {
            tracks: vec![
                Track {
                    id: MASTER,
                    output: None,
                    inserts: vec![],
                },
                Track {
                    id: track_id(wet),
                    output: Some(MASTER),
                    inserts: vec![describe_builtin_insert(insert, LIMITER).unwrap()],
                },
                Track {
                    id: track_id(dry),
                    output: Some(MASTER),
                    inserts: vec![],
                },
            ],
            sources: ids
                .map(|id| Source {
                    id: SourceId::AudioTrack(u64::from(id)),
                    destination: track_id(id),
                })
                .to_vec(),
            ..Mixer::default()
        },
        gains: vec![],
        devices: vec![InsertDevice {
            insert,
            kind: LIMITER.into(),
            seed: 0,
            params: vec![],
        }],
    });
    let scene = PerfScene {
        name: NAME,
        state: EngineState {
            bpm: 120.0,
            playback_mode: PlaybackMode::Song,
            song: SongData {
                audio,
                end_tick: 20,
                end_frame: FRAMES as u64,
                frame_rate: rate,
                ..SongData::default()
            },
            mix,
            ..EngineState::default()
        },
        start: vec![Command::Play],
    };
    (scene, expected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::perf::{RENDER_BLOCKS, hash, measure_with_timed_loop};

    #[test]
    fn routed_render_matches_analytic_pcm_at_every_partition() {
        let (scene, expected) = scene();
        for block in RENDER_BLOCKS {
            let measurement =
                measure_with_timed_loop(&scene, block, FRAMES, 1, Some(&expected), |render| {
                    render();
                })
                .unwrap();
            assert_eq!(measurement.hash, hash(&expected));
        }
    }
}
