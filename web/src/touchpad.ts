import type { CommandValues, Delta, PointerKind, PointerSender } from "./protocol";

interface Point { x: number; y: number }
interface Contact {
  pointerId: number | string;
  button: number;
  clientX: number;
  clientY: number;
  preventDefault(): void;
}
interface Gesture {
  start: number;
  fingers: number;
  distance: number;
  ending: boolean;
  last: Point;
  suppressed: Delta;
}
export interface TouchpadPreferences {
  sensitivity: number;
  scrollDirection: "natural" | "traditional";
}
interface Options {
  send: PointerSender;
  enabled: () => boolean;
  held: () => boolean;
  error: (error: unknown) => void;
  cancelled?: () => void;
  preferences?: () => TouchpadPreferences;
}
const MOTION_INTERVAL_MS = 4;
const MAX_MOTION_IN_FLIGHT = 2;
const HOLD_MS = 300;

export class Touchpad {
  readonly element: HTMLElement;
  readonly send: PointerSender;
  readonly enabled: () => boolean;
  readonly held: () => boolean;
  readonly error: (error: unknown) => void;
  readonly cancelled: (() => void) | undefined;
  readonly preferences: () => TouchpadPreferences;
  points = new Map<number | string, Point>();
  pending: Delta = [0, 0];
  pendingKind: "move" | "scroll" | null = null;
  flushTimer: ReturnType<typeof setTimeout> | null = null;
  lastSent = -Infinity;
  motionInFlight = 0;
  generation = 0;
  timer: ReturnType<typeof setTimeout> | null = null;
  dragging = false;
  gesture: Gesture | null = null;
  readonly touchEvents: boolean;

