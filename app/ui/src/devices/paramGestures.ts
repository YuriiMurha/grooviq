// The one owner of an editor's parameter gestures. A gesture (a drag, a wheel turn, a point on a
// graph) previews live in the engine while it moves and ends exactly once: committed (one project
// edit) or cancelled (the engine back on the value it started from, no edit). Every way an editor
// can stop a gesture early goes through here: Escape, closing, a lost window focus, a pointer
// cancel, a preset, a removed channel or a replaced project. A gesture's own late events (its
// pointerup, its wheel timer) find it ended and do nothing.

/** What the owner talks to: the engine (live values) and the project (edits). */
export interface GestureSink {
  /** The value the project holds now. */
  stored(id: string): number;
  /** Sends a live value soon (coalesced to one per frame). */
  live(id: string, value: number): void;
  /** Drops a live value that has not gone out yet. */
  dropLive(id: string): void;
  /** Sends a live value now: the engine back on a value the project holds. */
  restore(id: string, value: number): void;
  /** Stores a value in the project; resolves to whether it was applied. */
  edit(id: string, value: number): Promise<boolean>;
  /** Editors with multi-axis controls submit the whole drag as a single edit. */
  editGroup?(values: { param: string; value: number }[]): Promise<boolean>;
  /** The values to show instead of the project's, by id, changed. */
  shown(moving: Readonly<Record<string, number>>): void;
}

/** One gesture on one parameter. After it ends every call does nothing. */
export interface Gesture {
  /** It has not ended yet. */
  alive(): boolean;
  /** A new value while it moves; `false` once the gesture has ended (stop tracking it). */
  input(value: number): boolean;
  /** Ends it, storing `value`. */
  commit(value: number): void;
  /** Ends it, putting the value back where it started. */
  cancel(): void;
}

/** One pointer drag over several parameters (an envelope point, the filter curve). It lives and
 * dies as a whole: once the owner ends it, or any member, no member can start or move again, so
 * a drag that changes direction after a cancel cannot bring an untouched parameter to life. */
export interface GestureGroup {
  alive(): boolean;
  /** Moves `id` (its gesture starts on its first move); `false` once the group has ended. */
  input(id: string, value: number): boolean;
  /** Ends it, storing every member it moved. */
  commit(): void;
  /** Ends it, putting every member back. */
  cancel(): void;
}

interface GroupState {
  dead: boolean;
  members: Map<string, { gesture: Gesture; last: number }>;
}

interface Active {
  token: number;
  /** The drag this gesture is part of, if any. */
  group?: GroupState;
  /** What was shown when it started: where a cancel puts it back. */
  origin: number;
  /** The engine heard a live value of it. */
  heard: boolean;
}

export const DEAD_GESTURE: Gesture = { alive: () => false, input: () => false, commit: () => {}, cancel: () => {} };
export const DEAD_GROUP: GestureGroup = { alive: () => false, input: () => false, commit: () => {}, cancel: () => {} };

export class ParamGestures {
  private active = new Map<string, Active>();
  private groups = new Set<GroupState>();
  /** Values shown instead of the project's: moving, or committed and on their way. */
  private moving: Record<string, number> = {};
  /** The latest edit on its way per id: its number and value. */
  private pending = new Map<string, { seq: number; value: number; heard: boolean }>();
  private nextToken = 1;
  private nextSeq = 1;
  private closed = false;
  /** The project was replaced: nothing may reach the engine or the project any more. */
  private abandoned = false;

  /** `suspended`: no new gesture or change may start (a project replacement is on its way). */
  constructor(
    private readonly sink: GestureSink,
    private readonly suspended: () => boolean = () => false,
  ) {}

  /** A live preview may have changed before its gesture can enqueue a project edit. */
  hasActiveChanges(): boolean {
    for (const [id, { origin }] of this.active) {
      const preview = this.moving[id];
      if (preview !== undefined && preview !== origin) return true;
    }
    return false;
  }

  /** Starts a gesture. A gesture already running on `id` (a wheel turn, then a drag) hands over
   * to it and keeps its start. */
  begin(id: string): Gesture {
    if (this.suspended()) return DEAD_GESTURE;
    return this.beginIn(id, undefined);
  }

  /** Starts a drag over several parameters. */
  group(): GestureGroup {
    if (this.closed || this.suspended()) return DEAD_GROUP;
    const st: GroupState = { dead: false, members: new Map() };
    this.groups.add(st);
    return {
      alive: () => !st.dead,
      input: (id, value) => {
        if (st.dead) return false;
        let m = st.members.get(id);
        if (!m) {
          m = { gesture: this.beginIn(id, st), last: value };
          st.members.set(id, m);
        }
        m.last = value;
        // A member only ends through `end()` or the group, both of which end the group first.
        return m.gesture.input(value);
      },
      commit: () => {
        if (st.dead) return;
        st.dead = true;
        this.groups.delete(st);
        const changes = [];
        for (const [param, { last }] of st.members) {
          const member = this.active.get(param)!;
          if (last === member.origin) {
            this.end(param, true);
          } else {
            this.active.delete(param);
            this.sink.dropLive(param);
            changes.push({ param, value: last });
          }
        }
        if (changes.length) this.store(changes, true);
      },
      cancel: () => this.killGroup(st),
    };
  }

