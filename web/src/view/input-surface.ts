import type { Touchpad } from "../touchpad";
import { element, setDisabled } from "./dom";

interface Options {
  attach: (node: HTMLElement, enabled: () => boolean, cancelled: () => void) => Touchpad;
  ready: () => boolean;
  enabled: () => boolean;
  changed: () => void;
  waiting: () => void;
}

export class InputSurface {
  private pointer = false;
  private draining = false;
  private lastReady?: boolean;
  private lastVisible?: boolean;
  private lastPointer?: boolean;
  private readonly editingContacts = new Set<string>();
  private readonly pointerContacts = new Set<string>();
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly surface = element("input-surface", HTMLElement);
  private readonly text = element("text", HTMLTextAreaElement);
  private readonly layer = element("input-touchpad", HTMLElement);
  private readonly panel = element("panel-input", HTMLElement);
  private readonly textOption = element("surface-text", HTMLButtonElement);
  private readonly pointerOption = element("surface-pointer", HTMLButtonElement);
  private readonly badge = element("pointer-badge", HTMLElement);
  private readonly pad: Touchpad;

  constructor(private readonly options: Options) {
    this.pad = options.attach(this.layer, () => options.enabled() && this.active && !this.panel.hidden, () => {
      if (this.pointerContacts.size) this.draining = true;
      this.render();
    });
    this.track(this.text, this.editingContacts, false);
    this.track(this.layer, this.pointerContacts, true);
    this.layer.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    this.layer.addEventListener("wheel", (event) => {
      if (!this.pad.enabled()) event.preventDefault();
    }, { capture: true, passive: false });
    for (const kind of ["pointerdown", "touchstart"] as const) {
      this.layer.addEventListener(kind, () => {
        if (options.ready() && !options.enabled()) {
          this.draining = this.pointerContacts.size > 0;
          options.waiting();
          this.render();
        }
      }, { passive: true });
    }
    const choices = [this.textOption, this.pointerOption];
    choices.forEach((button, index) => {
      for (const kind of ["pointerdown", "mousedown"] as const) {
        button.addEventListener(kind, (event) => event.preventDefault());
      }
      button.addEventListener("click", () => {
        if (options.ready()) this.setPointer(index === 1);
      });
      button.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const target = event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - index;
        choices[target].click();
        choices[target].focus({ preventScroll: true });
      });
    });
    this.render();
  }

  private get active(): boolean {
    return this.pointer && !this.draining && this.editingContacts.size === 0;
  }

  refresh(): void {
    if (!this.options.enabled() && this.pointerContacts.size && !this.draining) this.pad.cancel(false);
    const ready = this.options.ready();
    if (ready !== this.lastReady) {
      this.lastReady = ready;
      setDisabled(this.textOption, !ready);
      setDisabled(this.pointerOption, !ready);
    }
    this.render();
  }

  reset(discardContacts = false): void {
    this.setPointer(false);
    if (discardContacts) {
      this.editingContacts.clear();
      this.pointerContacts.clear();
      this.draining = false;
      if (this.settleTimer !== null) clearTimeout(this.settleTimer);
      this.settleTimer = null;
      this.render();
    }
  }

  private setPointer(pointer: boolean): void {
    if (pointer === this.pointer) return;
    if (!pointer) this.pad.cancel(this.options.ready());
    this.pointer = pointer;
    this.render();
    this.options.changed();
  }

  private render(): void {
    const visible = this.active || (this.draining && this.pointerContacts.size > 0);
    if (visible === this.lastVisible && this.pointer === this.lastPointer) return;
    this.layer.tabIndex = this.pointer && visible ? 0 : -1;
    if (visible !== this.lastVisible) {
      this.lastVisible = visible;
      this.layer.hidden = !visible;
      this.badge.hidden = !visible;
      this.surface.dataset.pointer = String(visible);
    }
    if (this.pointer !== this.lastPointer) {
      this.lastPointer = this.pointer;
      this.textOption.setAttribute("aria-checked", String(!this.pointer));
      this.pointerOption.setAttribute("aria-checked", String(this.pointer));
      this.textOption.tabIndex = this.pointer ? -1 : 0;
      this.pointerOption.tabIndex = this.pointer ? 0 : -1;
    }
  }

  private settle(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    // Keep the original hit target through pointer-up and its compatibility click.
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.pointerContacts.size) this.draining = false;
      this.render();
      this.options.changed();
    }, 0);
  }

  private track(node: HTMLElement, contacts: Set<string>, pointer: boolean): void {
    const nativeTouches = "ontouchstart" in window;
    node.addEventListener("pointerdown", (event) => {
      if (nativeTouches && event.pointerType === "touch") return;
      if (event.button !== 0) return;
      if (pointer) event.preventDefault();
      contacts.add(`pointer:${event.pointerId}`);
    }, { capture: true });
    node.addEventListener("pointermove", (event) => {
      if (pointer) event.preventDefault();
    }, { capture: true });
    const endPointer = (event: PointerEvent) => {
      if (nativeTouches && event.pointerType === "touch") return;
      if (!contacts.delete(`pointer:${event.pointerId}`)) return;
      if (pointer) event.preventDefault();
      this.settle();
    };
    for (const kind of ["pointerup", "pointercancel"] as const) {
      document.addEventListener(kind, endPointer, { capture: true });
    }
    node.addEventListener("lostpointercapture", endPointer, { capture: true });
    if (nativeTouches) {
      node.addEventListener("touchstart", (event) => {
        if (pointer) event.preventDefault();
        for (const touch of event.changedTouches) contacts.add(`touch:${touch.identifier}`);
      }, { capture: true, passive: !pointer });
      node.addEventListener("touchmove", (event) => {
        if (pointer) event.preventDefault();
      }, { capture: true, passive: !pointer });
      for (const kind of ["touchend", "touchcancel"] as const) {
        node.addEventListener(kind, (event) => {
          if (pointer) event.preventDefault();
          for (const touch of event.changedTouches) contacts.delete(`touch:${touch.identifier}`);
          this.settle();
        }, { capture: true, passive: !pointer });
      }
    }
  }
}
