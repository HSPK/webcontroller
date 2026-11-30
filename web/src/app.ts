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
  changed: () => { refreshControls(); text.refresh(); },
  result: (message) => text.setResult(message),
  report: notice.report,
  preferences: () => preferences.touchpad,
});
const text: TextInput = new TextInput(controller, notice, {
  held: () => input.heldCount > 0,
  releasePointers: () => input.releasePointers(),
  changed: refreshInput,
});
const surface = new InputSurface({
  attach: (node, enabled, cancelled) => input.attachTouchpad(node, enabled, cancelled),
  ready: () => controller.ready,
  enabled: () => controller.ready && !text.sending,
  changed: refreshControls,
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

function refreshControls(): void {
  input.setEnabled(controller.ready && !text.busy);
}

function refreshInput(): void {
  surface.refresh();
  refreshControls();
  text.refresh();
}

function refresh(): void {
  refreshInput();
  modes.setEnabled(controller.ready);
}

document.addEventListener("selectstart", (event) => {
  const node = event.target;
  const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  if (element?.closest("button")) event.preventDefault();
});
let pendingHaptic: { target: Element; kind: "tap" | "confirm"; at: number } | null = null;
document.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const target = event.target instanceof Element ? event.target.closest("#app button:not(:disabled)") : null;
  if (!target) return;
  const kind = target.matches(".primary, .remote-ok, .enter, #release") ? "confirm" : "tap";
  if (!preferences.vibrate(kind, false, target)) {
    pendingHaptic = { target, kind, at: performance.now() };
  } else {
    pendingHaptic = null;
  }
});
document.addEventListener("click", (event) => {
  if (!pendingHaptic) return;
  const pending = pendingHaptic;
  pendingHaptic = null;
  if (performance.now() - pending.at > 450) return;
  const target = event.target instanceof Element ? event.target.closest("#app button:not(:disabled)") : null;
  if (target === pending.target) preferences.vibrate(pending.kind, false, target);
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