  private beginIn(id: string, group: GroupState | undefined): Gesture {
    if (this.closed) return DEAD_GESTURE;
    let before = this.active.get(id);
    // Another drag holds this parameter: that whole drag ends first (one pointer, one drag).
    if (before?.group && before.group !== group) {
      this.killGroup(before.group);
      before = undefined;
    }
    const token = this.nextToken++;
    this.active.set(id, { token, group, origin: before?.origin ?? this.shownValue(id), heard: before?.heard ?? false });
    const mine = () => !this.closed && this.active.get(id)?.token === token;
    return {
      alive: mine,
      input: (value) => {
        if (!mine()) return false;
        this.active.get(id)!.heard = true;
        this.moving = { ...this.moving, [id]: value };
        this.sink.live(id, value);
        this.sink.shown(this.moving);
        return true;
      },
      commit: (value) => {
        if (!mine()) return;
        const a = this.active.get(id)!;
        this.active.delete(id);
        this.sink.dropLive(id);
        if (value === a.origin) {
          if (a.heard) this.sink.restore(id, value);
          this.showSettled(id);
          return;
        }
        this.store([{ param: id, value }], a.heard);
      },
      cancel: () => {
        if (mine()) this.end(id, true);
      },
    };
  }

  /** A one-shot change (a click, a key): one edit, after ending any gesture on `id`. */
  set(id: string, value: number) {
    if (this.closed || this.suspended()) return;
    if (this.active.has(id)) this.end(id, true);
    if (value === this.shownValue(id)) return;
    this.store([{ param: id, value }], false);
  }

  /** Cancels every running gesture (a preset is loading, the window lost focus). */
  cancelAll(): boolean {
    if (this.closed || (!this.active.size && !this.groups.size)) return false;
    // Drags first, moved or not: one cancelled before its first move must stay dead.
    for (const st of [...this.groups]) this.killGroup(st);
    for (const id of [...this.active.keys()]) this.end(id, true);
    return true;
  }

  /** The editor closes: cancels every running gesture and ends the owner. */
  dispose() {
    this.cancelAll();
    this.closed = true;
  }

  /** The project was replaced: drops everything and sends nothing, not even a restore. */
  abandon() {
    for (const st of this.groups) st.dead = true;
    this.groups.clear();
    for (const id of [...this.active.keys()]) this.sink.dropLive(id);
    this.active.clear();
    this.pending.clear();
    this.moving = {};
    this.closed = true;
    this.abandoned = true;
  }

  private shownValue(id: string): number {
    return this.moving[id] ?? this.sink.stored(id);
  }

  /** Ends a running gesture without storing it. */
  private end(id: string, restore: boolean) {
    const a = this.active.get(id)!;
    this.active.delete(id);
    this.sink.dropLive(id);
    if (restore && a.heard) this.sink.restore(id, a.origin);
    this.showSettled(id);
    // A member ended from outside its drag ends the whole drag.
    if (a.group) this.killGroup(a.group);
  }

  private killGroup(st: GroupState) {
    if (st.dead) return;
    st.dead = true;
    this.groups.delete(st);
    for (const m of st.members.values()) m.gesture.cancel();
  }

  /** Stops showing a value of `id` unless an edit of it is still on its way. */
  private showSettled(id: string) {
    const p = this.pending.get(id);
    const next = { ...this.moving };
    if (p) next[id] = p.value;
    else delete next[id];
    this.moving = next;
    this.sink.shown(this.moving);
  }

  private store(changes: { param: string; value: number }[], heard: boolean) {
    const seq = this.nextSeq++;
    this.moving = { ...this.moving };
    for (const { param, value } of changes) {
      // A one-shot edit can supersede an outstanding preview. If both are
      // refused, the latest reply still owns the restoration.
      this.pending.set(param, { seq, value, heard: heard || !!this.pending.get(param)?.heard });
      this.moving[param] = value;
    }
    this.sink.shown(this.moving);
    const result = changes.length === 1
      ? this.sink.edit(changes[0].param, changes[0].value)
      : this.sink.editGroup?.(changes) ?? Promise.resolve(false);
    void result.then((ok) => {
      if (this.abandoned) return;
      for (const { param } of changes) {
        const pending = this.pending.get(param);
        if (pending?.seq !== seq) continue;
        this.pending.delete(param);
        // A newer drag may have started on the optimistic value before this refusal.
        // Keep its preview, but cancel back to the value the project actually accepted.
        const active = this.active.get(param);
        if (!ok && active) active.origin = this.sink.stored(param);
        if (!ok && pending.heard && !active?.heard) this.sink.restore(param, this.sink.stored(param));
        if (!active?.heard) this.showSettled(param);
      }
    });
  }
}
