import test from "node:test";
import assert from "node:assert/strict";
import { errorMessage, isAuthenticationError } from "./.generated/errors.js";

test("backend and browser failures become actionable Chinese without exposing CLI syntax", () => {
  for (const [source, expected] of [
    ["unauthorized", "连接凭证已失效，请重新配对"],
    ["another controller is active", "已有其他设备正在控制"],
    ["pairing link used or invalid", "配对链接或密钥无效或已使用"],
    ["pairing link expired, used, or invalid", "配对链接或密钥无效或已使用"],
    ["too many pairing attempts", "配对次数过多，请稍后再试"],
    ["Invalid URL", "请输入有效的配对链接或密钥"],
    ["Failed to fetch", "网络连接失败"],
    ["Load failed", "网络连接失败"],
    ["authentication timed out", "连接验证超时"],
    ["daemon ACK timed out; result is uncertain", "电脑端响应超时"],
    ["computer daemon is offline", "电脑端未在线"],
    ["control ownership changed", "控制连接已被替换"],
    ["Text input failed; result may be partial", "电脑端输入失败"],
    ["invalid controller credential", "连接凭证已失效"],
    ["请更换 --key 后重试", "请更换 配对密钥 后重试"],
  ]) {
    const result = errorMessage(new Error(source));
    assert.ok(result.includes(expected), `${source}: ${result}`);
    assert.ok(!result.includes("--key"));
  }
  assert.equal(errorMessage(new Error("未知输入错误，请检查电脑")), "未知输入错误，请检查电脑");
  assert.match(errorMessage(new Error("opaque native failure")), /操作失败/);
});

test("authentication rejection is distinguished from retryable connection failures", () => {
  for (const reason of ["unauthorized", "invalid controller credential", "authentication failed", "token expired"]) {
    assert.equal(isAuthenticationError(reason), true, reason);
  }
  for (const reason of ["another controller is active", "authentication timed out", "connection replaced", "network failed"]) {
    assert.equal(isAuthenticationError(reason), false, reason);
  }
});
