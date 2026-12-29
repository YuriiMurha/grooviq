import type { SamplerReply, SamplerRequest, SamplerView } from "../../api/sampler";

export type SamplerState = { identity: string; order: number; view: SamplerView | null };
type Completion = {
  identity: string;
  kind: SamplerRequest["kind"] | "edit";
  issued: number;
  received: number;
  answer: Pick<SamplerReply, "state"> | "failed";
};

/** A read can describe the old trim until an edit returns. At that point
 * the accepted edit supersedes every read issued before its reply. */
export function nextSamplerState(previous: SamplerState | null, current: string,
  { identity, kind, issued, received, answer }: Completion): SamplerState | null {
  if (identity !== current) return previous;
  const view = answer === "failed" ? null : answer.state;
  if (!view && kind !== "view") return previous;
  const order = kind === "edit" || kind === "apply" ? received : issued;
  return previous && previous.order > order ? previous : { identity, order, view };
}
