//! Control-side pattern operations. Apply to a candidate, admit it, then publish atomically.
use crate::{ClipContent, Pattern, Project};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PatternEdit {
    Settle,
    Create {
        name: String,
    },
    Duplicate {
        pattern: u32,
    },
    Rename {
        pattern: u32,
        name: String,
    },
    Select {
        pattern: u32,
    },
    Delete {
        pattern: u32,
    },
    DeleteWithClips {
        pattern: u32,
        #[serde(rename = "clipCount")]
        #[cfg_attr(feature = "ipc-contract", ts(rename = "clipCount"))]
        clip_count: u32,
        /// JSON range: 0 through 2^53 - 1 arrangement changes in the current project.
        #[cfg_attr(
            feature = "ipc-contract",
            ts(type = "number", rename = "arrangementRevision")
        )]
        #[serde(rename = "arrangementRevision")]
        arrangement_revision: u64,
    },
    MakeUnique {
        clip: u32,
    },
}

/// Pure candidate mutation; callers must discard the candidate on error.
pub fn apply(project: &mut Project, edit: PatternEdit) -> Result<u32, PatternError> {
    let find = |p: &Project, id| {
        p.patterns
            .iter()
            .position(|p| p.id == id)
            .ok_or(PatternError::UnknownPattern(id))
    };
    let confirmed = match &edit {
        PatternEdit::DeleteWithClips { clip_count, .. } => Some(*clip_count),
        _ => None,
    };
    match edit {
        PatternEdit::Settle => Ok(project.current_pattern),
        PatternEdit::Create { name } => {
            let id = project.take_id().ok_or(PatternError::IdExhausted)?;
            project.patterns.push(Pattern::new(id, name));
            Ok(id)
        }
        PatternEdit::Duplicate { pattern } => {
            let mut copy = project.patterns[find(project, pattern)?].clone();
            let id = project.take_id().ok_or(PatternError::IdExhausted)?;
            copy.id = id;
            copy.revision = 1;
            project.patterns.push(copy);
            Ok(id)
        }
        PatternEdit::Rename { pattern, name } => {
            let index = find(project, pattern)?;
            project.patterns[index].name = name;
            Ok(pattern)
        }
        PatternEdit::Select { pattern } => {
            find(project, pattern)?;
            project.current_pattern = pattern;
            Ok(pattern)
        }
        PatternEdit::Delete { pattern } | PatternEdit::DeleteWithClips { pattern, .. } => {
            let index = find(project, pattern)?;
            if project.patterns.len() == 1 {
                return Err(PatternError::LastPattern);
            }
            let uses_pattern = |c: &crate::Clip| matches!(c.content, ClipContent::Pattern { pattern: id, .. } if id == pattern);
            let count = project
                .arrangement
                .clips
                .iter()
                .filter(|c| uses_pattern(c))
                .count() as u32;
            if confirmed.unwrap_or(0) != count {
                return Err(PatternError::ReferencedPattern(count));
            }
            if count > 0 {
                project.arrangement.clips.retain(|c| !uses_pattern(c));
            }
            project.patterns.remove(index);
            if project.current_pattern == pattern {
                project.current_pattern = project.patterns[0].id;
            }
            Ok(project.current_pattern)
        }
        PatternEdit::MakeUnique { clip } => {
            let index = project
                .arrangement
                .clips
                .iter()
                .position(|c| c.id == clip)
                .ok_or(PatternError::UnknownClip)?;
            let ClipContent::Pattern { pattern, .. } = project.arrangement.clips[index].content
            else {
                return Err(PatternError::NotPatternClip);
            };
            let id = apply(project, PatternEdit::Duplicate { pattern })?;
            if let ClipContent::Pattern { pattern, .. } =
                &mut project.arrangement.clips[index].content
            {
                *pattern = id;
            }
            Ok(id)
        }
    }
}

/// Stable wire refusal codes; messages may change without changing the protocol.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum RefusalReason {
    ProjectReplaced,
    StaleRevision,
    UnknownPattern,
    UnknownClip,
    NotPatternClip,
    LastPattern,
    ReferencedPattern,
    IdExhausted,
    EngineBusy,
    FileBudget,
    Validation,
    RecordingSettling,
    PendingRecording,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PatternError {
    UnknownPattern(u32),
    UnknownClip,
    NotPatternClip,
    LastPattern,
    ReferencedPattern(u32),
    IdExhausted,
}
impl PatternError {
    pub fn reason(self) -> RefusalReason {
        match self {
            Self::UnknownPattern(_) => RefusalReason::UnknownPattern,
            Self::UnknownClip => RefusalReason::UnknownClip,
            Self::NotPatternClip => RefusalReason::NotPatternClip,
            Self::LastPattern => RefusalReason::LastPattern,
            Self::ReferencedPattern(_) => RefusalReason::ReferencedPattern,
            Self::IdExhausted => RefusalReason::IdExhausted,
        }
    }
}
impl std::fmt::Display for PatternError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownPattern(id) => {
                write!(f, "Pattern {id} no longer exists. Reload the pattern list.")
            }
            Self::UnknownClip => write!(f, "Clip no longer exists."),
            Self::NotPatternClip => write!(f, "Choose a pattern clip."),
            Self::LastPattern => write!(f, "Keep at least one pattern."),
            Self::ReferencedPattern(_) => write!(
                f,
                "Remove this pattern's playlist clips before deleting it."
            ),
            Self::IdExhausted => write!(f, "Project ids are exhausted."),
        }
    }
}
impl std::error::Error for PatternError {}
