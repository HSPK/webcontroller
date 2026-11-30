import { Touchpad } from "./touchpad";
import type { TouchpadPreferences } from "./touchpad";
import type { CommandKind, CommandValues, EmptyKind, Platform, PointerKind } from "./protocol";
import { IntentionalCloseError } from "./transport";
import type { Ack, Controller } from "./transport";
import { errorMessage } from "./errors";
import { buttons, element, setDisabled, setText } from "./view/dom";

interface Options {
  enabled: () => boolean;
  platform: () => Platform;
  changed: () => void;
  result: (message: string) => void;
  report: (error: unknown) => void;
  preferences: () => TouchpadPreferences;
}
interface KeyPointer { key: number; button: HTMLButtonElement }
interface MousePointer { mouse: number; button: HTMLButtonElement }

export class InputControls {
  private readonly held = new Set<number>();
  private readonly mouseHeld = new Set<number>();
  private readonly pointers = new Map<number, KeyPointer>();
  private readonly mousePointers = new Map<number, MousePointer>();
  private readonly touchpads: Touchpad[] = [];
  private readonly lastActive: boolean[] = [];
  private lastEnabled?: boolean;
  private lastReady?: boolean;
  private lastHeldCount = -1;
  private lastHeldTitle = "";
  private lastHeldPlatform = "";
  private readonly allButtons = buttons("[data-key], [data-tap-key], [data-key-layer], [data-shortcut], [data-modifier], [data-mouse], [data-mouse-click]");
  private readonly mouseButtons = buttons("[data-mouse]");
  private readonly modifierButtons = buttons("[data-modifier]");
  private readonly release = element("release", HTMLButtonElement);
  private readonly releaseCount = element("release-count", HTMLElement);
  private readonly platformSelect = element("platform", HTMLSelectElement);

