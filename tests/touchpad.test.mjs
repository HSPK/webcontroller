import test from "node:test";
import assert from "node:assert/strict";
import { Touchpad } from "./.generated/touchpad.js";

function setup(t, preferences) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.window = {};
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => {
    delete globalThis.window;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const calls = [];
  const errors = [];
  const pad = new Touchpad({
    addEventListener() {},
    classList: { add() {}, remove() {} },
  }, {
    enabled: () => true,
    held: () => false,
    error: (error) => errors.push(error.message),
    preferences,
    send: (kind, value) => new Promise((resolve, reject) => {
      calls.push({ kind, value, time: now, resolve, reject });
    }),
  });
  return {
    pad, calls, errors,
    advance(milliseconds) {
      now += milliseconds;
      t.mock.timers.tick(milliseconds);
    },
  };
}

test("motion starts without a display frame and coalesces subsequent updates on a 4 ms cadence", (t) => {
  const { pad, calls, advance } = setup(t);
  pad.queue("move", 10, 2);
  assert.equal(calls.length, 1);
  pad.queue("move", 2, 1);
  pad.queue("move", 3, -1);
  advance(3);
  assert.equal(calls.length, 1);
  advance(1);
  assert.deepEqual(calls.map(({ value, time }) => ({ value, time })), [
    { value: [10, 2], time: 0 }, { value: [5, 0], time: 4 },
  ]);
});

test("motion keeps streaming through a Wi-Fi ACK gap and resumes from a bounded window", async (t) => {
  const { pad, calls, advance } = setup(t);
  pad.queue("move", 1, 0);
  for (let ms = 1; ms <= 126; ms++) {
    pad.queue("move", 1, 0);
    advance(1);
  }
  advance(100);
  assert.deepEqual(calls.map(({ time }) => time), [0, 4, 8, 16, 24, 32, 44, 56, 68, 84, 100, 116]);
  calls[0].resolve();
  await Promise.resolve();
  assert.equal(calls.length, 13);
  assert.deepEqual(calls[12].value, [10, 0]);
  assert.equal(calls.reduce((sum, { value }) => sum + value[0], 0), 127);
});

test("recovering ACKs restore clean-link pacing without waiting out an old timer", async (t) => {
  const { pad, calls, advance } = setup(t);
  for (let i = 0; i < 3; i++) {
    pad.queue("move", 1, 0);
    if (i < 2) advance(4);
  }
  pad.queue("move", 1, 0);
  advance(3);
  calls[0].resolve();
  await Promise.resolve();
  advance(1);
  assert.deepEqual(calls.map(({ time }) => time), [0, 4, 8, 12]);
});

test("button boundaries flush pending motion before release and split deltas within protocol bounds", (t) => {
  const { pad, calls, advance } = setup(t);
  for (let index = 0; index < 12; index++) {
    pad.queue("move", 1, 0);
    if (index < 11) advance(16);
  }
  pad.queue("move", 9000, -9000);
  assert.equal(calls.length, 12);
  pad.flush();
  pad.dispatch("mouse-up", 1);
  assert.equal(calls.length, 16);
  assert.ok(calls.slice(0, -1).every(({ kind }) => kind === "move"));
  assert.equal(calls.at(-1).kind, "mouse-up");
  const deltas = calls.slice(0, -1).map(({ value }) => value);
  assert.deepEqual(deltas.reduce(([x, y], [dx, dy]) => [x + dx, y + dy], [0, 0]), [9012, -9000]);
  assert.ok(deltas.every((value) => value.every((delta) => Number.isInteger(delta) && Math.abs(delta) <= 4096)));
});

