use crate::{SAMPLE_RATE, Scene};
use grooviq_dsp::sampler::{PARAM_IDS, SampleBuf};
use grooviq_engine::{ChannelId, ChannelMix, ChannelSetup, Command, EngineState, NoteId};
use std::sync::Arc;

pub const NAME: &str = "sampler_legacy";
const CHANNEL: ChannelId = ChannelId(1);

fn state() -> EngineState {
    // Unequal partials on the two sides expose a reversed read or a displaced seam.
    let wave = |hz: f64| {
        (0..2048)
            .map(|i| {
                let phase = std::f64::consts::TAU * hz * f64::from(i) / f64::from(SAMPLE_RATE);
                (0.32 * libm::sin(phase) + 0.11 * libm::cos(2.7 * phase)) as f32
            })
            .collect()
    };
    let sample = SampleBuf {
        rate: SAMPLE_RATE as f32,
        l: wave(197.),
        r: wave(311.),
    };
    EngineState {
        channels: vec![ChannelSetup::sampler(
            CHANNEL,
            Some(Arc::new(sample)),
            vec![],
            ChannelMix::default(),
        )],
        ..EngineState::default()
    }
}

pub fn scene() -> Scene {
    let param = |name, value| {
        (
            0,
            Command::SetSamplerParam {
                channel: CHANNEL,
                index: PARAM_IDS.iter().position(|&id| id == name).unwrap() as u32,
                value,
            },
        )
    };
    let note = |id, on, velocity| Command::ChannelNote {
        channel: CHANNEL,
        key: 67,
        velocity,
        on,
        id: NoteId(id),
    };
    Scene {
        name: NAME,
        state: Some(state),
        seconds: 0.25,
        events: vec![
            // Three cents sweeps the cubic interpolation phases across each loop.
            param("pitch_track", 0.0),
            param("fine", 3.0),
            param("start", 0.1234),
            param("end", 0.8765),
            param("reverse", 1.0),
            param("loop", 1.0),
            param("loop_start", 0.5),
            param("declick", 1.0),
            param("release", 12.0),
            (17, note(1, true, 0.8)),
            (5213, note(1, false, 0.0)),
            (5221, note(2, true, 0.55)),
            (9757, note(2, false, 0.0)),
        ],
    }
}