  constructor(private readonly controller: Controller, private readonly options: Options) {
    buttons("[data-key]").forEach((button) => this.bindKey(button));
    this.modifierButtons.forEach((button) => this.bindModifier(button));
    buttons("[data-tap-key]").forEach((button) => {
      const activate = () => {
        if (this.controller.ready && !button.disabled) this.sendChord([Number(button.dataset.tapKey)]);
      };
      button.addEventListener("contextmenu", (event) => event.preventDefault());
      button.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || button.disabled) return;
        event.preventDefault();
        activate();
      });
      button.addEventListener("click", (event) => { if (event.detail === 0) activate(); });
    });
    buttons("[data-shortcut]").forEach((button) => {
      button.addEventListener("click", () => {
        const target = this.targetPlatform;
        const modifier = target === "macos" ? 227 : 224;
        const kind = button.dataset.shortcut;
        const keys: Partial<Record<string, number>> = { copy: 6, paste: 25, undo: 29, select: 4, redo: target === "macos" ? 29 : 28 };
        const key = kind ? keys[kind] : undefined;
        if (key === undefined) {
          options.report(new Error("不支持的快捷键"));
          return;
        }
        this.sendChord(kind === "redo" && target === "macos" ? [modifier, 225, key] : [modifier, key]);
      });
    });
    for (const id of ["touchpad", "keyboard-touchpad"]) {
      this.attachTouchpad(element(id, HTMLElement));
    }
    this.mouseButtons.forEach((button) => this.bindMouse(button));
    element("mouse-double", HTMLButtonElement).addEventListener("click", () => {
      if (!this.mouseHeld.size) this.sendPointer("click", [1, 2]).catch(this.report);
    });
    const releaseAll = () => {
      this.touchpads.forEach((pad) => pad.cancel(true));
      this.clearHeld();
      options.result("已请求释放所有按键");
      this.execute("release");
    };
    this.release.addEventListener("click", releaseAll);
  }

  get heldCount(): number { return this.held.size + this.mouseHeld.size; }
  private get targetPlatform(): string {
    const selected = this.platformSelect.value;
    return selected === "auto" ? this.options.platform() : selected;
  }
  get heldLabels(): string[] {
    const mac = this.targetPlatform === "macos";
    const modifiers: Record<number, string> = {
      224: "Ctrl", 225: "⇧", 226: mac ? "⌥" : "Alt", 227: mac ? "⌘" : "Win",
      228: "右 Ctrl", 229: "右 ⇧", 230: mac ? "右 ⌥" : "右 Alt", 231: mac ? "右 ⌘" : "右 Win",
    };
    return [...this.held].map((key) => modifiers[key] || "按键")
      .concat([...this.mouseHeld].map(() => "鼠标键"));
  }

  attachTouchpad(node: HTMLElement, enabled = this.options.enabled, cancelled?: () => void): Touchpad {
    const pad = new Touchpad(node, {
      send: (kind, value) => this.sendPointer(kind, value),
      enabled,
      held: () => this.mouseHeld.size > 0,
      error: (error) => {
        if (error instanceof IntentionalCloseError) return;
        this.controller.close(errorMessage(error));
        this.report(error);
      },
      cancelled,
      preferences: this.options.preferences,
    });
    this.touchpads.push(pad);
    return pad;
  }

  setEnabled(enabled: boolean): void {
    if (enabled !== this.lastEnabled) {
      this.lastEnabled = enabled;
      this.allButtons.forEach((button) => setDisabled(button, !enabled));
    }
    const ready = this.controller.ready;
    if (ready !== this.lastReady) {
      this.lastReady = ready;
      setDisabled(this.release, !ready);
    }
    const count = this.heldCount;
    const platform = count ? this.targetPlatform : "";
    if (count !== this.lastHeldCount || platform !== this.lastHeldPlatform) {
      const title = count ? `已按住 ${this.heldLabels.join(" + ")}，点击释放` : "释放所有按键";
      if (title !== this.lastHeldTitle) this.release.title = this.lastHeldTitle = title;
      this.lastHeldPlatform = platform;
    }
    if (count !== this.lastHeldCount) {
      this.lastHeldCount = count;
      setText(this.releaseCount, count ? String(count) : "");
      this.releaseCount.hidden = count === 0;
      this.release.classList.toggle("holding", count > 0);
      this.release.setAttribute("aria-label", count ? `释放所有按键（已按住 ${count} 个）` : "释放所有按键");
    }
    for (let i = 0; i < this.touchpads.length; i++) {
      const pad = this.touchpads[i];
      const active = pad.enabled();
      if (!active) pad.stopInertia();
      if (active !== this.lastActive[i]) {
        this.lastActive[i] = active;
        pad.element.setAttribute("aria-disabled", String(!active));
      }
    }
  }

  clearHeld(): void {
    this.touchpads.forEach((pad) => pad.cancel(false));
    this.pointers.clear();
    this.held.clear();
    this.mouseHeld.clear();
    this.mousePointers.clear();
    for (const button of this.allButtons) {
      if (!button.classList.contains("pressed")) continue;
      button.classList.remove("pressed");
      if (button.hasAttribute("aria-pressed")) button.setAttribute("aria-pressed", "false");
    }
    this.options.changed();
  }

  releasePointers(): void {
    this.touchpads.forEach((pad) => pad.cancel(true));
    for (const { mouse, button } of this.mousePointers.values()) {
      this.mouseHeld.delete(mouse);
      if (this.controller.ready) this.execute("mouse-up", mouse);
      button.classList.remove("pressed");
    }
    this.mousePointers.clear();
    for (const { key, button } of this.pointers.values()) {
      this.held.delete(key);
      if (this.controller.ready) this.execute("up", key);
      button.classList.remove("pressed");
    }
    this.pointers.clear();
    this.options.changed();
  }

  execute<K extends CommandKind>(kind: K, value: CommandValues[K]): Promise<Ack | void>;
  execute(kind: EmptyKind): Promise<Ack | void>;
  execute(kind: CommandKind, value?: CommandValues[CommandKind]): Promise<Ack | void> {
    return this.controller.send(kind, value).catch(this.report);
  }

  private report = (error: unknown): void => {
    if (!(error instanceof IntentionalCloseError) && this.controller.ready) this.options.report(error);
  };

  private sendChord(keys: readonly number[]): void {
    if (this.heldCount) {
      this.options.report(new Error("请先释放所有按键，再使用此操作。"));
      return;
    }
    this.execute("chord", keys);
  }

  private sendPointer<K extends PointerKind>(kind: K, value: CommandValues[K]): Promise<Ack> {
    if (kind === "mouse-down" || kind === "mouse-up" || kind === "click") {
      this.touchpads.forEach((pad) => pad.flush());
    }
    if (kind === "mouse-down" || kind === "mouse-up") {
      if (typeof value !== "number") return Promise.reject(new Error("无效的鼠标按键"));
      const sent = this.controller.send(kind, value);
      if (!this.controller.ready) return sent;
      if (kind === "mouse-down") this.mouseHeld.add(value);
      else this.mouseHeld.delete(value);
      this.mouseButtons.forEach((button) => {
        button.classList.toggle("pressed", this.mouseHeld.has(Number(button.dataset.mouse)));
      });
      this.options.changed();
      return sent;
    }
    return this.controller.send(kind, value);
  }

  private bindKey(button: HTMLButtonElement): void {
    const key = Number(button.dataset.key);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("pointerdown", (event) => {
      if (!this.controller.ready || button.disabled || event.button !== 0 || this.held.has(key)) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      this.pointers.set(event.pointerId, { key, button });
      this.held.add(key);
      this.execute("down", key);
      button.classList.toggle("pressed", this.held.has(key));
      this.options.changed();
    });
    const release = (event: PointerEvent) => {
      const pointer = this.pointers.get(event.pointerId);
      if (!pointer) return;
      this.pointers.delete(event.pointerId);
      this.held.delete(pointer.key);
      if (this.controller.ready) this.execute("up", pointer.key);
      pointer.button.classList.remove("pressed");
      this.options.changed();
    };
    for (const kind of ["pointerup", "pointercancel", "lostpointercapture"] as const) button.addEventListener(kind, release);
    button.addEventListener("click", (event) => {
      if (event.detail === 0 && this.controller.ready && !button.disabled) {
        this.execute("down", key);
        this.execute("up", key);
      }
    });
  }

  private bindModifier(button: HTMLButtonElement): void {
    const key = Number(button.dataset.modifier);
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => {
      if (!this.controller.ready) return;
      const down = !this.held.has(key);
      if (down) this.held.add(key);
      else this.held.delete(key);
      for (const target of this.modifierButtons) {
        if (Number(target.dataset.modifier) !== key) continue;
        target.classList.toggle("pressed", down);
        target.setAttribute("aria-pressed", String(down));
      }
      this.execute(down ? "down" : "up", key);
      this.options.changed();
    });
  }

  private bindMouse(button: HTMLButtonElement): void {
    const mouse = Number(button.dataset.mouse);
    button.addEventListener("contextmenu", (event) => event.preventDefault());
    button.addEventListener("pointerdown", (event) => {
      if (!this.controller.ready || button.disabled || event.button !== 0 || this.mouseHeld.has(mouse)) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      this.mousePointers.set(event.pointerId, { mouse, button });
      this.sendPointer("mouse-down", mouse).catch(this.report);
    });
    const release = (event: PointerEvent) => {
      if (!this.mousePointers.delete(event.pointerId)) return;
      if (this.controller.ready) this.sendPointer("mouse-up", mouse).catch(this.report);
    };
    for (const kind of ["pointerup", "pointercancel", "lostpointercapture"] as const) button.addEventListener(kind, release);
    button.addEventListener("click", (event) => {
      if (event.detail === 0 && !button.disabled && !this.mouseHeld.size) {
        this.sendPointer("click", [mouse, 1]).catch(this.report);
      }
    });
  }
}
