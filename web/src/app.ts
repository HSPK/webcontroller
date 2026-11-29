import { Controller } from "./transport";
import { InputControls } from "./input";
import { TextInput } from "./text";
import { Pairing } from "./pairing";
import type { Platform } from "./protocol";
import { renderKeyboard } from "./keyboard/render";
import { Notice } from "./view/notice";
import { Modes } from "./view/modes";
import { ConnectionView } from "./view/connection";
import { bindViewport } from "./view/viewport";
import { InputSurface } from "./view/input-surface";
import { Preferences } from "./preferences";

bindViewport();
const notice = new Notice();
const controller = new Controller();
const keyboard = renderKeyboard();
let platform: Platform = "macos";
const preferences = new Preferences(notice, () => input.releasePointers());

const input: InputControls = new InputControls(controller, {
  enabled: () => controller.ready && !text.busy,
  platform: () => platform,
  changed: refresh,
  result: (message) => text.setResult(message),
  report: notice.report,
  preferences: () => preferences.touchpad,
});
const text: TextInput = new TextInput(controller, notice, {
  held: () => input.heldCount > 0,
  heldLabels: () => input.heldLabels,
  releasePointers: () => input.releasePointers(),
  changed: refresh,
});
const surface = new InputSurface({
  attach: (node, enabled, cancelled) => input.attachTouchpad(node, enabled, cancelled),
  ready: () => controller.ready,
  enabled: () => controller.ready && !text.sending,
  changed: refresh,
  waiting: () => text.pointerWaiting(),
});
const modes = new Modes(keyboard, () => input.releasePointers(), () => controller.ready,
  (mode) => { if (mode !== "input") surface.reset(); });
const pairing = new Pairing(controller, notice);
new ConnectionView(controller, notice, {
  paired: () => pairing.paired,
  storageAvailable: () => pairing.storageAvailable,
  clearHeld: () => { surface.reset(true); input.clearHeld(); },
  releasePointers: () => input.releasePointers(),
  changed: refresh,
  platform: (name) => { if (name === "macos" || name === "windows") platform = name; },
});

function refresh(): void {
  surface.refresh();
  input.setEnabled(controller.ready && !text.busy);
  text.refresh();
  modes.setEnabled(controller.ready);
}

document.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const target = event.target instanceof Element ? event.target.closest("#app button:not(:disabled)") : null;
  if (!target) return;
  preferences.vibrate(target.matches(".primary, .remote-ok, .enter, #release") ? "confirm" : "tap");
});
document.addEventListener("visibilitychange", () => { if (document.hidden) controller.suspend(); });
window.addEventListener("pagehide", () => controller.suspend());
window.addEventListener("blur", () => {
  surface.reset(true);
  input.clearHeld();
  if (controller.ready) input.execute("release");
});
pairing.start();
refresh();
