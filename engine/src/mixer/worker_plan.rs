use super::{CompiledTrack, InputId, MASTER, MixerTrackId, PlanError};
use crate::rt_workers::{CapacityError, JobId, PoolConfig, Schedule, ScheduleError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WorkerPlanError {
    Plan(PlanError),
    Schedule(ScheduleError),
}

struct TrackJob {
    track: MixerTrackId,
    job: JobId,
    last_consumer: Option<JobId>,
}

/// Project the compiler's flattened execution levels onto worker IDs. Job IDs
/// are positions in `tracks`; physical feeds stay in their canonical gather order.
pub(super) fn build_schedule(
    tracks: &[&CompiledTrack],
    config: &PoolConfig,
) -> Result<Schedule, WorkerPlanError> {
    let plan = WorkerPlanError::Plan;
    let capacity = |error| WorkerPlanError::Schedule(ScheduleError::Capacity(error));
    let allocation = |_| capacity(CapacityError::Allocation);
    let jobs = JobId::try_from(tracks.len()).map_err(|_| capacity(CapacityError::Jobs))?;
    if tracks.len() > config.max_jobs {
        return Err(capacity(CapacityError::Jobs));
    }
    if tracks.last().map(|t| t.track.id) != Some(MASTER) {
        return Err(plan(PlanError::MasterNotLast));
    }

    let mut by_track = Vec::new();
    by_track
        .try_reserve_exact(tracks.len())
        .map_err(allocation)?;
    by_track.extend((0..jobs).zip(tracks).map(|(job, t)| TrackJob {
        track: t.track.id,
        job,
        last_consumer: None,
    }));
    by_track.sort_unstable_by_key(|entry| entry.track);
    for pair in by_track.windows(2) {
        if pair[0].track == pair[1].track {
            return Err(plan(PlanError::DuplicateTrack(pair[0].track)));
        }
    }

    // Physical feeds bound the required storage, but only distinct predecessors
    // count against the worker dependency cap.
    let edge_capacity = tracks
        .iter()
        .flat_map(|t| &t.inputs)
        .filter(|input| input.from.is_some())
        .take(config.max_deps)
        .count();
    let mut edges = Vec::new();
    edges.try_reserve_exact(edge_capacity).map_err(allocation)?;
    for (job, track) in (0..jobs).zip(tracks) {
        for input in &track.inputs {
            let from = match (input.id, input.from) {
                (InputId::Source(_), None) => continue,
                (InputId::Source(_), Some(_)) | (_, None) => {
                    return Err(plan(PlanError::MalformedInput(track.track.id)));
                }
                (_, Some(from)) => from,
            };
            let index = by_track
                .binary_search_by_key(&from, |entry| entry.track)
                .map_err(|_| plan(PlanError::UnknownTrack(from)))?;
            let predecessor = &mut by_track[index];
            if predecessor.job >= job {
                return Err(plan(PlanError::NotEarlier(from)));
            }
            if predecessor.last_consumer == Some(job) {
                continue;
            }
            if edges.len() == config.max_deps {
                return Err(capacity(CapacityError::Dependencies));
            }
            edges.push((job, predecessor.job));
            predecessor.last_consumer = Some(job);
        }
    }

    // Every non-master job must feed a later job. With master at the end of
    // the sequence, this makes it the sole sink and the sole final-level job.
    if by_track
        .iter()
        .any(|entry| entry.track != MASTER && entry.last_consumer.is_none())
    {
        return Err(plan(PlanError::MasterNotLast));
    }
    Schedule::build(tracks.len(), &edges, config).map_err(WorkerPlanError::Schedule)
}

pub(super) fn default_worker_count(requested: usize, logical_cpus: usize) -> usize {
    requested.min(logical_cpus.saturating_sub(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mixer::{
        Budget, CompiledMixer, Insert, InsertId, Mixer, Send, SendId, Sidechain, Source, SourceId,
        Tap, Track, compile,
    };

    const KEY: MixerTrackId = MixerTrackId(u64::MAX);
    const SIBLING: MixerTrackId = MixerTrackId(20);
    const RECEIVER: MixerTrackId = MixerTrackId(10);
    const BUS: MixerTrackId = MixerTrackId(90);

    fn compiled() -> CompiledMixer {
        let track = |id, output| Track {
            id,
            output,
            inserts: Vec::new(),
        };
        let insert = InsertId(1);
        let send = |id, to, gain| Send {
            id: SendId(id),
            from: SIBLING,
            to,
            tap: Tap::PreFader,
            gain,
        };
        let mixer = Mixer {
            tracks: vec![
                track(BUS, Some(MASTER)),
                track(KEY, Some(BUS)),
                Track {
                    inserts: vec![Insert {
                        id: insert,
                        latency_frames: 0,
                        memory_bytes: 0,
                    }],
                    ..track(RECEIVER, Some(MASTER))
                },
                track(MASTER, None),
                track(SIBLING, Some(BUS)),
            ],
            sends: vec![send(2, MASTER, 0.0), send(1, BUS, 0.5)],
            sidechains: vec![Sidechain {
                from: KEY,
                to: insert,
                tap: Tap::PostFader,
            }],
            sources: vec![Source {
                id: SourceId::Channel(1),
                destination: RECEIVER,
            }],
        };
        compile(&mixer, Budget::default()).unwrap()
    }

    fn execution_order(compiled: &CompiledMixer) -> Vec<&CompiledTrack> {
        compiled
            .levels
            .iter()
            .flatten()
            .map(|&id| compiled.tracks.iter().find(|t| t.track.id == id).unwrap())
            .collect()
    }

    #[test]
    fn projects_canonical_levels_and_deduplicates_predecessors() {
        let compiled = compiled();
        assert_eq!(
            compiled.levels,
            [vec![SIBLING, KEY], vec![RECEIVER, BUS], vec![MASTER]]
        );
        let tracks = execution_order(&compiled);
        let config = PoolConfig {
            max_jobs: 5,
            max_deps: 6,
            ..PoolConfig::default()
        };
        let schedule = build_schedule(&tracks, &config).unwrap();
        assert_eq!(schedule.level_widths(), &[2, 2, 1]);
        assert_eq!(schedule.jobs(), 5);
        assert_eq!(schedule.edges(), 6);
    }

    #[test]
    fn rejects_bad_order_and_missing_predecessors() {
        let compiled = compiled();
        let mut tracks = execution_order(&compiled);
        let config = PoolConfig::default();

        tracks.swap(1, 2);
        assert_eq!(
            build_schedule(&tracks, &config).err(),
            Some(WorkerPlanError::Plan(PlanError::NotEarlier(KEY)))
        );
        tracks.remove(2);
        assert_eq!(
            build_schedule(&tracks, &config).err(),
            Some(WorkerPlanError::Plan(PlanError::UnknownTrack(KEY)))
        );
    }

    #[test]
    fn rejects_duplicate_tracks_and_feeds_without_a_predecessor() {
        let compiled = compiled();
        let tracks = execution_order(&compiled);
        let config = PoolConfig::default();
        let mut malformed = tracks.clone();
        malformed[0] = tracks[1];
        assert_eq!(
            build_schedule(&malformed, &config).err(),
            Some(WorkerPlanError::Plan(PlanError::DuplicateTrack(KEY)))
        );

        let mut receiver = tracks[2].clone();
        receiver.inputs[0].from = None;
        malformed[0] = tracks[0];
        malformed[2] = &receiver;
        assert_eq!(
            build_schedule(&malformed, &config).err(),
            Some(WorkerPlanError::Plan(PlanError::MalformedInput(RECEIVER)))
        );
    }

    #[test]
    fn rejects_a_schedule_without_master_as_the_sole_final_job() {
        let mut compiled = compiled();
        let tracks = execution_order(&compiled);
        let config = PoolConfig::default();
        assert_eq!(
            build_schedule(&tracks[..4], &config).err(),
            Some(WorkerPlanError::Plan(PlanError::MasterNotLast))
        );

        // Removing the bus's only outgoing feed would leave it outside the master path.
        let master = compiled
            .tracks
            .iter_mut()
            .find(|t| t.track.id == MASTER)
            .unwrap();
        master.inputs.retain(|input| input.from != Some(BUS));
        let tracks = execution_order(&compiled);
        assert_eq!(
            build_schedule(&tracks, &config).err(),
            Some(WorkerPlanError::Plan(PlanError::MasterNotLast))
        );
    }

    #[test]
    fn rejects_projection_over_pool_caps() {
        let compiled = compiled();
        let tracks = execution_order(&compiled);
        for (max_jobs, max_deps, error) in [
            (4, 6, CapacityError::Jobs),
            (5, 5, CapacityError::Dependencies),
        ] {
            let config = PoolConfig {
                max_jobs,
                max_deps,
                ..PoolConfig::default()
            };
            assert_eq!(
                build_schedule(&tracks, &config).err(),
                Some(WorkerPlanError::Schedule(ScheduleError::Capacity(error)))
            );
        }
    }

    #[test]
    fn worker_default_reserves_one_logical_cpu_for_the_callback() {
        let cases = [(2, 1, 0), (2, 2, 1), (2, 32, 2), (64, 32, 31), (2, 0, 0)];
        assert_eq!(
            cases.map(|(requested, logical_cpus, _)| default_worker_count(requested, logical_cpus)),
            cases.map(|(_, _, expected)| expected)
        );
    }
}
