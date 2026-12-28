/** Use the window width so opening a side panel never changes the rack density. */
export function isCompactWindow(windowWidth: number): boolean {
  return windowWidth <= 960;
}