test("cancellation discards unsent motion and stale callbacks cannot cancel a new gesture", async (t) => {
  const { pad, calls, errors, advance } = setup(t);
  pad.queue("move", 1, 0);
  pad.queue("move", 5, 0);
  pad.cancel(false);
  advance(4);
  assert.equal(calls.length, 1);
  pad.queue("scroll", 0.5, 0);
  pad.queue("move", 2, 0);
  assert.deepEqual(calls[1].value, [2, 0]);
  calls[0].reject(new Error("old gesture"));
  await Promise.resolve();
  assert.deepEqual(errors, []);
  pad.queue("move", 2, 0);
  calls[1].reject(new Error("current failure"));
  await Promise.resolve();
  advance(8);
  assert.deepEqual(errors, ["current failure"]);
  assert.equal(calls.length, 2);
});

test("a completed tap still surfaces its send failure after the finger is lifted", async (t) => {
  const { pad, calls, errors } = setup(t);
  pad.down({ pointerId: 1, button: 0, clientX: 20, clientY: 20, preventDefault() {} }, false);
  pad.up({ pointerId: 1 });
  assert.equal(calls[0].kind, "click");
  calls[0].reject(new Error("tap failed"));
  await Promise.resolve();
  assert.deepEqual(errors, ["tap failed"]);
});

for (const duration of [299, 300, 325, 350]) {
  test(`stationary lifts at ${duration} ms are clicks or a balanced drag, never dropped`, (t) => {
    const { pad, calls, advance } = setup(t);
    pad.down({ pointerId: 1, button: 0, clientX: 20, clientY: 20, preventDefault() {} }, false);
    advance(duration);
    pad.up({ pointerId: 1 });
    assert.deepEqual(calls.map(({ kind }) => kind), duration < 300 ? ["click"] : ["mouse-down", "mouse-up"]);
    assert.equal(pad.dragging, false);
  });
}

test("a delayed hold timer still recognizes a stationary lift instead of dropping it", (t) => {
  const { pad, calls } = setup(t);
  pad.down({ pointerId: 1, button: 0, clientX: 20, clientY: 20, preventDefault() {} }, false);
  t.mock.method(performance, "now", () => 325);
  pad.up({ pointerId: 1 });
  assert.deepEqual(calls.map(({ kind }) => kind), ["click"]);
});

test("local sensitivity and scroll direction affect motion without changing gesture recognition", (t) => {
  const preferences = { sensitivity: 2.2, scrollDirection: "traditional" };
  const { pad, calls, advance } = setup(t, () => preferences);
  const contact = (pointerId, x, y = 20) => ({ pointerId, button: 0, clientX: x, clientY: y, preventDefault() {} });
  pad.down(contact(1, 20), false);
  pad.move(contact(1, 30));
  pad.up({ pointerId: 1 });
  assert.deepEqual(calls[0].value, [22, 0]);
  advance(4);
  pad.down(contact(1, 20), false);
  pad.down(contact(2, 40), false);
  pad.move(contact(1, 20, 40));
  pad.move(contact(2, 40, 40));
  pad.up({ pointerId: 1 });
  pad.up({ pointerId: 2 });
  assert.equal(calls.filter(({ kind }) => kind === "scroll").reduce((sum, { value }) => sum + value[1], 0), 20);
  assert.equal(calls.some(({ kind }) => kind === "click"), false);
});

test("pointer acceleration slows micro-aiming and accelerates fast swipes", (t) => {
  const { pad, calls, advance } = setup(t, () => ({ sensitivity: 1.5, scrollDirection: "natural" }));
  const contact = (x, y = 20) => ({ pointerId: 1, button: 0, clientX: x, clientY: y, preventDefault() {} });

  // Slow micro-aim: 10 steps of 2px over 20ms each (0.10 px/ms), total 20 CSS px
  pad.down(contact(0), false);
  for (let i = 1; i <= 10; i++) {
    advance(20);
    pad.move(contact(i * 2));
    calls.forEach((c) => c.resolve());
  }
  pad.up({ pointerId: 1 });
  const slowTravel = calls.reduce((sum, { value }) => sum + value[0], 0);
  calls.length = 0;

  // Fast swipe: 2 steps of 10px over 8ms each (1.25 px/ms), same 20 CSS px
  advance(20);
  pad.down(contact(0), false);
  advance(8);
  pad.move(contact(10));
  advance(8);
  pad.move(contact(20));
  pad.up({ pointerId: 1 });
  const fastTravel = calls.reduce((sum, { value }) => sum + value[0], 0);

  assert.ok(slowTravel > 0 && slowTravel < 30, `expected precise slow travel, got ${slowTravel}`);
  assert.ok(fastTravel > slowTravel * 1.8, `expected fast swipe (${fastTravel}) to far exceed slow aim (${slowTravel})`);
});

