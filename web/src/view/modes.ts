import type { KeyboardElements } from "../keyboard/render";
import { buttons, element, setDisabled } from "./dom";

export class Modes {
  private lastEnabled?: boolean;
  private readonly tabs = buttons("button[data-mode]");
  private readonly panels = [...document.querySelectorAll<HTMLElement>("[data-panel]")];

  constructor(keyboard: KeyboardElements, releasePointers: () => void, ready: () => boolean,
    changed: (mode: string | undefined) => void = () => {}) {
    const text = element("text", HTMLTextAreaElement);
    this.tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        releasePointers();
        changed(tab.dataset.mode);
        element("controls", HTMLElement).dataset.mode = tab.dataset.mode;
        if (tab.dataset.mode !== "input") text.blur();
        for (const target of this.tabs) {
          const active = target === tab;
          target.setAttribute("aria-selected", String(active));
          target.tabIndex = active ? 0 : -1;
        }
        tab.scrollIntoView?.({ inline: "nearest", block: "nearest" });
        this.panels.forEach((panel) => { panel.hidden = panel.dataset.panel !== tab.dataset.mode; });
        if (tab.dataset.mode === "input" && ready()) text.focus({ preventScroll: true });
      });
      tab.addEventListener("keydown", (event) => {
        const index = this.tabs.indexOf(tab);
        let next: number;
        if (event.key === "ArrowRight") next = (index + 1) % this.tabs.length;
        else if (event.key === "ArrowLeft") next = (index + this.tabs.length - 1) % this.tabs.length;
        else if (event.key === "Home") next = 0;
        else if (event.key === "End") next = this.tabs.length - 1;
        else return;
        event.preventDefault();
        this.tabs[next].click();
        this.tabs[next].focus();
      });
    });
    const pages = [...keyboard.mobile.querySelectorAll<HTMLElement>("[data-mobile-layer]")];
    const fn = keyboard.tools.querySelector<HTMLButtonElement>('[data-key-layer="functions"]');
    if (!fn) throw new Error("Missing function-layer button");
    keyboard.mobile.querySelectorAll<HTMLButtonElement>("[data-key-layer]").forEach((button) => {
      button.addEventListener("click", () => {
        releasePointers();
        const target = button.dataset.keyLayer;
        const layer = target === "functions" && keyboard.mobile.dataset.layer === target ? "letters" : target;
        keyboard.mobile.dataset.layer = layer;
        pages.forEach((page) => { page.hidden = page.dataset.mobileLayer !== layer; });
        fn.setAttribute("aria-pressed", String(layer === "functions"));
      });
    });
    window.matchMedia("(orientation: landscape) and (min-width: 600px)")
      .addEventListener("change", releasePointers);
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.lastEnabled) return;
    this.lastEnabled = enabled;
    this.tabs.forEach((tab) => setDisabled(tab, !enabled));
  }
}
