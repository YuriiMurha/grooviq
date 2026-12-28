//! Native grants are independent of disposable search results. The only paths
//! passed to this module come from the system picker or the saved grants.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

const MAX_FOLDERS: usize = 8;
const MAX_ROOT_BYTES: usize = 4096;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Folders {
    issued: u32,
    roots: BTreeMap<u32, PathBuf>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum FolderError {
    BadSelection,
    Limit,
    Unknown,
}

fn valid(root: &Path) -> bool {
    root.is_absolute()
        && root.as_os_str().len() <= MAX_ROOT_BYTES
        && !root.as_os_str().as_encoded_bytes().contains(&0)
        && !root
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
}

impl Folders {
    // Restore without checking existence. Even a metadata request here
    // could wait indefinitely on a disconnected network drive.
    pub(super) fn restore(
        issued: u32,
        entries: impl IntoIterator<Item = (u32, PathBuf)>,
    ) -> Result<Self, FolderError> {
        let mut roots = BTreeMap::new();
        for (id, root) in entries {
            if roots.len() >= MAX_FOLDERS
                || id == 0
                || id > issued
                || !valid(&root)
                || roots.values().any(|p| p == &root)
                || roots.insert(id, root).is_some()
            {
                return Err(FolderError::BadSelection);
            }
        }
        Ok(Self { issued, roots })
    }

    pub(super) fn root(&self, id: u32) -> Result<&Path, FolderError> {
        self.roots
            .get(&id)
            .map(PathBuf::as_path)
            .ok_or(FolderError::Unknown)
    }

    pub(super) fn entries(&self) -> impl Iterator<Item = (u32, &Path)> {
        self.roots.iter().map(|(&id, root)| (id, root.as_path()))
    }

    pub(super) fn issued(&self) -> u32 {
        self.issued
    }

    /// Build a candidate to persist before changing the live selection.
    pub(super) fn picked(
        &self,
        selection: Option<Vec<PathBuf>>,
    ) -> Result<Option<Self>, FolderError> {
        let Some(paths) = selection else {
            return Ok(None);
        };
        let mut next = self.clone();
        for root in paths {
            if !valid(&root) {
                return Err(FolderError::BadSelection);
            }
            if next.roots.values().any(|p| p == &root) {
                continue;
            }
            if next.roots.len() == MAX_FOLDERS {
                return Err(FolderError::Limit);
            }
            next.issued = next.issued.checked_add(1).ok_or(FolderError::Limit)?;
            next.roots.insert(next.issued, root);
        }
        Ok((next.issued != self.issued).then_some(next))
    }

    pub(super) fn without(&self, id: u32) -> Result<Self, FolderError> {
        let mut next = self.clone();
        next.roots.remove(&id).ok_or(FolderError::Unknown)?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(n: usize) -> PathBuf {
        std::env::temp_dir().join(format!("generated-{n}"))
    }

    #[test]
    fn cancelled_picker_duplicate_or_partial_failure_keeps_original() {
        let original = Folders::default()
            .picked(Some(vec![path(1), path(1)]))
            .unwrap()
            .unwrap();
        assert_eq!(original.picked(None), Ok(None));
        assert_eq!(original.picked(Some(vec![path(1)])), Ok(None));
        assert_eq!(
            original.picked(Some(vec![path(2), PathBuf::from("../other")])),
            Err(FolderError::BadSelection)
        );
        assert_eq!(
            original.picked(Some((2..=MAX_FOLDERS + 1).map(path).collect())),
            Err(FolderError::Limit)
        );
        assert_eq!(original.entries().count(), 1);
    }

    #[test]
    fn absent_folders_survive_restart_and_removed_ids_are_not_reused() {
        let chosen = Folders::default()
            .picked(Some(vec![path(1), path(2)]))
            .unwrap()
            .unwrap();
        let removed = chosen.without(2).unwrap();
        let restarted = Folders::restore(
            removed.issued(),
            removed.entries().map(|(id, p)| (id, p.to_owned())),
        )
        .unwrap();
        let current = restarted.picked(Some(vec![path(2)])).unwrap().unwrap();
        assert_eq!(current.root(1), Ok(path(1).as_path()));
        assert_eq!(current.root(2), Err(FolderError::Unknown));
        assert_eq!(current.root(3), Ok(path(2).as_path()));
        assert_eq!(current.without(2), Err(FolderError::Unknown));
    }

    #[test]
    fn reject_invalid_or_ambiguous_grants() {
        for entries in [
            vec![(0, path(1))],
            vec![(3, path(1))],
            vec![(1, path(1)), (2, path(1))],
            vec![(1, path(1)), (1, path(2))],
            vec![(1, path(1).join(".."))],
        ] {
            assert_eq!(Folders::restore(2, entries), Err(FolderError::BadSelection));
        }
    }
}
