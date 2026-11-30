import type { CommandValues, Delta, PointerKind, PointerSender } from "./protocol";

interface Point { x: number; y: number }
interface Contact {
  pointerId: number;
  timeStamp?: number;
  button: number;
  clientX: number;
  clientY: number;
  target?: EventTarget | null;
  preventDefault(): void;
}
interface Gesture {
  start: number;
  lastMoveTime: number;
  moveCount: number;
  fingers: number;
  distance: number;
  ending: boolean;
  strip: boolean;
  suppressed: Delta;
  speed: number;
  scrollSignX: number;
  scrollSignY: number;
}
interface Inertia {
  vx: number;
  vy: number;
  last: number;
  lastFrame: number;
  next: number;
  blockedAt: number | null;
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
const MIN_MOTION_INTERVAL_MS = 4;
const MAX_MOTION_IN_FLIGHT = 12;
const HOLD_MS = 300;
const TAP_DISTANCE = 4;
const INERTIA_TICK_MS = 16;
const SCROLL_WINDOW_MS = 96;
const SCROLL_IDLE_MS = 80;
const GLIDE_TIME_MS = 175;
const MAX_GLIDE_STALL_MS = 120;
const SPEED_TIME_MS = 18;
const GLIDE_END_SPEED = 0.012;
const DEFAULT_PREFERENCES: TouchpadPreferences = { sensitivity: 1.5, scrollDirection: "natural" };

// Keep contact history in fixed storage. Estimate velocity only once, on release.
class ScrollAxis {
  private readonly time = new Float64Array(32);
  private readonly position = new Float64Array(32);
  private head = 0;
  private count = 0;
  private sign = 0;
  private retreat = 0;
  private progressAt = -Infinity;

  reset(): void { this.count = 0; }

  sample(raw: number, output: number, now: number): void {
    const sign = Math.sign(output);
    this.retreat = Math.max(0, this.retreat - this.sign * sign * Math.abs(raw));
    // Measure rollback from the furthest contact position, not per event: a 1–2px
    // peel is noise, but several small steps in the opposite direction are a turn.
    if (!this.count || this.retreat > 2 || now - this.progressAt >= SCROLL_IDLE_MS) {
      this.count = 1;
      this.sign = sign;
      this.retreat = 0;
      this.position[this.head] = 0;
    } else {
      const position = this.position[this.head] + output;
      if (now > this.time[this.head]) {
        this.head = (this.head + 1) & 31;
        this.count = Math.min(32, this.count + 1);
      }
      this.position[this.head] = position;
    }
    this.time[this.head] = now;
    if (!this.retreat) this.progressAt = now;
  }