  constructor(element: HTMLElement, { send, enabled, held, error, cancelled, preferences }: Options) {
    this.element = element;
    this.send = send;
    this.enabled = enabled;
    this.held = held;
    this.error = error;
    this.cancelled = cancelled;
    this.preferences = preferences || (() => ({ sensitivity: 1.5, scrollDirection: "natural" }));
    this.touchEvents = "ontouchstart" in window;
    element.addEventListener("contextmenu", (event) => event.preventDefault());
    for (const [type, handle] of [["pointerdown", "down"], ["pointermove", "move"], ["pointerup", "up"]] as const) {
      element.addEventListener(type, (event) => {
        if (!this.touchEvents || event.pointerType !== "touch") this[handle](event);
      });
    }
    if (this.touchEvents) {
      for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) {
        element.addEventListener(type, (event) => this.touch(event), { passive: false });
      }
    }
    element.addEventListener("wheel", (event) => {
      if (!this.enabled() || event.ctrlKey) return;
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const direction = this.preferences().scrollDirection === "natural" ? 1 : -1;
      this.queue("scroll", event.deltaX * scale * direction, event.deltaY * scale * direction);
    }, { passive: false });
    for (const kind of ["pointercancel", "lostpointercapture"] as const) {
      element.addEventListener(kind, (event) => {
        if (this.points.has(event.pointerId)) this.cancel(true);
      });
    }
    element.addEventListener("keydown", (event) => {
      if (!this.enabled()) return;
      const deltas: Partial<Record<string, Delta>> = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
      const delta = deltas[event.key];
      if (delta) {
        event.preventDefault();
        this.dispatch("move", delta);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        this.dispatch("click", [1, 1]);
      }
    });
  }

  dispatch<K extends PointerKind>(kind: K, value: CommandValues[K]): void {
    if (!this.enabled()) return;
    const motion = kind === "move" || kind === "scroll";
    const generation = this.generation;
    if (motion) this.motionInFlight++;
    this.send(kind, value).then(
      () => {
        if (motion) {
          this.motionInFlight--;
          this.schedule();
        }
      },
      (error) => {
        if (motion) this.motionInFlight--;
        // A cancelled gesture must not tear down a newer session; transport failures are already surfaced there.
        if (generation !== this.generation) return;
        this.cancel(false);
        this.error(error);
      },
    );
  }

  center(): Point {
    let x = 0;
    let y = 0;
    for (const point of this.points.values()) {
      x += point.x;
      y += point.y;
    }
    return {
      x: x / this.points.size,
      y: y / this.points.size,
    };
  }

  touch(event: TouchEvent): void {
    if (!this.enabled()) return;
    event.preventDefault();
    if (event.type === "touchcancel") {
      this.cancel(true);
      return;
    }
    const contact = (touch: Touch): Contact => ({
      pointerId: `touch:${touch.identifier}`, button: 0,
      clientX: touch.clientX, clientY: touch.clientY,
      preventDefault() {},
    });
    if (event.type === "touchstart") {
      for (const touch of event.changedTouches) this.down(contact(touch), false);
      return;
    }
    if (event.type === "touchend") {
      for (const touch of event.changedTouches) this.up(contact(touch));
      return;
    }
    // Touch Events provide the complete contact set; update it atomically before measuring the centroid.
    for (const touch of event.touches) {
      const id = `touch:${touch.identifier}`;
      const point = this.points.get(id);
      if (point) {
        point.x = touch.clientX;
        point.y = touch.clientY;
      }
    }
    if (this.points.size) this.moved();
  }

  down(event: Contact, capture = true): void {
    if (!this.enabled() || event.button !== 0) return;
    event.preventDefault();
    if (capture && typeof event.pointerId === "number") this.element.setPointerCapture(event.pointerId);
    this.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.points.size === 1) {
      this.flush();
      this.gesture = { start: performance.now(), fingers: 1, distance: 0, ending: false, last: this.center(), suppressed: [0, 0] };
      this.timer = setTimeout(() => {
        if (this.points.size === 1 && this.gesture && this.gesture.distance < 5 && !this.held() && this.enabled()) {
          this.dragging = true;
          this.element.classList.add("dragging");
          this.dispatch("mouse-down", 1);
        }
      }, HOLD_MS);
    } else {
      if (!this.gesture) throw new Error("触控板手势状态无效");
      this.flush();
      this.pending = [0, 0];
      this.pendingKind = null;
      if (this.dragging) {
        this.dispatch("mouse-up", 1);
        this.dragging = false;
        this.element.classList.remove("dragging");
      }
      this.gesture.fingers = Math.max(this.gesture.fingers, this.points.size);
      this.gesture.last = this.center();
      this.gesture.suppressed = [0, 0];
    }
  }

  move(event: Contact): void {
    const point = this.points.get(event.pointerId);
    if (!point || !this.gesture) return;
    event.preventDefault();
    point.x = event.clientX;
    point.y = event.clientY;
    this.moved();
  }

  moved(): void {
    if (!this.gesture) return;
    if (this.gesture.ending || this.gesture.fingers > 2) return;
    const center = this.center();
    let dx = center.x - this.gesture.last.x;
    let dy = center.y - this.gesture.last.y;
    this.gesture.last = center;
    this.gesture.distance += Math.hypot(dx, dy);
    if (this.gesture.distance >= 5 && this.timer !== null) clearTimeout(this.timer);
    if (this.gesture.distance < 5 && !this.dragging) {
      this.gesture.suppressed[0] += dx;
      this.gesture.suppressed[1] += dy;
      return;
    }
    dx += this.gesture.suppressed[0];
    dy += this.gesture.suppressed[1];
    this.gesture.suppressed[0] = 0;
    this.gesture.suppressed[1] = 0;
    const scroll = this.gesture.fingers === 2;
    const preferences = this.preferences();
    const scale = scroll ? preferences.scrollDirection === "natural" ? -1 : 1 : preferences.sensitivity;
    this.queue(scroll ? "scroll" : "move", dx * scale, dy * scale);
  }

  queue(kind: "move" | "scroll", x: number, y: number): void {
    if (this.pendingKind && this.pendingKind !== kind) {
      this.flush();
      this.pending = [0, 0];
    }
    this.pendingKind = kind;
    this.pending[0] += x;
    this.pending[1] += y;
    this.schedule();
  }

  schedule(): void {
    if (!this.enabled() || this.flushTimer !== null || this.motionInFlight >= MAX_MOTION_IN_FLIGHT
        || (Math.abs(this.pending[0]) < 1 && Math.abs(this.pending[1]) < 1)) return;
    const delay = Math.max(0, MOTION_INTERVAL_MS - (performance.now() - this.lastSent));
    if (delay === 0) this.flush(false);
    else this.flushTimer = setTimeout(() => this.flush(false), delay);
  }

  flush(force = true): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pendingKind) return;
    // Button boundaries force the final motion out before the button command, even under backpressure.
    while ((Math.abs(this.pending[0]) >= 1 || Math.abs(this.pending[1]) >= 1)
        && (force || this.motionInFlight < MAX_MOTION_IN_FLIGHT)) {
      const delta: Delta = [
        Math.max(-4096, Math.min(4096, Math.trunc(this.pending[0]))),
        Math.max(-4096, Math.min(4096, Math.trunc(this.pending[1]))),
      ];
      this.pending[0] -= delta[0];
      this.pending[1] -= delta[1];
      this.lastSent = performance.now();
      this.dispatch(this.pendingKind, delta);
      if (!force) break;
    }
    this.schedule();
  }

  up(event: Pick<Contact, "pointerId">): void {
    if (!this.points.has(event.pointerId) || !this.gesture) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.flush();
    this.points.delete(event.pointerId);
    this.gesture.ending = true;
    if (this.points.size) return;
    if (this.dragging) this.dispatch("mouse-up", 1);
    else if (!this.held() && this.gesture.distance < 5
        && (performance.now() - this.gesture.start <= HOLD_MS || this.gesture.fingers === 1)
        && this.gesture.fingers <= 2) {
      this.dispatch("click", [this.gesture.fingers === 2 ? 2 : 1, 1]);
    }
    this.reset();
  }

  cancel(release: boolean): void {
    if (release) this.flush();
    if (release && this.dragging) this.dispatch("mouse-up", 1);
    this.generation++;
    this.reset();
    this.cancelled?.();
  }

  reset(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.points.clear();
    this.gesture = null;
    this.dragging = false;
    this.flushTimer = null;
    this.pending = [0, 0];
    this.pendingKind = null;
    this.element.classList.remove("dragging");
  }
}
