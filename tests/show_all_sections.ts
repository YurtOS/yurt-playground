/**
 * For a scene that drives several of the home page's sections at once (the
 * terminal and the Python cell): every section shown, as without the sidebar's
 * script, with the tabs' panes and the bar's More open. The sidebar and the tabs
 * have their own scene in tests/agent_e2e.ts.
 */
import type { Page } from "playwright";

export async function showAllSections(page: Page): Promise<Page> {
  await page.addInitScript(() => {
    addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = ".views > .view-off, .views > .tab-off { " +
        "position: static; height: auto; overflow: visible; " +
        "visibility: visible; } #more-tools[hidden] { display: flex; }";
      document.head.append(style);
    });
  });
  return page;
}
