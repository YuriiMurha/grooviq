import { missingFolder } from "./folderHelp";
import type { ProjectStamp } from "../project/context";
import { finishAdjustments } from "../project/pending";
import type { PlacementPort } from "./host";
import { validDestination } from "./placement";

export type RecoveredPlacement = { escapeAfterSend: boolean };

type Submission = Parameters<PlacementPort["submit"]>[0];

// Capture the exact native revision string. Labels and the UI replacement
// count never cross into the file reader.
export function placementRequest({ project, destination, sound }: Submission) {
  const { generation } = project;
  if (!validDestination(destination, generation)) throw "projectChanged";
  const source = { generation, root: sound.root, revision: sound.revision, id: sound.id };
  switch (destination.kind) {
    case "append": return { ...source, destination: { kind: "append" as const } };
    case "swap": return { ...source, destination: { kind: "swap" as const, channel: destination.channel,
      sampleRevision: destination.sampleRevision, confirmed: 0 } };
    case "hit": return { ...source, destination: { kind: "hit" as const, pattern: destination.pattern.patternId, step: destination.step } };
    case "clip": return { ...source, destination: { kind: "clip" as const, track: destination.track, startTick: destination.startTick } };
  }
}

export function sameProject(current: ProjectStamp | null, origin: ProjectStamp) {
  return current?.generation === origin.generation && current.replacements === origin.replacements;
}

export function completionNotice(added: string, escaped: boolean, emptyRow = false) {
  return added + (escaped ? ". Undo removes it." : emptyRow ? ". Click a step to play it." : ".");
}

export type PlacementCommands<Reply> = {
  prepare: (request: ReturnType<typeof placementRequest>) => Promise<number>;
  commit: (ticket: number) => Promise<Reply>;
  clear: (ticket?: number) => Promise<unknown>;
};

export type PlacementSession<Reply> = {
  current: PlacementPort["current"];
  // After sending, an open dialog cannot invalidate a committed edit.
  stamp: () => ProjectStamp;
  settle: () => Promise<boolean>;
  ordered: (edit: () => Promise<void>) => Promise<void | "deferred">;
  publish: (reply: Reply, origin: ProjectStamp, escapeAfterSend: boolean, openFrom?: readonly number[]) => void | Promise<void>;
  ids: (clip: boolean) => readonly number[] | null;
  recover: (origin: ProjectStamp, clip: boolean, signal: AbortSignal) => Promise<readonly number[]>;
};

type Active = {
  stage: "starting" | "preparing" | "ready" | "sent";
  ticket?: number;
  cancel: () => void;
  stopped: boolean;
  escapeAfterSend: boolean;
  retired?: boolean;
  done: Promise<void>;
};

async function readBack<T>(read: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.onabort = () => reject("uncertain");
  });
  const timer = setTimeout(() => controller.abort(), 10_000);
  try { return await Promise.race([read(controller.signal), timeout]); }
  catch { throw "uncertain"; }
  finally { clearTimeout(timer); }
}

export function placementFlow<Reply>(commands: PlacementCommands<Reply>, session: PlacementSession<Reply>) {
  let startup: Promise<boolean> | undefined;
  let active: Active | undefined;
  const waiting = new Set<() => void>();

  async function clear(ticket?: number) {
    try { await commands.clear(ticket); return true; }
    catch { return false; }
  }

  function start() {
    return startup ??= clear();
  }

  function cancelPlacement(teardown = false) {
    if (!active) return false;
    if (active.retired || active.stopped) {
      const first = waiting.values().next().value;
      if (!first) return false;
      first();
      return true;
    }
    if (active.stage === "sent") {
      if (teardown) active.retired = true;
      else active.escapeAfterSend = true;
    } else active.cancel();
    return true;
  }

  // Unlike Escape, Undo of a sent sound belongs to project history.
  function cancelUnsent() {
    if (!active || active.stage === "sent" || active.stopped) return false;
    active.cancel();
    return true;
  }

  async function submit(input: Submission): Promise<void | RecoveredPlacement> {
    const origin = { ...input.project };
    const open = input.destination.kind === "append" && input.destination.openSampler;
    const request = placementRequest(input);
    let finish!: () => void;
    let stop!: () => void;
    const cancelled = new Promise<never>((_, reject) => { stop = () => reject("cancelled"); });
    // A remounted panel can cancel its own wait, never the old panel’s send.
    if (active) {
      waiting.add(stop);
      try { while (active) await Promise.race([active.done, cancelled]); }
      finally { waiting.delete(stop); }
    }
    let cleanup: Promise<boolean> | undefined;
    const job: Active = {
      done: new Promise<void>(resolve => { finish = resolve; }),
      stage: "starting", stopped: false, escapeAfterSend: false,
      cancel() {
        if (job.stopped) return;
        job.stopped = true;
        if (job.stage !== "starting") cleanup = clear(job.ticket);
        stop();
      },
    };
    active = job;
    function check() {
      const current = job.stage === "sent" ? session.stamp() : session.current();
      if (job.stopped || active !== job || !sameProject(current, origin)) throw "cancelled";
    }
    const wait = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
    try {
      check();
      if (!await wait(start())) {
        startup = undefined;
        throw "workerFailed";
      }
      check();
      job.stage = "preparing";
      const ticket = await wait(commands.prepare(request).then(ticket => {
        if (!Number.isSafeInteger(ticket) || ticket <= 0 || ticket > 0xffffffff) throw "invalidTicket";
        if (job.stopped) void clear(ticket);
        else { job.ticket = ticket; job.stage = "ready"; }
        return ticket;
      }));
      check();
      finishAdjustments();
      let result: "added" | "recovered" | undefined;
      const send = async () => {
        if (job.stage !== "ready") return;
        check();
        const clip = request.destination.kind === "clip";
        const before = session.ids(clip);
        job.stage = "sent";
        let reply: Reply;
        try {
          reply = await commands.commit(ticket);
        } catch (reason) {
          // A lost reply can also mean the command never reached native code.
          cleanup = clear(ticket);
          if (isRefusal(reason)) throw reason;
          check();
          const after = await readBack(signal => session.recover(origin, clip, signal));
          check();
          // A replacement keeps the same ID. A new channel cannot prove it landed.
          if (!before || request.destination.kind === "swap") throw "uncertain";
          const known = new Set(before);
          if (!after.some(id => !known.has(id))) throw "notAdded";
          result = "recovered";
          return;
        }
        check();
        if (open && before && !job.escapeAfterSend) await session.publish(reply, origin, false, before);
        else await session.publish(reply, origin, job.escapeAfterSend);
        result = "added";
      };
      for (;;) {
        // Wait for earlier edits, including ones whose refusal was already shown.
        await wait(session.settle());
        check();
        const turn = await wait(session.ordered(send).catch(reason => {
          if (job.stage !== "sent" && reason !== "notAdded") throw "unsettled";
          throw reason;
        }));
        check();
        if (turn !== "deferred" || result) break;
        // A closed roll can defer immediately even when no pointer is held.
        await wait(new Promise<void>(resolve => setTimeout(resolve, 40)));
        check();
      }
      if (!result) throw "unsettled";
      if (result === "recovered") return { escapeAfterSend: job.escapeAfterSend };
    } catch (reason) {
      check();
      if (isRefusal(reason) && reason.kind === "library") throw reason.reason;
      throw reason;
    } finally {
      if (job.stage === "ready" && !cleanup) cleanup = clear(job.ticket);
      if (cleanup && !await cleanup) startup = undefined;
      active = undefined;
      finish();
    }
  }

  return { start, submit, cancelPlacement, cancelUnsent, active: () => waiting.size > 0 || !!active && !active.stopped && !active.retired };
}

