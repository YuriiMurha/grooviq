use grooviq_project::{
    arrangement_edit::{ArrangementRefusal, HistoryEffect},
    session::Session,
};
use std::time::Instant;

pub fn step(
    s: &mut Session,
    undo: bool,
    now: Instant,
) -> Result<Option<HistoryEffect>, ArrangementRefusal> {
    let at = s.arrangement_version();
    let result = s.step_project_history(at.generation, at.revision, undo, now)?;
    Ok(match result.effect {
        HistoryEffect::Empty => None,
        effect => Some(effect),
    })
}