  velocity(now: number): number {
    const idle = now - this.progressAt;
    if (this.count < 2 || idle >= SCROLL_IDLE_MS) return 0;
    const cutoff = now - SCROLL_WINDOW_MS;
    let i = this.head, travel = 0, weight = 0, span = 0;
    for (let n = 1; n < this.count && this.time[i] > cutoff; n++) {
      const j = (i - 1) & 31;
      const start = Math.max(cutoff, this.time[j]);
      const dt = this.time[i] - start;
      // Weight by elapsed time, not event count; recent motion gets more say.
      const w = dt * (1 + ((start + this.time[i]) / 2 - cutoff) / SCROLL_WINDOW_MS);
      travel += w * (this.position[i] - this.position[j]) / (this.time[i] - this.time[j]);
      weight += w;
      span += dt;
      i = j;
    }
    if (span < 6 || travel * this.sign <= 0) return 0;
    return travel / weight * Math.min(1, (SCROLL_IDLE_MS - idle) / 50);
  }
}

function pointerGain(speed: number): number {
  if (speed <= 0.16) return 0.58 + (speed / 0.16) * 0.37;
  if (speed <= 0.65) return 0.95 + ((speed - 0.16) / 0.49) * 0.5;
  return Math.min(2.9, 1.45 + ((speed - 0.65) / 1.45) * 1.45);
}

function scrollRamp(speed: number): number {
  if (speed <= 0.25) return 1;
  return Math.min(2.8, 1 + ((speed - 0.25) / 1.25) * 1.8);
}

function smoothSpeed(previous: number, speed: number, dt: number): number {
  return previous ? previous + (speed - previous) * (1 - Math.exp(-dt / SPEED_TIME_MS)) : speed;
}

export class Touchpad {
  readonly element: HTMLElement;
  readonly send: PointerSender;
  readonly enabled: () => boolean;
  readonly held: () => boolean;
  readonly error: (error: unknown) => void;
  readonly cancelled: (() => void) | undefined;
  readonly preferences: () => TouchpadPreferences;
  points = new Map<number, Point>();
  pending: Delta = [0, 0];
  pendingKind: "move" | "scroll" | null = null;
  flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushInterval = 0;
  private lastContactTime = -Infinity;
  lastSent = -Infinity;
  motionInFlight = 0;
  generation = 0;
  timer: ReturnType<typeof setTimeout> | null = null;
  inertiaTimer: ReturnType<typeof setTimeout> | null = null;
  private inertiaFrame: number | null = null;
  private readonly scrollX = new ScrollAxis();
  private readonly scrollY = new ScrollAxis();
  inertia: Inertia | null = null;
  dragging = false;
  gesture: Gesture | null = null;
  scrollStrip: Element | null = null;
  readonly touchEvents: boolean;

