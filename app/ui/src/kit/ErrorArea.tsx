import { createPortal } from "react-dom";
import { Component, createRef, type ReactNode } from "react";
import { AreaRecovery, repeatFailure } from "./areaRecovery";
import "./errorArea.css";

type Props = {
  name: string; children: ReactNode;
  resetKey?: string | number;
  inline?: boolean;
  onFailure?: () => void; onRetry?: () => void;
  actions?: ReactNode;
  fallback?: ReactNode;
};

export class ErrorArea extends Component<Props> {
  static contextType = AreaRecovery;
  declare context: () => void;
  state = { failed: false, repeated: false };
  private last = -Infinity;
  private button = createRef<HTMLButtonElement>();

  static getDerivedStateFromError(error: unknown) {
    if (import.meta.env.DEV || import.meta.env.MODE === "test") throw error;
    return { failed: true };
  }

  componentDidCatch() {
    // Exception messages and component stacks can contain project or sample paths.
    console.error("Could not display " + this.props.name);
    const now = performance.now();
    this.setState({ repeated: repeatFailure(this.last, now) });
    this.last = now;
    this.context();
    this.props.onFailure?.();
    if (!document.activeElement || document.activeElement === document.body) {
      this.button.current?.focus({ preventScroll: true });
    }
  }

  componentDidUpdate(previous: Props, before: typeof this.state) {
    if (this.props.resetKey !== undefined && previous.resetKey !== this.props.resetKey) {
      if (previous.resetKey !== undefined) this.last = -Infinity;
      if (before.failed && this.state.failed) this.setState({ failed: false });
    }
    if (before.failed && !this.state.failed && document.activeElement === document.body) {
      document.querySelector<HTMLElement>('.transport-btn[aria-label="Stop"]')?.focus();
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { name, inline, actions, fallback, onRetry } = this.props;
    if (fallback) return fallback;
    const message = <div role="alert" className="area-error">
      <span>{name} stopped working.{this.state.repeated && " Save and restart Grooviq if this keeps happening."}</span>
      <button ref={this.button} type="button" className="btn" onClick={() => {
        // Reopen a cancelled dialog only after its old failure has cleared.
        this.setState({ failed: false }, onRetry);
      }}>Show it again</button>
      {actions}
    </div>;
    return inline ? message : createPortal(message, document.getElementById("area-errors")!);
  }
}