test("the same acceleration ramp produces the same gain at 8 and 16 ms, even with batched delivery", async (t) => {
  const { pad, calls, advance } = setup(t);
  const measure = async (interval, batch = false, touch = false, epoch = false) => {
    let at = performance.now(), x = 0;
    const contact = (type) => {
      const event = { pointerId: 1, identifier: 1, button: 0, clientX: x, clientY: 0,
        timeStamp: at + (epoch ? 1_700_000_000_000 : 0), preventDefault() {} };
      if (touch) pad.touch({ ...event, type: `touch${type}`, changedTouches: [event] });
      else if (type === "start") pad.down(event, false);
      else if (type === "move") pad.move(event);
      else pad.up(event);
    };
    const move = (dt, dx) => { at += dt; x += dx; contact("move"); };
    contact("start");
    advance(8); move(8, 8);
    advance(8); move(8, 4);
    if (batch) advance(16);
    for (let elapsed = 0; elapsed < 16; elapsed += interval) {
      if (!batch) advance(interval);
      move(interval, 2 * interval);
    }
    // Measure the same physical movement after the ramp (integer output can differ by one).
    advance(16);
    const before = calls.length;
    move(16, 32);
    contact("end");
    const gainProbe = calls.slice(before).reduce((sum, { value }) => sum + value[0], 0);
    calls.forEach((c) => c.resolve());
    await Promise.resolve();
    return gainProbe;
  };
  const reference = await measure(16);
  assert.ok(reference > 80);
  for (const result of [await measure(8), await measure(8, true), await measure(8, true, true),
    await measure(8, false, false, true)]) {
    assert.ok(Math.abs(result - reference) <= 1, `reference: ${reference}, probe: ${result}`);
  }
});

test("fast two-finger flick coasts with inertia and stops immediately on next touch", async (t) => {
  const { pad, calls, advance } = setup(t, () => ({ sensitivity: 1.5, scrollDirection: "natural" }));
  const contact = (pointerId, x, y) => ({ pointerId, button: 0, clientX: x, clientY: y, preventDefault() {} });
  pad.down(contact(1, 20, 100), false);
  pad.down(contact(2, 40, 100), false);
  for (let i = 1; i <= 3; i++) {
    advance(8);
    pad.move(contact(1, 20, 100 - i * 16));
    pad.move(contact(2, 40, 100 - i * 16));
    calls.forEach((c) => c.resolve());
    await Promise.resolve();
  }
  pad.up({ pointerId: 1 });
  pad.up({ pointerId: 2 });
  const beforeInertia = calls.length;
  advance(32);
  calls.forEach((c) => c.resolve());
  await Promise.resolve();
  assert.ok(calls.length > beforeInertia, "expected inertial scroll frames after fast flick");
  const afterCoast = calls.length;
  pad.down(contact(1, 20, 100), false);
  advance(64);
  assert.equal(calls.length, afterCoast, "touch down should immediately halt scroll inertia");
});

