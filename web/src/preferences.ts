import type { TouchpadPreferences } from "./touchpad";
import { element } from "./view/dom";
import type { Notice } from "./view/notice";

export type HapticStrength = "off" | "light" | "medium" | "strong";
export type HapticKind = "tap" | "confirm";

const HAPTIC_DURATIONS: Record<HapticStrength, Record<HapticKind, number>> = {
  off: { tap: 0, confirm: 0 },
  light: { tap: 10, confirm: 18 },
  medium: { tap: 20, confirm: 32 },
  strong: { tap: 36, confirm: 52 },
};

function isHapticStrength(value: string | null): value is HapticStrength {
  return value === "off" || value === "light" || value === "medium" || value === "strong";
}

export class Preferences {
  readonly touchpad: TouchpadPreferences = { sensitivity: 1.5, scrollDirection: "natural" };
  haptic: HapticStrength = "light";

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
    for (const select of [sensitivity, direction, haptic]) {
      select.addEventListener("change", () => {
        changed();
        this.touchpad.sensitivity = Number(sensitivity.value);
        this.touchpad.scrollDirection = direction.value === "traditional" ? "traditional" : "natural";
        this.haptic = isHapticStrength(haptic.value) ? haptic.value : "light";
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
          if (!this.vibrate("tap") && !storageBlocked) {
            notice.show("当前浏览器不支持震动反馈，已保存设置。", "info");
          }
        }
      });
    }
  }

  vibrate(kind: HapticKind = "tap"): boolean {
    const duration = HAPTIC_DURATIONS[this.haptic][kind];
    if (!duration || typeof navigator.vibrate !== "function") return false;
    try {
      navigator.vibrate(duration);
      return true;
    } catch {
      return false;
    }
  }
}
