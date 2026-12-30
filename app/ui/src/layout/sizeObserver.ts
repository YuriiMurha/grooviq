/** A ResizeObserver that reports in a separate task after the resize delivery.
 *
 * An open menu that follows its button renders at once inside the browser's own report, and that
 * render can take waiting updates of the workspace with it. Elements that were already reported then
 * change size again, and the browser logs an undelivered notification. So no update may wait there.
 * The next animation frame would be too late: the step grid clears with its size and draws a frame
 * after it. */
export function sizeObserver(run: () => void) {
  let task = 0;
  const observer = new ResizeObserver(() => {
    task ||= window.setTimeout(() => { task = 0; run(); });
  });
  return {
    observe: (element: Element) => observer.observe(element),
    unobserve: (element: Element) => observer.unobserve(element),
    disconnect() { clearTimeout(task); observer.disconnect(); },
  };
}
