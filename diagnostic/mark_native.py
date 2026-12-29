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
candidate = "fn publish_clip_edit(" in (root/"session.rs").read_text()
mark("session", "candidate_clone", "let mut next = self.project.clone();" if candidate else "let mut candidate = self.project.clone();", edit)
mark("session", "apply", "let (ids, checked) =" if candidate else "let ids = crate::arrangement_edit::apply", edit)
mark("session", "history_diff", "let mut change = crate::arrangement_history::Change::", edit)
mark("session", "history_stage", "let mut files = self.files.clone();", edit)
mark("session", "history_admit", "self.admit_histories(&mut histories)", edit)
mark("session", "save_support", "if media_changed {", edit)
if candidate:
    mark("file", "save_encode_drop", "serialize_capped(project, limits.json, false).map(|_| ())", ("fn validate_clip_save_with_limits(", "struct Entry {"))
    mark("session", "song_setup", "let song = crate::compile_song::compile_after_edit(", ("fn publish_clip_edit(", "fn publish_candidate("))
else:
    mark("file", "save_encode_drop", "serialize_capped(&project, limits.json, false).map(|_| ())")
    mark("session", "song_setup", "self.prepare_song(project)\n")
mark("compile_song", "song_sources", "if !project.bpm.is_finite()")
mark("compile_song", "song_expand", "let arrangement = engine::compile_pattern_clips")
mark("compile_song", "song_finish", "let audio = if let Some(bank)")
mark("session/mixer", "prepare_mixer", "let mix = compile_mix(candidate)", ("pub(super) fn publish_prepared_candidate(", "self.compiled_song = song;"))
mark("session/mixer", "controller", "controller.set_sources_and_mix(edit)?;", ("pub(super) fn publish_prepared_candidate(", "self.compiled_song = song;"))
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
