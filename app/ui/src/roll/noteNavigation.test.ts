import { expect, it } from "vitest";
import type { NotesAck, WireNote } from "../api/notes";
import type { ProjectView } from "../api/project";
import { CommitQueue } from "./commitQueue";
import { NoteNavigation } from "./noteNavigation";
import { NoteStore } from "./noteStore";

const note = (id: number, tick: number, key = 60, channel = 1): WireNote =>
  ({ id, channel, tick, key, length: 240, velocity: 0.8, slide: false });

function setup(notes: WireNote[]) {
  const store = new NoteStore();
  store.load(1, notes);
  const navigation = new NoteNavigation(store);
  navigation.reset(1);
  return { store, navigation };
}

it("walks only the active channel in tick, pitch and id order, including duplicates", () => {
  const { navigation } = setup([
    note(9, 240), note(6, 0, 61), note(8, 0), note(4, 0), note(1, 0, 40, 2),
  ]);
  expect(navigation.current()?.note.id).toBe(4);
  expect(navigation.move("next")?.note.id).toBe(8);
  expect(navigation.move("next")?.note.id).toBe(6);
  expect(navigation.move("next")?.note.id).toBe(9);
  expect(navigation.move("next")?.note.id).toBe(9);
  expect(navigation.move("previous")?.note.id).toBe(6);
  expect(navigation.move("first")?.note.id).toBe(4);
  expect(navigation.move("last")?.note.id).toBe(9);
  navigation.reset(2);
  expect(navigation.current()?.note.id).toBe(1);
  navigation.reset(1);
  expect(navigation.current()?.note.id).toBe(4);
});

it("keeps focus independent of a changing selection", () => {
  const { store, navigation } = setup([note(1, 0), note(2, 240)]);
  store.setSelection([2]);
  expect(navigation.current()).toMatchObject({ note: { id: 1 }, selected: false });
  expect(navigation.move("next")).toMatchObject({ note: { id: 2 }, selected: true });
  store.setSelection([]);
  expect(navigation.current()).toMatchObject({ note: { id: 2 }, selected: false });
  expect(store.selectedIds()).toEqual([]);
});

it("retains an existing id on reload and recovers to the next note or the new last note on deletion", () => {
  const { store, navigation } = setup([note(1, 0), note(2, 240), note(3, 480)]);
  expect(navigation.move("next")?.note.id).toBe(2);
  store.load(2, [note(3, 480), note(2, 300), note(1, 0)]);
  expect(navigation.current()?.note).toEqual(note(2, 300));
  store.apply({ add: [note(4, 100)], update: [], delete: [2] });
  expect(navigation.current()?.note.id).toBe(3);
  store.apply({ add: [], update: [], delete: [3] });
  expect(navigation.current()?.note.id).toBe(4);
  store.load(3, []);
  expect(navigation.current()).toBeNull();
  store.load(4, [note(1, 0)]);
  expect(navigation.current()?.note.id).toBe(1);
});

it("follows an acknowledged temporary id even when a duplicate takes its old rank", async () => {
  const { store } = setup([note(1, 0), note(4, 240)]);
  let answer!: (ack: NotesAck) => void;
  const queue = new CommitQueue(store, {
    notesEdit: () => new Promise((resolve) => { answer = resolve; }),
    patternNotes: () => Promise.resolve({ revision: 2, notes: [note(1, 0), note(4, 240), note(8, 240)] }),
  });
  const navigation = new NoteNavigation(store, (id) => queue.resolveNoteId(id));
  navigation.reset(1);
  queue.commit({ add: [note(-1, 240)], update: [], delete: [] });
  expect(navigation.move("next")?.note.id).toBe(-1);
  store.setSelection([-1]);

  answer({ revision: 2, addedIds: [8], ignoredIds: [], reload: true, view: {} as ProjectView });
  await queue.idle();
  expect(navigation.current()).toMatchObject({ note: { id: 8 }, index: 2, selected: true });
  expect(navigation.move("previous")?.note.id).toBe(4);
});
