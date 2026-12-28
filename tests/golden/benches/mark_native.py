"""Insert control-thread timestamps in a disposable diagnostic checkout."""
from pathlib import Path
import json

root = Path("project/src")
labels = []

def mark(file, label, needle, region=None):
    path = root / (file + ".rs")
    code = path.read_text()
    start, stop = 0, len(code)
    if region:
        start = code.index(region[0])
        stop = code.index(region[1], start)
    assert code.count(needle, start, stop) == 1, (file, label, needle)
    index = code.index(needle, start, stop)
    path.write_text(code[:index] + f"crate::session::mark_edit({len(labels)});\n" + code[index:])
    labels.append(label)

edit = ("pub fn edit_arrangement(", "pub fn step_project_history(")
mark("session", "candidate_clone", "let mut candidate = self.project.clone();", edit)
mark("session", "apply", "let ids = crate::arrangement_edit::apply", edit)
mark("arrangement_edit", "edit_validate", "p.validate_arrangement()?;")
mark("session", "routes", "let playlist_tracks:", edit)
mark("session", "history_diff", "let mut change = crate::arrangement_history::Change::between", edit)
mark("session", "history_stage", "let mut files = self.files.clone();", edit)
mark("session", "history_admit", "self.admit_histories(&mut histories)", edit)
mark("session", "save_support", "if media_changed {", edit)
mark("file", "save_validate", "project.validate_arrangement().map_err(too_big)?;")
mark("file", "save_clone", "let mut project = project.clone();")
mark("file", "save_media", "let mut entries: Vec<Entry> = Vec::new();")
mark("file", "save_encode_drop", "serialize_capped(&project, limits.json, false).map(|_| ())")
mark("session", "song_setup", "self.prepare_song(project)\n")
mark("compile_song", "song_validate", "project.validate_arrangement()?;")
mark("compile_song", "song_sources", "if !project.bpm.is_finite()")
mark("compile_song", "song_expand", "let arrangement = engine::compile_pattern_clips")
mark("compile_song", "song_finish", "let audio = if let Some(bank)")
mark("session", "prepare_mixer", "self.publish_prepared_candidate(project, song, None)")
mark("session/mixer", "controller", "controller.set_sources_and_mix(SourceEdit {", ("pub(super) fn publish_prepared_candidate(", "self.compiled_song = song;"))
mark("session", "install", "self.files = files;", edit)
mark("session", "ack", "Ok((ids, true", edit)
path = root/"session.rs"
path.write_text(path.read_text()+"""
thread_local! {
    static EDIT_MARKS: std::cell::RefCell<[Option<Instant>;NMARKS]> = const { std::cell::RefCell::new([None;NMARKS]) };
}
pub fn mark_edit(i:usize) {
    EDIT_MARKS.with_borrow_mut(|marks| marks[i]=Some(Instant::now()));
}
pub fn edit_marks()->[Instant;NMARKS] {
    EDIT_MARKS.replace([None;NMARKS]).map(Option::unwrap)
}
""".replace("NMARKS",str(len(labels))))
core = Path("app/src-tauri/src/arrangement_core.rs").read_text()
sync = core[:core.index("pub(crate) fn submit_media(")]
assert "pub fn arrangement_history(" in sync
Path("tests/golden/tests/native_stages.inc").write_text(sync.replace("//!","//"))
Path("tests/golden/tests/native_labels.inc").write_text(json.dumps(labels))
