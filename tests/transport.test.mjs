import test from "node:test";
import assert from "node:assert/strict";
import { createFrameEncoder, encodeFrame } from "./.generated/protocol.js";
import { Controller, IntentionalCloseError } from "./.generated/transport.js";

function connectedController() {
  const controller = new Controller();
  controller.socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {} };
  controller.ready = true;
  return controller;
}

test("controller sends exact wire bytes for mixed fixed and variable frame sizes", async () => {
  const controller = connectedController();
  const frames = [];
  controller.socket.send = (frame) => frames.push(frame.slice());
  const commands = [
    ["move", [4096, -4096]], ["down", 0xe0], ["heartbeat"], ["mouse-down", 3],
    ["click", [2, 1]], ["scroll", [-15, 30]], ["mouse-up", 3], ["up", 0xe0],
    ["chord", [0xe3, 6]], ["text", "你好"], ["release"],
  ];
  const pending = commands.map((args) => controller.send(...args));
  assert.deepEqual(frames, commands.map(([kind, value], index) => encodeFrame(index + 1, kind, value)));
  await assert.rejects(controller.send("move", [4097, 0]));
  assert.equal(controller.sequence, commands.length);
  const settled = Promise.allSettled(pending);
  controller.close("");
  assert.ok((await settled).every(({ reason }) => reason instanceof IntentionalCloseError));
});

test("only fixed frames from a single scratch encoder share storage", () => {
  const encode = createFrameEncoder();
  const move = encode(1, "move", [30, 40]);
  const chord = encode(2, "chord", [0xe3, 6]);
  const text = encode(3, "text", "once");
  assert.equal(encode(4, "heartbeat").buffer, move.buffer);
  assert.equal(encode(5, "scroll", [20, 10]), move);
  assert.deepEqual(chord, encodeFrame(2, "chord", [0xe3, 6]));
  assert.deepEqual(text, encodeFrame(3, "text", "once"));
  assert.notEqual(encodeFrame(5, "scroll", [20, 10]).buffer, move.buffer);
  assert.notEqual(createFrameEncoder()(1, "move", [30, 40]).buffer, move.buffer);
});

test("intentional close rejects pending commands without an empty reason or an actionable error", async () => {
  const controller = connectedController();
  const pending = controller.send("text", "保留草稿");
  controller.close("");
  await assert.rejects(pending, (error) => {
    assert.ok(error instanceof IntentionalCloseError);
    assert.equal(error.message, "连接已关闭；未确认输入的执行结果可能不确定");
    return true;
  });
  assert.equal(controller.pending.size, 0);
  assert.equal(controller.ready, false);
});

test("unexpected close keeps pending command failures actionable", async () => {
  const controller = connectedController();
  const pending = controller.send("chord", [40]);
  controller.close("电脑端已断开");
  await assert.rejects(pending, (error) => {
    assert.ok(!(error instanceof IntentionalCloseError));
    assert.equal(error.message, "电脑端已断开；未确认输入的执行结果可能不确定");
    return true;
  });
});

test("suspending an inactive controller preserves its last state and does not repeat a suspension", () => {
  const controller = new Controller();
  const states = [];
  controller.on("state", (state) => states.push(state));
  controller.suspend();
  assert.deepEqual(states, []);
  controller.close("another controller is active");
  controller.suspend();
  assert.equal(states.length, 1);
  assert.equal(states[0].reason, "已有其他设备正在控制");
  assert.equal(states[0].suspended, undefined);

  controller.socket = { readyState: WebSocket.CONNECTING, close() {} };
  controller.suspend();
  assert.equal(states.length, 2);
  assert.equal(states[1].suspended, true);
  controller.suspend();
  assert.equal(states.length, 2);
});
