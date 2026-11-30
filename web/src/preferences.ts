import type { TouchpadPreferences } from "./touchpad";
import { element } from "./view/dom";
import type { Notice } from "./view/notice";

export type HapticStrength = "off" | "light" | "medium" | "strong";
export type HapticKind = "tap" | "confirm";

const HAPTIC_DURATIONS: Record<HapticStrength, Record<HapticKind, number>> = {
  off: { tap: 0, confirm: 0 },
  light: { tap: 14, confirm: 22 },
  medium: { tap: 24, confirm: 36 },
  strong: { tap: 36, confirm: 52 },
};

function isHapticStrength(value: string | null): value is HapticStrength {
  return value === "off" || value === "light" || value === "medium" || value === "strong";
}

function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export class Preferences {
  readonly touchpad: TouchpadPreferences = { sensitivity: 1.5, scrollDirection: "natural" };
  haptic: HapticStrength = "light";
  private iosSwitchLabel: HTMLLabelElement | null = null;
  private iosPulseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(notice: Notice, changed: () => void) {
    const sensitivity = element("pointer-sensitivity", HTMLSelectElement);
    const direction = element("scroll-direction", HTMLSelectElement);
    const haptic = element("haptic-strength", HTMLSelectElement);
    try {
      const storedSensitivity = localStorage.getItem("nearby-pointer-sensitivity");
      const storedDirection = localStorage.getItem("nearby-scroll-direction");
      const storedHaptic = localStorage.getItem("nearby-haptic-strength");
      if (storedSensitivity && ["1", "1.5", "2.2"].includes(storedSensitivity)) {
        this.touchpad.sensitivity = Number(storedSensitivity);
      }
      if (storedDirection === "natural" || storedDirection === "traditional") {
        this.touchpad.scrollDirection = storedDirection;
      }
      if (isHapticStrength(storedHaptic)) {
        this.haptic = storedHaptic;
      }
    } catch { /* Preferences remain usable for this page when storage is blocked. */ }
    sensitivity.value = String(this.touchpad.sensitivity);
    direction.value = this.touchpad.scrollDirection;
    haptic.value = this.haptic;
    this.syncHapticAttribute();
    this.initIosHaptics();
    for (const select of [sensitivity, direction, haptic]) {
      select.addEventListener("change", () => {
        changed();
        this.touchpad.sensitivity = Number(sensitivity.value);
        this.touchpad.scrollDirection = direction.value === "traditional" ? "traditional" : "natural";
        this.haptic = isHapticStrength(haptic.value) ? haptic.value : "light";
        this.syncHapticAttribute();
        let storageBlocked = false;
        try {
          localStorage.setItem("nearby-pointer-sensitivity", sensitivity.value);
          localStorage.setItem("nearby-scroll-direction", direction.value);
          localStorage.setItem("nearby-haptic-strength", this.haptic);
        } catch {
          storageBlocked = true;
          notice.show("浏览器禁止本地存储，偏好设置仅在当前页面生效。", "warn");
        }
        if (select === haptic && this.haptic !== "off") {
          if (!this.vibrate("tap", true) && !storageBlocked) {
            notice.show("当前浏览器不支持震动反馈，已保存设置。", "info");
          }
        }
      });
    }
  }

  private syncHapticAttribute(): void {
    document.documentElement.dataset.haptic = this.haptic;
  }

  private initIosHaptics(): void {
    if (typeof navigator.vibrate === "function" || !isIos() || typeof document === "undefined") return;
    const host = document.getElementById("app") || document.body;
    const switchId = "nearby-haptic-switch";
    let switchEl = document.getElementById(switchId) as HTMLInputElement | null;
    if (!switchEl) {
      switchEl = document.createElement("input");
      switchEl.id = switchId;
      switchEl.type = "checkbox";
      switchEl.setAttribute("switch", "");
      switchEl.className = "haptic-switch";
      switchEl.setAttribute("aria-hidden", "true");
      switchEl.tabIndex = -1;
      host.append(switchEl);
    }
    const label = document.createElement("label");
    label.htmlFor = switchId;
    label.className = "haptic-switch";
    label.setAttribute("aria-hidden", "true");
    host.append(label);
    this.iosSwitchLabel = label;

    // Attach lightweight label overlays to non-submit buttons so real iOS taps toggle the native switch
    // via a trusted click (works across iOS 17.4 through iOS 26.5+).
    for (const button of document.querySelectorAll<HTMLButtonElement>('#app button:not([type="submit"])')) {
      if (button.querySelector(":scope > [data-haptic-trigger]")) continue;
      const trigger = document.createElement("label");
      trigger.htmlFor = switchId;
      trigger.setAttribute("data-haptic-trigger", "");
      trigger.setAttribute("aria-hidden", "true");
      button.append(trigger);
    }
  }

  vibrate(kind: HapticKind = "tap", forceIosPulse = false, target?: Element | null): boolean {
    const duration = HAPTIC_DURATIONS[this.haptic][kind];
    if (!duration) return false;
    if (typeof navigator.vibrate === "function") {
      try {
        return navigator.vibrate(duration) !== false;
      } catch {
        return false;
      }
    }
    if (!this.iosSwitchLabel) return false;
    // Buttons with an attached label trigger already produce a native switch tick on click.
    // For light taps on those buttons, let the native label tick once; for hold keys, confirm,
    // stronger levels, or explicit previews, also pulse immediately on press.
    const hasNativeOverlay = Boolean(target?.querySelector(":scope > [data-haptic-trigger]"));
    const pressCaptures = Boolean(target?.matches("[data-key], [data-mouse]"));
    const shouldPulseNow = forceIosPulse || !hasNativeOverlay || pressCaptures
      || this.haptic !== "light" || kind === "confirm";
    if (shouldPulseNow) {
      this.iosSwitchLabel.click();
      if (this.haptic === "strong" && kind === "confirm") {
        if (this.iosPulseTimer !== null) clearTimeout(this.iosPulseTimer);
        this.iosPulseTimer = setTimeout(() => {
          this.iosPulseTimer = null;
          this.iosSwitchLabel?.click();
        }, 55);
      }
    }
    return true;
  }
}