export const folderNotice = "Couldn’t update sound folders. Try again.";
export const unreadableNotice = "Can’t read this sound. Try another one.";
export const removedNotice = "This folder is no longer in the list.";
export const workerNotice = "Couldn’t load the sound. Try again.";

function isRefusal(reason: unknown): reason is { kind: string; reason?: unknown; message?: unknown } {
  return !!reason && typeof reason === "object" && "kind" in reason && typeof reason.kind === "string";
}

export function placementProblem(reason: unknown, name = "this sound", swap?: string) {
  const code = isRefusal(reason) ? reason.kind === "library" ? reason.reason : reason.kind : reason;
  if (swap && (code === "refused" || code === "notAdded" || code === "expired" || code === "timeout")) {
    return { code, message: "Couldn’t swap the sound of " + swap + ". Try again." };
  }
  if (isRefusal(reason)) {
    if (reason.kind === "library") reason = reason.reason;
    else if ((reason.kind === "tooLong" || reason.kind === "refused") &&
      typeof reason.message === "string" && reason.message.trim()) return { code: reason.kind, message: reason.message };
    else reason = reason.kind;
  }
  switch (reason) {
    case "cancelled": return { code: reason, message: "" };
    case "online": return { code: reason, message: "Only in the cloud. Download it first." };
    case "missing": return { code: reason, message: missingFolder };
    case "gone": return { code: reason, message: "That sound is no longer there." };
    case "busy": return { code: reason, message: "Grooviq is still loading other sounds. Try again in a moment." };
    case "driveUnresponsive": return { code: reason, message: "A drive with your sounds isn’t answering." };
    case "expired":
    case "timeout": return { code: reason, message: "That took too long. Try again." };
    case "memoryFull": return { code: reason, message: "Not enough memory. Let exports finish or remove unused sounds." };
    case "unreadable": return { code: reason, message: unreadableNotice };
    case "tooLarge": return { code: reason, message: "This sound is too large to load." };
    case "queueFull": return { code: reason, message: "Eight sounds are waiting. Try again when one finishes." };
    case "rackFull": return { code: reason, message: "The rack is full. Remove a channel first." };
    case "patternFull": return { code: reason, message: "This pattern is full. Remove a note first." };
    case "unknownFolder": return { code: reason, message: removedNotice + " Choose another sound." };
    case "stale": return { code: reason, message: "This folder changed. Choose the sound again." };
    case "projectChanged": return { code: reason, message: "The project changed. Place the sound again." };
    case "patternChanged": return { code: reason, message: "The pattern changed. Pick a step again." };
    case "samplerChanged": return { code: reason, message: "That sampler changed. Drop the sound again." };
    case "trackChanged": return { code: reason, message: "That track changed. Drop the sound again." };
    case "workerFailed": return { code: reason, message: workerNotice };
    case "invalidId":
    case "invalidTicket": return { code: reason, message: "Choose the sound again." };
    case "unsettled": return { code: reason, message: "Finish the current edit and try again." };
    case "notAdded": return { code: reason, message: "Couldn’t add " + name + ". Try again." };
    case "uncertain": return { code: reason, message: "Check the project before trying again." };
    default: return { code: "workerFailed", message: workerNotice };
  }
}
