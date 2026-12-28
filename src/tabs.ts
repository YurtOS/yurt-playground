/**
 * The home page's two tabs over one machine: the terminal and the Python
 * cell. Like a section of the sidebar (src/sidebar.ts), the one not shown
 * keeps its width and has no height, so the shell sees no resize. Without
 * this script both simply show.
 */
export function mountTabs(): void {
  const tabs = [
    ...document.querySelectorAll<HTMLButtonElement>("#tabs [role=tab]"),
  ];
  const panel = (tab: HTMLButtonElement) =>
    document.getElementById(tab.getAttribute("aria-controls")!)!;
  const show = (chosen: HTMLButtonElement) => {
    for (const tab of tabs) {
      const current = tab === chosen;
      tab.setAttribute("aria-selected", String(current));
      tab.tabIndex = current ? 0 : -1;
      panel(tab).classList.toggle("tab-off", !current);
    }
  };
  for (const [at, tab] of tabs.entries()) {
    panel(tab).setAttribute("role", "tabpanel");
    panel(tab).setAttribute("aria-labelledby", tab.id);
    tab.addEventListener("click", () => show(tab));
    tab.addEventListener("keydown", (event) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
      if (step === undefined) return;
      event.preventDefault();
      const next = tabs[(at + step + tabs.length) % tabs.length];
      show(next);
      next.focus();
    });
  }
  show(tabs[0]);
}