function scrollTrace(t, strip = false) {
  const { pad, calls, advance, errors } = setup(t);
  let target;
  if (strip) {
    class Strip {
      closest(selector) { return selector === ".touchpad-scroll" ? this : null; }
      classList = { add() {}, remove() {} };
    }
    globalThis.Element = Strip;
    t.after(() => { delete globalThis.Element; });
    target = new Strip();
  }
  const ids = strip ? [1] : [1, 2];
  let x = 0, y = 0, acked = 0;
  const touch = (type, changed = ids) => {
    const changedTouches = changed.map((identifier) => ({ identifier, target, clientX: x + identifier * 20, clientY: y }));
    pad.touch({ type, changedTouches, touches: type === "touchend" ? [] : changedTouches, preventDefault() {} });
  };
  const ack = async () => {
    while (acked < calls.length) calls[acked++].resolve();
    await Promise.resolve();
  };
  return {
    calls, errors, advance, start: () => touch("touchstart"), lift: (ids) => touch("touchend", ids),
    async step(dy, dx = 0, ms = 16) {
      advance(ms);
      x += dx; y += dy;
      touch("touchmove");
      await ack();
    },
    async frames(count, ms = 16) {
      const start = calls.length;
      for (let i = 0; i < count; i++) { advance(ms); await ack(); }
      return calls.slice(start).map((call) => call.value);
    },
  };
}

test("two-finger momentum starts on the first lift and survives the trailing contact", async (t) => {
  const trace = scrollTrace(t);
  trace.start();
  for (let i = 0; i < 5; i++) await trace.step(-12);
  trace.lift([1]);
  const early = await trace.frames(5); // second finger remains down for 80 ms
  trace.lift([2]);
  const late = await trace.frames(4);
  assert.ok(early.length > 0 && late.length > 0);
  assert.ok([...early, ...late].every(([x, y]) => x === 0 && y > 0));
  assert.ok(trace.calls.every(({ kind }) => kind === "scroll"));
});

test("a tiny lift-off slowdown and rollback preserve a flick; a deliberate pause does not", async (t) => {
  const trace = scrollTrace(t);
  const releaseTravel = async (tail) => {
    trace.start();
    for (let i = 0; i < 6; i++) await trace.step(-12);
    await tail();
    trace.lift();
    return (await trace.frames(4)).reduce((sum, [, y]) => sum + y, 0);
  };
  const clean = await releaseTravel(async () => {});
  const jitter = await releaseTravel(async () => { await trace.step(-1, 0, 8); await trace.step(2, 0, 8); });
  assert.ok(clean > 0 && jitter > clean * 0.65 && jitter <= clean, `clean: ${clean}, peel: ${jitter}`);
  assert.equal(await releaseTravel(() => trace.frames(8)), 0);
  assert.equal(await releaseTravel(async () => { await trace.frames(8); await trace.step(-1); }), 0);
});

test("a real direction change discards the old flick even if the turn is made in 1px steps", async (t) => {
  const trace = scrollTrace(t);
  const turn = async () => {
    trace.start();
    for (let i = 0; i < 5; i++) await trace.step(-12);
    for (let i = 0; i < 3; i++) await trace.step(1, 0, 8);
  };
  await turn();
  trace.lift();
  assert.deepEqual(await trace.frames(4), []);
  await turn();
  for (let i = 0; i < 3; i++) await trace.step(10);
  trace.lift();
  const glide = await trace.frames(4);
  assert.ok(glide.length && glide.every(([, y]) => y < 0));
});

test("right-edge flick is vertical, glides, and stops on a fresh touchdown", async (t) => {
  const trace = scrollTrace(t, true);
  trace.start();
  for (let i = 0; i < 4; i++) await trace.step(-8, 20);
  trace.lift();
  const glide = await trace.frames(4);
  assert.ok(glide.length >= 3 && glide.every(([x, y]) => x === 0 && y > 0));
  trace.start();
  assert.deepEqual(await trace.frames(10), []);
  trace.lift();
  assert.ok(trace.calls.every(({ kind }) => kind === "scroll"));
});

test("a glide carries a bounded fraction of a single blocked frame, but not on the ACK itself", async (t) => {
  const trace = scrollTrace(t);
  trace.start();
  for (let i = 0; i < 5; i++) await trace.step(-24);
  trace.lift();
  const released = trace.calls.length;
  for (let i = 0; i < 13; i++) trace.advance(16);
  const previous = trace.calls.at(-1).value[1];
  trace.calls.at(-1).resolve();
  await Promise.resolve();
  assert.equal(trace.calls.length, released + 12);
  trace.advance(16);
  const resumed = trace.calls.at(-1).value[1];
  assert.equal(trace.calls.length, released + 13);
  assert.ok(resumed > previous && resumed < previous * 1.5, `previous: ${previous}, resumed: ${resumed}`);
});

