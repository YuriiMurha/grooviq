import type { WireNote } from "../api/notes";
import type { TimeSignature } from "../api/project";
import type { NoteStore } from "./noteStore";
import { NOTE_NAMES } from "./scales";
import { barTicks } from "./snap";

export type NoteStep = "first" | "last" | "previous" | "next";
type NoteOrder = Pick<WireNote, "id" | "tick" | "key">;

const compare = (a: NoteOrder, b: NoteOrder) => a.tick - b.tick || a.key - b.key || a.id - b.id;

export type FocusedNote = { note: WireNote; index: number; count: number; selected: boolean };

/** The grid's cursor and its lazy chronological index. Selection lives in the store. */
export class NoteNavigation {
  private channel: number | null = null;
  private version = -1;
  private order: NoteOrder[] = [];
  private rank = new Map<number, number>();
  private cursor: NoteOrder | null = null;

  constructor(private store: NoteStore, private resolveId: (id: number) => number = (id) => id) {}

  reset(channel: number | null) {
    if (channel !== this.channel) this.version = -1;
    this.channel = channel;
    this.cursor = null;
  }

  current(): FocusedNote | null {
    return this.move();
  }

  move(step?: NoteStep): FocusedNote | null {
    this.refresh();
    const last = this.order.length - 1;
    if (last < 0) {
      this.cursor = null;
      return null;
    }
    let index = this.cursor ? this.rank.get(this.resolveId(this.cursor.id)) ?? this.successor(this.cursor) : 0;
    if (step === "first") index = 0;
    if (step === "last") index = last;
    if (step === "previous") index = Math.max(0, index - 1);
    if (step === "next") index = Math.min(last, index + 1);
    const cursor = this.order[index];
    this.cursor = cursor;
    const note = this.store.get(cursor.id);
    return note ? { note, index, count: last + 1, selected: this.store.isSelected(note.id) } : null;
  }

  private refresh() {
    if (this.version === this.store.notesVersion) return;
    this.version = this.store.notesVersion;
    const order: NoteOrder[] = [];
    if (this.channel !== null) {
      for (let slot = 0; slot < this.store.count; slot++) {
        if (this.store.channels[slot] === this.channel) {
          order.push({ id: this.store.ids[slot], tick: this.store.ticks[slot], key: this.store.keys[slot] });
        }
      }
    }
    order.sort(compare);
    this.order = order;
    this.rank.clear();
    for (let i = 0; i < order.length; i++) this.rank.set(order[i].id, i);
  }

  /** If the cursor's note was deleted, its former musical position is still meaningful. */
  private successor(cursor: NoteOrder): number {
    let low = 0;
    let high = this.order.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(this.order[middle], cursor) < 0) low = middle + 1;
      else high = middle;
    }
    return Math.min(low, this.order.length - 1);
  }
}

export function describeFocusedNote(focus: FocusedNote, sig: TimeSignature): string {
  const { note, index, count, selected } = focus;
  return `Note ${index + 1} of ${count}, ${describeNotePosition(note, sig)}, duration ${note.length} ticks, velocity ${Math.round(note.velocity * 100)}%, ${selected ? "selected" : "unselected"}.`;
}

export function describeNotePosition(note: Pick<WireNote, "tick" | "key">, sig: TimeSignature): string {
  const bar = barTicks(sig);
  const beat = Math.max(1, Math.round(bar / sig.beats));
  const withinBar = note.tick % bar;
  const offset = withinBar % beat;
  const pitch = NOTE_NAMES[note.key % 12].replace("#", " sharp");
  const position = `bar ${Math.floor(note.tick / bar) + 1}, beat ${Math.floor(withinBar / beat) + 1}`;
  return `${pitch}${Math.floor(note.key / 12) - 1}, ${position}${offset ? ` plus ${offset} ticks` : ""}`;
}
