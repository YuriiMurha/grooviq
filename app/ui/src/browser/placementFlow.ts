import type { ProjectStamp } from "../project/context";
import { finishAdjustments } from "../project/pending";
import type { PlacementPort } from "./host";
import { validDestination } from "./placement";

type Submission = Parameters<PlacementPort["submit"]>[0];

// Capture the exact native revision string. Labels and the UI replacement
// count never cross into the file reader.
export function placementRequest({ project, destination, sound }: Submission) {
  const { generation } = project;
  if (!validDestination(destination, generation)) throw "projectChanged";
  const source = { generation, root: sound.root, revision: sound.revision, id: sound.id };
  switch (destination.kind) {
    case "append": return { ...source, destination: { kind: "append" as const } };
    case "hit": return { ...source, destination: { kind: "hit" as const, pattern: destination.pattern.patternId, step: destination.step } };
    case "clip": return { ...source, destination: { kind: "clip" as const, track: destination.track, startTick: destination.startTick } };
  }
}

export function sameProject(current: ProjectStamp | null, origin: ProjectStamp) {
  return current?.generation === origin.generation && current.replacements === origin.replacements;
}

export function completionNotice(added: string, escaped: boolean) {
  return escaped ? added + ". Escape arrived too late." : added;
}

export type PlacementCommands<Reply> = {
  prepare: (request: ReturnType<typeof placementRequest>) => Promise<number>;
  commit: (ticket: number) => Promise<Reply>;
  clear: (ticket?: number) => Promise<unknown>;
};

export type PlacementSession<Reply> = {
  current: PlacementPort["current"];
  settle: () => Promise<boolean>;
  // The host supplies the existing open-editor barrier and project queue.
  ordered: (edit: () => Promise<void>) => Promise<void>;
  publish: (reply: Reply, origin: ProjectStamp, escapeAfterSend: boolean) => void;
  recover: (origin: ProjectStamp) => Promise<void>;
};

type Active = {
  stage: "starting" | "preparing" | "ready" | "sent";
  ticket?: number;
  cancelled: boolean;
  escapeAfterSend: boolean;
  clearing?: Promise<boolean>;
};

export function placementFlow<Reply>(commands: PlacementCommands<Reply>, session: PlacementSession<Reply>) {
  let startup: Promise<boolean> | undefined;
  let active: Active | undefined;

  // Share this instance for the lifetime of the page, including panel remounts.
  async function clear(ticket?: number) {
    try { await commands.clear(ticket); return true; }
    catch { return false; }
  }

  function start() {
    return startup ??= clear();
  }

  function cancelPlacement(teardown = false) {
    const job = active;
    if (!job) return false;
    if (job.stage === "sent") {
      if (!teardown) job.escapeAfterSend = true;
      return true;
    }
    if (!job.cancelled) {
      job.cancelled = true;
      if (job.stage !== "starting") {
        job.clearing = clear(job.ticket);
        job.ticket = undefined;
      }
    }
    return true;
  }

  async function submit(input: Submission) {
    if (active) throw "busy";
    const origin = { ...input.project };
    const request = placementRequest(input);
    const job: Active = { stage: "starting", cancelled: false, escapeAfterSend: false };
    active = job;
    function check() {
      if (job.cancelled || !sameProject(session.current(), origin)) throw "cancelled";
    }
    try {
      check();
      if (!await start()) {
        startup = undefined;
        throw "workerFailed";
      }
      check();
      job.stage = "preparing";
      const ticket = await commands.prepare(request);
      if (!Number.isSafeInteger(ticket) || ticket <= 0 || ticket > 0xffffffff) throw "invalidTicket";
      job.ticket = ticket;
      job.stage = "ready";
      check();
      finishAdjustments();
      if (!await session.settle()) throw "unsettled";
      check();
      let published = false;
      await session.ordered(async () => {
        check();
        if (active !== job || job.stage !== "ready") throw "cancelled";
        job.stage = "sent";
        job.ticket = undefined;
        let reply: Reply;
        try {
          reply = await commands.commit(ticket);
        } catch (reason) {
          check();
          if (isRefusal(reason)) throw reason;
          // The edit may already exist. Read it back, never send it twice.
          await session.recover(origin).catch(() => undefined);
          throw "uncertain";
        }
        check();
        session.publish(reply, origin, job.escapeAfterSend);
        published = true;
      });
      check();
      if (!published) throw "unsettled";
    } catch (reason) {
      check();
      if (isRefusal(reason) && reason.kind === "library") throw reason.reason;
      throw reason;
    } finally {
      // A late ticket may have been issued after the untargeted Escape clear.
      // Wait for that clear before allowing a successor to start.
      if (job.clearing && !await job.clearing) startup = undefined;
      if (job.ticket !== undefined && !await clear(job.ticket)) startup = undefined;
      active = undefined;
    }
  }

  return { start, submit, cancelPlacement };
}

function isRefusal(reason: unknown): reason is { kind: string; reason?: unknown; message?: unknown } {
  return !!reason && typeof reason === "object" && "kind" in reason && typeof reason.kind === "string";
}

export function placementProblem(reason: unknown) {
  if (isRefusal(reason)) {
    if (reason.kind === "library") reason = reason.reason;
    else if ((reason.kind === "tooLong" || reason.kind === "refused") &&
      typeof reason.message === "string" && reason.message.trim()) return { code: reason.kind, message: reason.message };
    else reason = reason.kind;
  }
  switch (reason) {
    case "cancelled": return { code: reason, message: "" };
    case "online": return { code: reason, message: "Only in the cloud. Download it first." };
    case "missing": return { code: reason, message: "Reconnect the drive and refresh the folder." };
    case "gone": return { code: reason, message: "That sound is no longer there." };
    case "busy": return { code: reason, message: "Grooviq is still loading other sounds. Try again in a moment." };
    case "driveUnresponsive": return { code: reason, message: "A drive with your sounds isn't answering." };
    case "expired":
    case "timeout": return { code: reason, message: "That took too long. Try again." };
    case "memoryFull": return { code: reason, message: "Not enough memory. Let exports finish or remove unused sounds." };
    case "unreadable": return { code: reason, message: "This file can’t be read. Try another sound." };
    case "tooLarge": return { code: reason, message: "This sound is too large to load." };
    case "queueFull": return { code: reason, message: "Eight sounds are waiting. Try again when one finishes." };
    case "rackFull": return { code: reason, message: "The rack is full. Remove a channel first." };
    case "patternFull": return { code: reason, message: "This pattern is full. Remove a note first." };
    case "unknownFolder":
    case "stale": return { code: reason, message: "This folder changed. Choose the sound again." };
    case "projectChanged": return { code: reason, message: "The project changed. Place the sound again." };
    case "patternChanged": return { code: reason, message: "The pattern changed. Pick a step again." };
    case "trackChanged": return { code: reason, message: "That track changed. Drop the sound again." };
    case "workerFailed": return { code: reason, message: "Couldn’t load the sound. Try again." };
    case "invalidId":
    case "invalidTicket": return { code: reason, message: "Choose the sound again." };
    case "unsettled": return { code: reason, message: "Finish the current edit and try again." };
    case "uncertain": return { code: reason, message: "Check the project before trying again." };
    default: return { code: "workerFailed", message: "Couldn’t add this sound. Try again." };
  }
}