test("a glide survives a 120 ms display stall without dumping the entire missed distance", async (t) => {
  const trace = scrollTrace(t);
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 8);
  window.cancelAnimationFrame = clearTimeout;
  trace.start();
  for (let i = 0; i < 5; i++) await trace.step(-12);
  trace.lift();
  const first = await trace.frames(1);
  assert.deepEqual(await trace.frames(1, 8), [], "a high-refresh display tick does not send another packet yet");
  const afterStall = await trace.frames(1, 120);
  assert.equal(afterStall.length, 1);
  assert.ok(afterStall[0][1] > 0 && afterStall[0][1] <= first[0][1] * 2 + 1);
  assert.deepEqual(await trace.frames(1, 121), []);
  assert.deepEqual(await trace.frames(3), []);
});

test("a congested link does not replay missed momentum; a failed glide frame cancels the tail", async (t) => {
  const trace = scrollTrace(t);
  trace.start();
  for (let i = 0; i < 5; i++) await trace.step(-12);
  trace.lift();
  const released = trace.calls.length;
  for (let i = 0; i < 15; i++) trace.advance(16);
  assert.equal(trace.calls.length, released + 12, "respect the normal ACK window");
  const previous = trace.calls.at(-1).value[1];
  trace.calls.at(-1).resolve();
  await Promise.resolve();
  assert.equal(trace.calls.length, released + 12, "no catch-up packet after the ACK");
  trace.advance(16);
  assert.equal(trace.calls.length, released + 13);
  assert.ok(trace.calls.at(-1).value[1] <= previous * 0.8 + 1, "resume at the decayed velocity, with no carry");
  trace.calls.at(-1).reject(new Error("offline"));
  await Promise.resolve();
  assert.deepEqual(trace.errors, ["offline"]);
  assert.deepEqual(await trace.frames(10), []);
});

test("the glide eases to rest on both frame clocks without a high-refresh wire-rate penalty", async (t) => {
  const trace = scrollTrace(t);
  let frameCallbacks = 0;
  const measure = async (ms) => {
    trace.start();
    for (let i = 0; i < 5; i++) await trace.step(-12);
    const activeStep = trace.calls.at(-1).value[1];
    trace.lift();
    const travel = [], start = trace.calls.length;
    for (let i = 0; i < 20; i++) {
      const deltas = await trace.frames(64 / ms, ms);
      if (!i) assert.ok(Math.abs(deltas[0][1] - activeStep * ms / 16) <= 3, "match the speed on the first frame");
      travel.push(deltas.reduce((sum, [, y]) => sum + y, 0));
    }
    // Measure over short bins, since individual wire packets are integer pixels.
    for (let i = 1; i < travel.length; i++) assert.ok(travel[i] <= travel[i - 1] + 1);
    assert.ok(travel[6] > 0 && travel.slice(16).every((v) => !v), "taper, then come to a finite stop");
    const frames = trace.calls.slice(start);
    assert.ok(frames.every(({ value: [x, y] }) => x === 0 && y > 0));
    assert.ok(frames.every((c, i) => !i || c.time - frames[i - 1].time >= 15));
    return travel.reduce((a, b) => a + b, 0);
  };
  const fallbackTravel = await measure(16);
  window.requestAnimationFrame = (cb) => setTimeout(() => { frameCallbacks++; cb(performance.now()); }, 8);
  window.cancelAnimationFrame = clearTimeout;
  assert.ok(Math.abs(await measure(8) - fallbackTravel) <= 1);
  const done = frameCallbacks;
  await trace.frames(12, 8);
  assert.ok(done > 0);
  assert.equal(frameCallbacks, done, "no wakeups after coming to rest");
});
