import test from "node:test";
import assert from "node:assert/strict";
import { Controller, IntentionalCloseError } from "./.generated/transport.js";

function connectedController() {
  const controller = new Controller();
  controller.socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {} };
  controller.ready = true;
  return controller;
}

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
  assert.equal(states[0].reason, "已有其他设备正在控制电脑，请稍后重试");
  assert.equal(states[0].suspended, undefined);

  controller.socket = { readyState: WebSocket.CONNECTING, close() {} };
  controller.suspend();
  assert.equal(states.length, 2);
  assert.equal(states[1].suspended, true);
  controller.suspend();
  assert.equal(states.length, 2);
});