  constructor(element: HTMLElement, { send, enabled, held, error, cancelled, preferences }: Options) {
    this.element = element;
    this.send = send;
    this.enabled = enabled;
    this.held = held;
    this.error = error;
    this.cancelled = cancelled;
    this.preferences = preferences || (() => DEFAULT_PREFERENCES);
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
      this.stopInertia();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const direction = this.preferences().scrollDirection === "natural" ? 1 : -1;
      this.queue("scroll", event.deltaX * scale * direction, event.deltaY * scale * direction);
    }, { passive: false });
    for (const kind of ["pointercancel", "lostpointercapture"] as const) {
      element.addEventListener(kind, (event) => {
        if (this.points.has(event.pointerId * 2)) this.cancel(true);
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

  touch(event: TouchEvent): void {
    if (!this.enabled()) return;
    event.preventDefault();
    if (event.type === "touchcancel") {
      this.cancel(true);
      return;
    }
    const now = this.contactTime(event.timeStamp);
    // Odd touch keys and even pointer keys avoid collisions and per-move strings.
    if (event.type !== "touchmove") {
      for (const touch of event.changedTouches) {
        const key = touch.identifier * 2 + 1;
        if (event.type === "touchend") this.lift(key, now);
        else this.press(key, touch.clientX, touch.clientY, now, touch.target || event.target);
      }
      return;
    }
    // Sum contact deltas before moving the centroid; no per-move point allocations.
    let dx = 0, dy = 0;
    for (let i = 0; i < event.changedTouches.length; i++) {
      const touch = event.changedTouches[i];
      const point = this.points.get(touch.identifier * 2 + 1);
      if (point) {
        dx += touch.clientX - point.x;
        dy += touch.clientY - point.y;
        point.x = touch.clientX;
        point.y = touch.clientY;
      }
    }
    if (this.points.size) this.moved(dx / this.points.size, dy / this.points.size, now);
  }

  private contactTime(stamp?: number): number {
    const now = performance.now();
    // Ignore epoch-based, out-of-order, and stale timestamps; never mix clock origins.
    this.lastContactTime = stamp !== undefined && stamp > 0 && stamp >= this.lastContactTime
      && stamp <= now && now - stamp <= 1000 ? stamp : now;
    return this.lastContactTime;
  }

  down(event: Contact, capture = true): void {
    if (!this.enabled() || event.button !== 0) return;
    event.preventDefault();
    if (capture && !this.gesture?.strip) this.element.setPointerCapture(event.pointerId);
    this.press(event.pointerId * 2, event.clientX, event.clientY, this.contactTime(event.timeStamp), event.target);
  }

  private press(key: number, x: number, y: number, now: number, target?: EventTarget | null): void {
    this.stopInertia();
    if (this.gesture?.strip) return;
    this.points.set(key, { x, y });
    this.cancelHold();
    this.scrollX.reset();
    this.scrollY.reset();
    if (this.points.size === 1) {
      this.flush();
      const strip = typeof Element !== "undefined" && target instanceof Element
        ? target.closest(".touchpad-scroll")
        : null;
      this.scrollStrip = strip;
      if (strip) strip.classList.add("scrolling");
      this.gesture = {
        start: now, lastMoveTime: -Infinity, moveCount: 0, fingers: 1, distance: 0, ending: false,
        strip: Boolean(strip), suppressed: [0, 0], speed: 0, scrollSignX: 0, scrollSignY: 0,
      };
      if (!strip) {
        this.timer = setTimeout(() => {
          this.timer = null;
          if (this.points.size === 1 && this.gesture && this.gesture.distance < TAP_DISTANCE && !this.held() && this.enabled()) {
            this.dragging = true;
            this.element.classList.add("dragging");
            this.dispatch("mouse-down", 1);
          }
        }, HOLD_MS);
      }
    } else {
      if (!this.gesture) throw new Error("触控板手势状态无效");
      this.flush();
      this.clearPending();
      if (this.dragging) {
        this.dispatch("mouse-up", 1);
        this.dragging = false;
        this.element.classList.remove("dragging");
      }
      this.gesture.fingers = Math.max(this.gesture.fingers, this.points.size);
      this.gesture.ending = false;
      this.gesture.lastMoveTime = -Infinity;
      this.gesture.moveCount = 0;
      this.gesture.suppressed[0] = this.gesture.suppressed[1] = 0;
      this.gesture.speed = 0;
      this.gesture.scrollSignX = 0;
      this.gesture.scrollSignY = 0;
    }
  }

  move(event: Contact): void {
    const point = this.points.get(event.pointerId * 2);
    if (!point || !this.gesture) return;
    event.preventDefault();
    const dx = event.clientX - point.x;
    const dy = event.clientY - point.y;
    point.x = event.clientX;
    point.y = event.clientY;
    this.moved(dx / this.points.size, dy / this.points.size, this.contactTime(event.timeStamp));
  }

  private moved(dx: number, dy: number, now: number): void {
    if (!this.gesture) return;
    if (this.gesture.ending || this.gesture.fingers > 2) return;
    const rawDt = this.gesture.lastMoveTime >= 0 ? now - this.gesture.lastMoveTime : 0;
    const dt = rawDt > 0 ? Math.max(4, rawDt) : 0;
    if (this.gesture.strip) {
      if (!dy) return;
      this.scroll(this.gesture, 0, dy, now, dt);
      this.gesture.lastMoveTime = now;
      return;
    }
    const step = Math.hypot(dx, dy);
    if (step === 0) return;
    this.gesture.distance += step;
    if (this.timer !== null && this.gesture.distance >= TAP_DISTANCE) this.cancelHold();
    if (this.gesture.distance < TAP_DISTANCE && !this.dragging) {
      this.gesture.suppressed[0] += dx;
      this.gesture.suppressed[1] += dy;
      return;
    }
    this.gesture.moveCount++;
    this.gesture.lastMoveTime = now;
    const suppressedX = this.gesture.suppressed[0];
    const suppressedY = this.gesture.suppressed[1];
    this.gesture.suppressed[0] = 0;
    this.gesture.suppressed[1] = 0;
    const scroll = this.gesture.fingers === 2;
    if (scroll) {
      dx += suppressedX;
      dy += suppressedY;
      // Lock predominantly vertical or horizontal two-finger scrolls to avoid stray drift.
      if (Math.abs(dy) > Math.abs(dx) * 2.2) dx = 0;
      else if (Math.abs(dx) > Math.abs(dy) * 2.2) dy = 0;
      this.scroll(this.gesture, dx, dy, now, dt);
      return;
    }
    const accelerated = this.gesture.moveCount >= 2 && dt > 0;
    if (accelerated) {
      const instantSpeed = step / dt;
      this.gesture.speed = smoothSpeed(this.gesture.speed, instantSpeed, dt);
    }
    const gain = accelerated ? pointerGain(this.gesture.speed) : 1;
    // Release deadzone movement gently so starting a micro-adjustment never jumps past small targets.
    const sensitivity = this.preferences().sensitivity;
    const outX = (dx * gain + suppressedX * Math.min(gain, 0.7)) * sensitivity;
    const outY = (dy * gain + suppressedY * Math.min(gain, 0.7)) * sensitivity;
    this.queue("move", outX, outY);
  }

  private scroll(gesture: Gesture, dx: number, dy: number, now: number, dt: number): void {
    const signX = Math.sign(dx), signY = Math.sign(dy);
    const sameDir = (signX !== 0 && signX === gesture.scrollSignX) || (signY !== 0 && signY === gesture.scrollSignY);
    gesture.scrollSignX = signX;
    gesture.scrollSignY = signY;
    if (!sameDir) gesture.speed = 0;
    else if (dt) {
      const speed = (dx && dy ? Math.hypot(dx, dy) : Math.abs(dx || dy)) / dt;
      gesture.speed = smoothSpeed(gesture.speed, speed, dt);
    }
    const base = gesture.strip ? 1.5 : gesture.speed ? 1.15 : 1;
    const gain = base * scrollRamp(gesture.speed) * (this.preferences().scrollDirection === "natural" ? -1 : 1);
    const sx = dx * gain, sy = dy * gain;
    if (dx) this.scrollX.sample(dx, sx, now);
    if (dy) this.scrollY.sample(dy, sy, now);
    this.queue("scroll", sx, sy);
  }

  queue(kind: "move" | "scroll", x: number, y: number): void {
    if (this.pendingKind && this.pendingKind !== kind) {
      this.flush();
      this.clearPending();
    }
    this.pendingKind = kind;
    this.pending[0] += x;
    this.pending[1] += y;
    this.schedule();
  }

  schedule(): void {
    const inFlight = this.motionInFlight;
    if (!this.enabled() || inFlight >= MAX_MOTION_IN_FLIGHT
        || (Math.abs(this.pending[0]) < 1 && Math.abs(this.pending[1]) < 1)) return;
    const interval = inFlight <= 2 ? MIN_MOTION_INTERVAL_MS : inFlight <= 5 ? 8 : inFlight <= 8 ? 12 : 16;
    if (this.flushTimer !== null) {
      if (this.flushInterval === interval) return;
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const delay = Math.max(0, interval - (performance.now() - this.lastSent));
    if (delay < 1) this.flush(false);
    else {
      this.flushInterval = interval;
      this.flushTimer = setTimeout(this.flushMotion, delay);
    }
  }

  private flushMotion = (): void => this.flush(false);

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

  up(event: Pick<Contact, "pointerId" | "timeStamp">): void {
    this.lift(event.pointerId * 2, this.contactTime(event.timeStamp));
  }

  private lift(key: number, now: number): void {
    if (!this.points.delete(key) || !this.gesture) return;
    this.cancelHold();
    const { strip, fingers, distance, start, ending } = this.gesture;
    if (!ending) {
      this.flush();
      // Scrolling ends at 2→1, not 1→0. The remaining finger neither delays
      // momentum nor becomes a cursor or tap while it peels off the pad.
      if (strip || (fingers === 2 && !this.dragging && distance >= TAP_DISTANCE)) {
        this.startInertia(this.scrollX.velocity(now), this.scrollY.velocity(now), now);
      }
    }
    this.gesture.ending = true;
    if (this.points.size) return;
    if (this.dragging) this.dispatch("mouse-up", 1);
    else if (!strip && !this.held() && distance < TAP_DISTANCE
        && (now - start <= HOLD_MS || fingers === 1)
        && fingers <= 2) {
      this.dispatch("click", [fingers === 2 ? 2 : 1, 1]);
    }
    this.clearContacts();
    if (!this.inertia) this.clearPending();
  }

  private startInertia(vx: number, vy: number, now: number): void {
    const speed = Math.hypot(vx, vy);
    if (speed < 0.30) return;
    const scale = Math.min(1, 5 / speed);
    this.inertia = {
      vx: vx * scale, vy: vy * scale, last: now, lastFrame: now, next: now + MIN_MOTION_INTERVAL_MS, blockedAt: null,
    };
    this.scheduleInertia();
  }

  private scheduleInertia(): void {
    if (typeof window.requestAnimationFrame === "function") this.inertiaFrame = window.requestAnimationFrame(this.stepInertia);
    else this.inertiaTimer = setTimeout(this.stepInertia, INERTIA_TICK_MS);
  }

  private stepInertia = (now = performance.now()): void => {
    this.inertiaFrame = null;
    this.inertiaTimer = null;
    const glide = this.inertia;
    if (!glide || !this.enabled() || now - glide.lastFrame > MAX_GLIDE_STALL_MS) {
      this.stopInertia();
      return;
    }
    glide.lastFrame = now;
    // Take the first useful display frame, then cap the wire rate on 120 Hz phones.
    if (now >= glide.next) {
      const dt = now - glide.last;
      glide.last = now;
      glide.next = now + INERTIA_TICK_MS - 1;
      const decay = Math.exp(-dt / GLIDE_TIME_MS);
      if (this.motionInFlight >= MAX_MOTION_IN_FLIGHT) {
        glide.blockedAt ??= now;
      } else {
        // Carry half a tick across a single missed frame, never into the ACK-driven queue.
        const carry = glide.blockedAt !== null && now - glide.blockedAt <= 24 ? INERTIA_TICK_MS / 2 : 0;
        const travel = Math.min(2 * INERTIA_TICK_MS, GLIDE_TIME_MS * (1 - decay) + carry);
        glide.blockedAt = null;
        this.queue("scroll", glide.vx * travel, glide.vy * travel);
      }
      glide.vx *= decay;
      glide.vy *= decay;
      if (glide.vx * glide.vx + glide.vy * glide.vy < GLIDE_END_SPEED * GLIDE_END_SPEED) {
        this.stopInertia();
        return;
      }
    }
    this.scheduleInertia();
  };

  stopInertia(): void {
    if (this.inertiaFrame !== null) window.cancelAnimationFrame(this.inertiaFrame);
    if (this.inertiaTimer !== null) clearTimeout(this.inertiaTimer);
    this.inertiaFrame = null;
    this.inertiaTimer = null;
    if (this.inertia) this.clearPending();
    this.inertia = null;
  }

  cancel(release: boolean): void {
    this.stopInertia();
    if (release) this.flush();
    if (release && this.dragging) this.dispatch("mouse-up", 1);
    this.generation++;
    this.reset();
    this.cancelled?.();
  }

  reset(): void {
    this.stopInertia();
    this.clearContacts();
    this.clearPending();
  }

  private clearContacts(): void {
    this.cancelHold();
    this.points.clear();
    this.gesture = null;
    this.dragging = false;
    this.scrollStrip?.classList.remove("scrolling");
    this.scrollStrip = null;
    this.element.classList.remove("dragging");
  }

  private cancelHold(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private clearPending(): void {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending[0] = this.pending[1] = 0;
    this.pendingKind = null;
  }
}
