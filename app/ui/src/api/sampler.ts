import type { SamplerReply, SamplerRequest, SamplerTarget, SamplerView } from "./generated/contract";
import type { ProjectContextValue } from "../project/context";
import { projectView } from "./project";
import { invokeCommand } from "./ipc";

export type { SamplerAction, SamplerReply, SamplerRequest, SamplerResult, SamplerTarget, SamplerView } from "./generated/contract";

export function samplerTarget(view: SamplerView): SamplerTarget {
  return { channel: view.channel, stamp: view.trim.stamp };
}

function checkTarget(target: SamplerTarget) {
  if (!Number.isInteger(target.channel) || target.channel < 0 || target.channel > 0xffffffff || !target.stamp) {
    throw new Error("Invalid sampler target");
  }
}

type Decision = Extract<SamplerRequest, { kind: "apply" | "write" }>;

/** Publish in the same queue as channel additions, before the next edit or save. */
export async function decideSampler(
  request: Decision,
  project: Pick<ProjectContextValue, "stamp" | "runFor" | "acceptedView">,
): Promise<SamplerReply | null> {
  checkTarget(request.target);
  let reply: SamplerReply | null = null;
  await project.runFor(project.stamp(), async () => {
    reply = await invokeCommand("sampler_command", { request });
    if (reply.result.kind === "refused") throw new Error(reply.result.message);
    if (reply.result.kind === "applied") return reply.result.view;
    // Discard and unchanged plans have no new project view.
    return project.acceptedView?.() ?? projectView();
  });
  return reply;
}

export function requestSampler(request: Exclude<SamplerRequest, Decision>): Promise<SamplerReply> {
  if (request.kind === "view") {
    if (!Number.isSafeInteger(request.generation) || request.generation < 0 ||
        !Number.isInteger(request.channel) || request.channel < 0 || request.channel > 0xffffffff) {
      throw new Error("Invalid sampler view");
    }
  } else if ("target" in request) {
    checkTarget(request.target);
  }
  if (request.kind === "preview" && request.sound.kind === "originalKey") {
    const key = request.sound.key;
    if (!Number.isInteger(key) || key < 0 || key > 127) throw new Error("Invalid sampler key");
  }
  return invokeCommand("sampler_command", { request });
}

/** Revoke the ticket even when cancellation races its initial reply. */
export async function analyseSampler(target: SamplerTarget, oneShot: boolean, signal: AbortSignal): Promise<SamplerReply> {
  signal.throwIfAborted();
  const ready = await requestSampler({ kind: "prepareAnalysis", target, oneShot });
  if (ready.result.kind !== "analysisReady") {
    signal.throwIfAborted();
    return ready;
  }
  const ticket = ready.result.ticket;
  const cancel = () => {
    void requestSampler({ kind: "cancelAnalysis", target, ticket }).catch(() => {
      // The window may have disappeared. Native teardown also revokes the ticket.
    });
  };
  if (signal.aborted) {
    cancel();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const reply = await requestSampler({ kind: "analyse", target, ticket });
    signal.throwIfAborted();
    return reply;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
