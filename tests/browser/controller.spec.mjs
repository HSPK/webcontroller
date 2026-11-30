import { test, expect } from "@playwright/test";
import { launch, localArgs } from "../helpers.mjs";

let server;
let pageErrors;
let wire;

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  wire = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") pageErrors.push(message.text()); });
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") return;
      const frame = Buffer.from(payload);
      if (frame[0] !== 1 || frame.length < 6) return;
      wire.push({
        direction: "send", opcode: frame[1], sequence: frame.readUInt32LE(2),
        text: frame[1] === 3 ? frame.subarray(6).toString("utf8") : null,
        keys: [1, 2, 6].includes(frame[1])
          ? Array.from({ length: (frame.length - 6) / 2 }, (_, index) => frame.readUInt16LE(6 + index * 2))
          : [],
        delta: [7, 10].includes(frame[1]) ? [frame.readInt16LE(6), frame.readInt16LE(8)] : null,
        mouse: [8, 9, 11].includes(frame[1]) ? frame[6] : null,
        count: frame[1] === 11 ? frame[7] : null,
      });
    });
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const message = JSON.parse(payload);
      if (message.kind === "ack") wire.push({ direction: "ack", ...message });
    });
  });
  server = await launch(localArgs);
  await page.goto(server.pairingUrl);
  await expect(page.locator("#status")).toHaveText("已连接电脑");
});

test.afterEach(async () => {
  await server?.stop();
  expect(pageErrors).toEqual([]);
});

const sent = () => wire.filter((entry) => entry.direction === "send" && entry.opcode !== 5);

test("custom startup key can be entered directly in the pairing field", async ({ page }) => {
  const key = "browser-test-key-123456";
  const custom = await launch([...localArgs, "--key", key]);
  try {
    await page.goto(custom.origin);
    await page.locator("#pair-link").fill(key);
    await page.locator("#pair-link").press("Enter");
    await expect(page.locator("#status")).toHaveText("已连接电脑");
    await page.locator("#text").fill("自定义密钥");
    await page.locator("#send-text").tap();
    await expect(page.locator("#text")).toHaveValue("");
  } finally {
    await page.goto("about:blank");
    await custom.stop();
  }
});

async function touchSnapshot(page, selector, type, points, changed = points) {
  return page.locator(selector).evaluate((element, { type, points, changed }) => {
    const rect = element.getBoundingClientRect();
    const contacts = (points) => points.map(([identifier, x, y]) => ({
      identifier, target: element, clientX: rect.left + x, clientY: rect.top + y,
    }));
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      touches: { value: contacts(points) }, changedTouches: { value: contacts(changed) },
    });
    return element.dispatchEvent(event);
  }, { type, points, changed });
}

async function assertFits(page) {
  await page.waitForFunction(() => {
    const expected = `${window.visualViewport ? window.visualViewport.height : window.innerHeight}px`;
    return document.querySelector("#app")?.style.getPropertyValue("--viewport-height") === expected;
  });
  const layout = await page.evaluate(() => {
    const top = window.visualViewport?.offsetTop || 0;
    const bottom = top + (window.visualViewport?.height || innerHeight);
    const tabs = document.querySelector(".tabs");
    const tabsRect = tabs?.getBoundingClientRect();
    const violations = [];
    const obscured = [];
    if (tabsRect && tabsRect.width && tabsRect.height) {
      if (tabsRect.top < top - 1 || tabsRect.bottom > bottom + 1 || tabsRect.left < -1 || tabsRect.right > innerWidth + 1) {
        violations.push({ element: ".tabs", top: tabsRect.top, bottom: tabsRect.bottom, viewportBottom: bottom });
      }
    }
    for (const element of document.querySelectorAll("button, textarea, input, select")) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (element.closest("dialog") && !element.closest("dialog").open) continue;
      const inTabs = Boolean(element.closest(".tabs"));
      if (inTabs && element.getAttribute("aria-selected") !== "true") {
        if (rect.top < top - 1 || rect.bottom > bottom + 1) {
          violations.push({ element: element.id || element.textContent, top: rect.top, bottom: rect.bottom, viewportBottom: bottom });
        }
        continue;
      }
      const leftBound = inTabs && tabsRect ? tabsRect.left - 1 : -1;
      const rightBound = inTabs && tabsRect ? tabsRect.right + 1 : innerWidth + 1;
      if (rect.top < top - 1 || rect.bottom > bottom + 1 || rect.left < leftBound || rect.right > rightBound) {
        violations.push({ element: element.id || element.textContent, top: rect.top, bottom: rect.bottom, viewportBottom: bottom });
      }
      if (element instanceof HTMLButtonElement) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!element.contains(hit)) obscured.push(element.id || element.getAttribute("aria-label") || element.textContent);
      }
    }
    const panel = document.querySelector('[data-panel]:not([hidden])');
    const dock = document.querySelector(".action-dock").getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const text = document.querySelector("#text");
    const textarea = text.getBoundingClientRect();
    const textStyle = getComputedStyle(text);
    return {
      violations,
      obscured,
      pageOverflow: document.documentElement.scrollHeight > document.documentElement.clientHeight + 1
        || document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      panelOverflow: panel.scrollHeight > panel.clientHeight + 1,
      appOverflow: document.querySelector("#app").scrollHeight > document.querySelector("#app").clientHeight + 1,
      overlap: dock.height > 0 && panelRect.bottom > dock.top + 1,
      textareaHeight: textarea.height,
      textareaContentHeight: textarea.height - ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"]
        .reduce((sum, property) => sum + parseFloat(textStyle[property]), 0),
      dockHeights: [...document.querySelectorAll(".action-dock button")].map((element) => element.getBoundingClientRect().height),
    };
  });
  expect(layout.violations).toEqual([]);
  expect(layout.obscured).toEqual([]);
  expect(layout.pageOverflow).toBe(false);
  expect(layout.appOverflow).toBe(false);
  expect(layout.panelOverflow).toBe(false);
  expect(layout.overlap).toBe(false);
  if (layout.dockHeights.some(Boolean)) expect(Math.min(...layout.dockHeights)).toBeGreaterThanOrEqual(44);
  if (await page.locator("#panel-input").isVisible()) {
    expect(layout.textareaHeight).toBeGreaterThanOrEqual(32);
    expect(layout.textareaContentHeight).toBeGreaterThanOrEqual(24);
  }
}

test("phone UI is one screen in portrait, landscape and reduced keyboard space", async ({ page, browserName }, testInfo) => {
  expect(new URL(page.url()).hash).toBe("");
  await expect(page.locator("#connection-detail")).toContainText("演示模式");
  await expect(page.locator("#latency")).not.toHaveText("—");
  for (const size of [
    { width: 320, height: 568 }, { width: 390, height: 844 },
    { width: 844, height: 390 }, { width: 844, height: 280 }, { width: 844, height: 230 }, { width: 320, height: 320 },
    { width: 390, height: 280 },
  ]) {
    await page.setViewportSize(size);
    for (const mode of ["input", "control", "keyboard", "aux", "touchpad", "remote"]) {
      await page.locator(`#tab-${mode}`).click();
      await assertFits(page);
      if (browserName === "chromium" && ((size.width === 390 && size.height === 844 && ["input", "keyboard", "remote"].includes(mode))
          || (size.width === 844 && size.height === 230 && mode === "remote"))) {
        await page.screenshot({ path: testInfo.outputPath(`${mode}-${size.width}x${size.height}.png`), caret: "initial" });
      }
      if (mode === "remote") {
        const geometry = await page.locator(".remote-dpad").evaluate((element) => {
          const ring = element.getBoundingClientRect();
          return {
            difference: Math.abs(ring.width - ring.height),
            targets: [...element.querySelectorAll("button")].map((button) => {
              const rect = button.getBoundingClientRect();
              return Math.min(rect.width, rect.height);
            }),
          };
        });
        expect(geometry.difference).toBeLessThanOrEqual(1);
        expect(Math.min(...geometry.targets)).toBeGreaterThanOrEqual(44);
      }
    }
  }
});

test("one compact header controls every mode above the workspace in both orientations", async ({ page }) => {
  await expect(page.getByRole("tablist")).toHaveCount(1);
  await expect(page.locator(".controller-header [role=tab]")).toHaveCount(6);
  for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(size);
    await page.locator("#tab-input").click();
    const text = await page.locator("#text").boundingBox();
    const controls = await page.locator("#controls").boundingBox();
    const bar = await page.locator(".controller-header").boundingBox();
    expect(text.height / size.height).toBeGreaterThan(size.width > size.height ? 0.5 : 0.7);
    expect(bar.y + bar.height).toBeLessThanOrEqual(controls.y);
    expect(bar.height).toBeLessThanOrEqual(48);
    await assertFits(page);
  }
  await page.locator("#tab-aux").click();
  await expect(page.locator("#keys-aux")).toBeVisible();
  await expect(page.locator("#keys-main")).toBeHidden();
  await expect(page.locator("#tab-aux")).toHaveAttribute("aria-selected", "true");
  await page.locator("#tab-aux").press("ArrowRight");
  await expect(page.locator("#tab-touchpad")).toHaveAttribute("aria-selected", "true");
});

test("shared input surface preserves native editing, selection and focus while switching", async ({ page }) => {
  const text = page.locator("#text");
  await text.fill("abcdef");
  await text.evaluate((element) => element.setSelectionRange(2, 5));
  await expect(page.locator("#input-touchpad")).toBeHidden();
  expect(await touchSnapshot(page, "#text", "touchstart", [[31, 40, 60]])).toBe(true);
  expect(await touchSnapshot(page, "#text", "touchend", [], [[31, 40, 60]])).toBe(true);
  await page.locator("#surface-pointer").tap();
  await expect(page.locator("#input-touchpad")).toBeVisible();
  await expect(text).toBeFocused();
  expect(await text.evaluate((element) => [element.selectionStart, element.selectionEnd])).toEqual([2, 5]);
  await page.keyboard.type("!");
  await expect(text).toHaveValue("ab!f");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 70, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchmove", [[1, 100, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[1, 100, 90]]);
  await expect.poll(() => sent().filter((entry) => entry.opcode === 7).reduce((sum, entry) => sum + entry.delta[0], 0)).toBe(45);
  await expect(text).toBeFocused();
  await expect(text).toHaveValue("ab!f");
  await page.locator("#surface-text").tap();
  await expect(page.locator("#input-touchpad")).toBeHidden();
  await text.press("ArrowLeft");
  expect(await text.evaluate((element) => element.selectionStart)).toBe(2);
  expect(sent().every((entry) => entry.opcode === 7)).toBe(true);
});

test("shared pointer mode scrolls during IME composition without submitting the draft", async ({ page }) => {
  const text = page.locator("#text");
  await text.fill("中文草稿");
  await text.dispatchEvent("compositionstart");
  await expect(page.locator("#send-text")).toBeDisabled();
  await page.locator("#surface-pointer").tap();
  await expect(page.locator("#input-touchpad")).toHaveAttribute("aria-disabled", "false");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 50, 80], [2, 110, 80]]);
  await touchSnapshot(page, "#input-touchpad", "touchmove", [[1, 50, 50], [2, 110, 50]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[1, 50, 50], [2, 110, 50]]);
  await expect.poll(() => sent().filter((entry) => entry.opcode === 10).reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(30);
  expect(sent().every((entry) => entry.opcode === 10)).toBe(true);
  await expect(text).toBeFocused();
  await expect(text).toHaveValue("中文草稿");
  await text.dispatchEvent("compositionend");
  await expect(page.locator("#send-text")).toBeEnabled();
});

test("switching to pointer mode waits for an existing native editing gesture to end", async ({ page }) => {
  await page.locator("#text").fill("编辑中的草稿");
  await touchSnapshot(page, "#text", "touchstart", [[1, 60, 60]]);
  await page.locator("#surface-pointer").tap();
  await expect(page.locator("#surface-pointer")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#input-touchpad")).toBeHidden();
  expect(await touchSnapshot(page, "#text", "touchmove", [[1, 90, 60]])).toBe(true);
  expect(sent()).toHaveLength(0);
  await touchSnapshot(page, "#text", "touchend", [], [[1, 90, 60]]);
  await expect(page.locator("#input-touchpad")).toBeVisible();
  await expect(page.locator("#text")).toHaveValue("编辑中的草稿");
});

test("native editing contacts released outside the editor do not block pointer mode", async ({ page }) => {
  await page.locator("#text").fill("原生编辑");
  const text = await page.locator("#text").boundingBox();
  await page.mouse.move(text.x + 60, text.y + 60);
  await page.mouse.down();
  await page.mouse.move(10, 10);
  await page.mouse.up();
  await page.locator("#surface-pointer").click();
  await expect(page.locator("#input-touchpad")).toBeVisible();
  expect(sent()).toHaveLength(0);
});

test("leaving shared pointer mode releases dragging before exposing native editing", async ({ page }) => {
  await page.locator("#text").fill("保留这段文字");
  await page.locator("#surface-pointer").click();
  const layer = page.locator("#input-touchpad");
  const appearance = () => layer.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.backgroundImage, style.boxShadow];
  });
  const initial = await appearance();
  const rect = await layer.boundingBox();
  await page.mouse.move(rect.x + 80, rect.y + 80);
  await page.mouse.down();
  await expect(layer).toHaveClass(/dragging/);
  expect(await appearance()).toEqual(initial);
  await page.mouse.move(rect.x + 110, rect.y + 80);
  await page.locator("#surface-text").press("Enter");
  await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 9, mouse: 1 });
  await expect(layer).toBeVisible();
  await page.mouse.up();
  await expect(layer).toBeHidden();
  expect(sent().some((entry) => entry.opcode === 11)).toBe(false);
  await expect(page.locator("#text")).toHaveValue("保留这段文字");
  await page.locator("#surface-pointer").click();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(layer).toBeHidden();
  await expect(page.locator("#surface-text")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#status")).toHaveText("已连接电脑");
});

test("shared pointer clicks cannot interrupt an in-flight text and Enter transaction", async ({ page }) => {
  let textAck;
  let enterAck;
  const commands = [];
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: true }));
        return;
      }
      const frame = Buffer.from(message);
      if (frame[1] !== 5) commands.push(frame[1]);
      const ack = () => socket.send(JSON.stringify({ kind: "ack", sequence: frame.readUInt32LE(2), ok: true }));
      if (frame[1] === 3) textAck = ack;
      else if (frame[1] === 6) enterAck = ack;
      else ack();
    });
  });
  await page.reload();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  wire = [];
  await page.locator("#text").fill("一次提交");
  await page.locator("#surface-pointer").tap();
  await page.locator("#send-enter").tap();
  await expect.poll(() => typeof textAck).toBe("function");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 70, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[1, 70, 90]]);
  await expect(page.locator("#input-feedback")).toContainText("请稍候再使用指针");
  textAck();
  await expect.poll(() => typeof enterAck).toBe("function");
  await expect(page.locator("#input-touchpad")).toHaveAttribute("aria-disabled", "true");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[2, 70, 90]]);
  enterAck();
  await expect(page.locator("#input-result")).toHaveText("已发送文本并回车");
  await expect(page.locator("#input-touchpad")).toHaveAttribute("aria-disabled", "true");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[2, 70, 90], [4, 110, 90]], [[4, 110, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchmove", [[2, 70, 60], [4, 110, 60]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[2, 70, 60], [4, 110, 60]]);
  await expect(page.locator("#input-touchpad")).toHaveAttribute("aria-disabled", "false");
  expect(commands).toEqual([3, 6]);
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[3, 70, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[3, 70, 90]]);
  await expect.poll(() => commands.at(-1)).toBe(11);
});

test("shared pointer cancellation keeps old contacts from becoming a new gesture", async ({ page }) => {
  await page.locator("#text").fill("继续输入");
  await page.locator("#surface-pointer").tap();
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 70, 90]]);
  await expect.poll(() => sent().at(-1)?.opcode).toBe(8);
  await page.locator("#text").dispatchEvent("compositionstart");
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  const before = sent().length;
  await touchSnapshot(page, "#input-touchpad", "touchmove", [[1, 110, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 110, 90], [2, 160, 90]], [[2, 160, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchmove", [[1, 110, 50], [2, 160, 50]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[1, 110, 50], [2, 160, 50]]);
  expect(sent()).toHaveLength(before);
  await expect(page.locator("#input-touchpad")).toHaveAttribute("aria-disabled", "false");
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[3, 70, 90]]);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[3, 70, 90]]);
  await expect.poll(() => sent().at(-1)?.opcode).toBe(11);
  await page.locator("#text").dispatchEvent("compositionend");
  await expect(page.locator("#text")).toHaveValue("继续输入");
});

test("leaving the input workspace releases its shared drag and restores text mode", async ({ page }) => {
  await page.locator("#surface-pointer").tap();
  await touchSnapshot(page, "#input-touchpad", "touchstart", [[1, 70, 90]]);
  await expect.poll(() => sent().at(-1)?.opcode).toBe(8);
  await page.locator("#tab-remote").tap();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  await touchSnapshot(page, "#input-touchpad", "touchend", [], [[1, 70, 90]]);
  await page.locator("#tab-input").tap();
  await expect(page.locator("#surface-text")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#input-touchpad")).toBeHidden();
  expect(sent().some((entry) => entry.opcode === 11)).toBe(false);
});

test("TV remote sends one atomic action per tap and respects held modifiers", async ({ page }) => {
  await page.locator("#tab-remote").click();
  await expect(page.locator("#panel-remote")).toBeVisible();
  for (const key of [40, 41, 74, 101, 44, 75, 78]) {
    const before = sent().length;
    await page.locator(`#panel-remote [data-tap-key="${key}"]`).tap();
    await expect.poll(() => sent().length).toBe(before + 1);
    expect(sent().at(-1)).toMatchObject({ opcode: 6, keys: [key] });
  }
  await page.locator("#tab-control").click();
  await page.locator('#modifiers [data-modifier="224"]').tap();
  await page.locator("#tab-remote").click();
  const before = sent().length;
  await page.locator(".remote-ok").tap();
  await expect(page.locator("#notice-text")).toContainText("请先释放所有按键");
  expect(sent()).toHaveLength(before);
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await page.locator("#release").tap();
  await page.locator(".remote-ok").press("Enter");
  await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 6, keys: [40] });
});

test("TV remote playback does not repeat while held and directions release on mode changes", async ({ page }) => {
  await page.locator("#tab-remote").click();
  const playback = await page.locator('#panel-remote [data-tap-key="44"]').boundingBox();
  await page.mouse.move(playback.x + playback.width / 2, playback.y + playback.height / 2);
  await page.mouse.down();
  await expect.poll(() => sent().length).toBe(1);
  expect(sent()[0]).toMatchObject({ opcode: 6, keys: [44] });
  await page.waitForTimeout(550);
  await page.mouse.up();
  expect(sent()).toHaveLength(1);
  const ring = await page.locator(".remote-dpad").boundingBox();
  for (const [key, x, y] of [[82, 0.28, 0.16], [129, 0.16, 0.72], [81, 0.72, 0.84], [128, 0.84, 0.28]]) {
    await page.mouse.move(ring.x + ring.width * x, ring.y + ring.height * y);
    await page.mouse.down();
    await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 1, keys: [key] });
    await page.mouse.up();
    await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 2, keys: [key] });
  }
  const up = await page.locator(".remote-up").boundingBox();
  await page.mouse.move(up.x + up.width / 2, up.y + up.height / 2);
  await page.mouse.down();
  await expect(page.locator(".remote-up")).toHaveClass(/pressed/);
  expect(sent().at(-1)).toMatchObject({ opcode: 1, keys: [82] });
  await page.locator("#tab-keyboard").press("Enter");
  await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 2, keys: [82] });
  await page.mouse.up();
  await expect(page.locator("#release-count")).toBeHidden();
  await expect(page.locator("#release")).toHaveAttribute("aria-label", "释放所有按键");
  await expect(page.locator("#status")).toHaveText("已连接电脑");
});

test("TV remote volume buttons release on mode changes without sending horizontal arrows", async ({ page }) => {
  for (const [name, key, x] of [["音量减", 129, 0.16], ["音量加", 128, 0.84]]) {
    await page.locator("#tab-remote").click();
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
    const ring = await page.locator(".remote-dpad").boundingBox();
    const before = sent().length;
    await page.mouse.move(ring.x + ring.width * x, ring.y + ring.height * 0.5);
    await page.mouse.down();
    await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 1, keys: [key] });
    await page.locator("#tab-input").press("Enter");
    await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 2, keys: [key] });
    await page.mouse.up();
    expect(sent().slice(before).map((entry) => entry.keys)).toEqual([[key], [key]]);
  }
});

test("empty stored credentials keep pairing reachable after page suspension", async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem("nearby-token", ""));
  await page.goto(server.origin);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.locator("#pairing")).toBeVisible();
  await expect(page.locator("#resume")).toBeHidden();
  await page.locator("#settings-open").click();
  await expect(page.locator("#forget")).toBeHidden();
});

test("malformed ready messages never enable controls or send input", async ({ page }) => {
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage(() => socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: "yes" })));
  });
  await page.reload();
  wire = [];
  await expect(page.locator("#resume-description")).toHaveText("收到无效的连接响应");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#controls")).toBeHidden();
  await expect(page.locator("#resume")).toBeVisible();
  expect(sent()).toHaveLength(0);
});

test("the status dot distinguishes stable, slow, poor and disconnected connections", async ({ page }) => {
  let latency = 0;
  const timers = new Set();
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: true }));
        return;
      }
      const sequence = Buffer.from(message).readUInt32LE(2);
      const timer = setTimeout(() => {
        timers.delete(timer);
        socket.send(JSON.stringify({ kind: "ack", sequence, ok: true }));
      }, latency);
      timers.add(timer);
    });
  });
  try {
    await page.reload();
    const dot = page.locator("#status-dot");
    await expect(dot).toHaveAttribute("data-state", "stable");
    await expect(dot).toBeHidden();
    expect(await page.locator(".controller-header").evaluate((element) => getComputedStyle(element).borderBottomWidth)).toBe("0px");
    // A single isolated Wi-Fi spike must not flash the yellow unstable indicator.
    latency = 140;
    await page.waitForTimeout(300);
    latency = 10;
    await page.waitForTimeout(300);
    await expect(dot).toHaveAttribute("data-state", "stable");
    await expect(dot).toBeHidden();
    latency = 180;
    await expect(dot).toHaveAttribute("data-state", "unstable");
    await expect(dot).toBeVisible();
    const slowColor = await dot.evaluate((element) => getComputedStyle(element).backgroundColor);
    latency = 360;
    await expect(dot).toHaveAttribute("data-state", "poor");
    await expect(dot).toBeVisible();
    const poorColor = await dot.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(slowColor).not.toBe(poorColor);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await expect(dot).toHaveAttribute("data-state", "suspended");
    await expect(dot).toBeVisible();
    await expect(page.locator("#resume")).toBeVisible();
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
});

test("visual viewport resizing and panning keep typing and common actions reachable", async ({ page }) => {
  await page.locator("#text").focus();
  await page.evaluate(() => {
    const viewport = window.visualViewport;
    Object.defineProperty(viewport, "height", { configurable: true, value: 300 });
    Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 75 });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  });
  await expect(page.locator("#app")).toHaveAttribute("data-tight", "true");
  const bounds = await page.locator("#app").boundingBox();
  expect(bounds.height).toBeCloseTo(300, 0);
  expect(bounds.y).toBeCloseTo(75, 0);
  await assertFits(page);
});

test("IME composition and the phone's Enter only edit the local draft", async ({ page }) => {
  const textarea = page.locator("#text");
  await textarea.fill("你好 👋");
  await textarea.dispatchEvent("compositionstart", { data: "你" });
  await expect(page.locator("#send-text")).toBeDisabled();
  await expect(page.locator("#send-enter")).toBeDisabled();
  await expect(page.getByRole("button", { name: "电脑回车", exact: true })).toBeDisabled();
  await textarea.dispatchEvent("compositionend", { data: "你好" });
  await expect(page.locator("#send-text")).toBeEnabled();
  await textarea.press("End");
  await textarea.press("Enter");
  await expect(textarea).toHaveValue("你好 👋\n");
  expect(sent()).toEqual([]);
  await page.locator("#send-text").tap();
  await expect(textarea).toHaveValue("");
  await expect(textarea).toBeFocused();
  await expect(page.locator("#input-result")).toHaveText("已发送文本");
  expect(sent().filter((entry) => entry.opcode === 3).map((entry) => entry.text)).toEqual(["你好 👋\n"]);
});

test("the text limit indicator only appears when the draft exceeds the UTF-8 limit", async ({ page }) => {
  const text = page.locator("#text");
  const count = page.locator("#text-count");
  await expect(count).toBeHidden();
  await text.fill("你".repeat(5500));
  await expect(count).toBeVisible();
  await expect(text).toHaveClass(/over-limit/);
  await expect(page.locator("#send-text")).toBeDisabled();
  await text.fill("继续输入");
  await expect(count).toBeHidden();
  await expect(text).not.toHaveClass(/over-limit/);
  await expect(page.locator("#send-text")).toBeEnabled();
});

test("send and Enter waits for text ACK, then sends one Enter and retains input focus", async ({ page }) => {
  const textarea = page.locator("#text");
  await textarea.fill("执行这一条");
  await page.locator("#send-enter").tap();
  await expect(page.locator("#input-result")).toHaveText("已发送文本并回车");
  await expect(textarea).toHaveValue("");
  await expect(textarea).toBeFocused();
  const commands = sent();
  expect(commands.map((entry) => entry.opcode)).toEqual([3, 6]);
  expect(commands[0].text).toBe("执行这一条");
  expect(commands[1].keys).toEqual([40]);
  const textAck = wire.findIndex((entry) => entry.direction === "ack" && entry.sequence === commands[0].sequence);
  const enter = wire.indexOf(commands[1]);
  expect(textAck).toBeGreaterThanOrEqual(0);
  expect(enter).toBeGreaterThan(textAck);
});

for (const action of ["send-text", "send-enter"]) {
  test(`${action} restores typing during the tap even if the browser focused the button`, async ({ page }) => {
    const textarea = page.locator("#text");
    const button = page.locator(`#${action}`);
    await textarea.fill("第一条");
    await button.focus();
    await expect(textarea).not.toBeFocused();
    await button.tap();
    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
    await page.keyboard.insertText("第二条");
    await expect(textarea).toHaveValue("第二条");
    await button.tap();
    await expect(textarea).toHaveValue("");
    await expect(textarea).toBeFocused();
    expect(sent().filter((entry) => entry.opcode === 3).map((entry) => entry.text)).toEqual(["第一条", "第二条"]);
  });
}

test("remote undo, backspace and Enter do not dismiss typing or modify the local draft", async ({ page }) => {
  const buttons = await page.locator(".action-dock button").evaluateAll((elements) => elements.map((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return { left: rect.left, right: rect.right, border: parseFloat(style.borderLeftWidth), background: style.backgroundImage !== "none" || style.backgroundColor !== "rgba(0, 0, 0, 0)" };
  }));
  expect(buttons).toHaveLength(3);
  for (const [index, button] of buttons.entries()) {
    expect(button.border).toBeGreaterThan(0);
    expect(button.background).toBe(true);
    if (index) expect(button.left - buttons[index - 1].right).toBeGreaterThanOrEqual(6);
  }
  const textarea = page.locator("#text");
  await textarea.fill("尚未发送的草稿");
  await page.getByRole("button", { name: "电脑撤销", exact: true }).tap();
  await expect(textarea).toBeFocused();
  await page.getByRole("button", { name: "电脑退格", exact: true }).tap();
  await expect(textarea).toBeFocused();
  await page.getByRole("button", { name: "电脑回车", exact: true }).tap();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue("尚未发送的草稿");
  const commands = sent();
  expect(commands.map((entry) => entry.opcode)).toEqual([6, 1, 2, 1, 2]);
  expect(commands[0].keys).toEqual([process.platform === "darwin" ? 227 : 224, 29]);
  expect(commands.slice(1).map((entry) => entry.keys)).toEqual([[42], [42], [40], [40]]);
});

test("an Enter failure after text ACK never restores or retries the already sent draft", async ({ page }) => {
  const commands = [];
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: true }));
        return;
      }
      const bytes = Buffer.from(message);
      const opcode = bytes[1];
      const sequence = bytes.readUInt32LE(2);
      if (opcode !== 5) commands.push(opcode);
      socket.send(JSON.stringify({ kind: "ack", sequence, ok: opcode !== 6, error: opcode === 6 ? "Enter failed" : undefined }));
    });
  });
  await page.reload();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await page.locator("#text").fill("只能发送一次");
  await page.locator("#send-enter").tap();
  await expect(page.locator("#notice")).toContainText("文本已发送，回车");
  await expect(page.locator("#text")).toHaveValue("");
  expect(commands).toEqual([3, 6]);
});

test("a failed text submission never sends Enter or discards the draft", async ({ page }) => {
  const commands = [];
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: true }));
        return;
      }
      const bytes = Buffer.from(message);
      const opcode = bytes[1];
      const sequence = bytes.readUInt32LE(2);
      if (opcode !== 5) commands.push(opcode);
      socket.send(JSON.stringify({ kind: "ack", sequence, ok: opcode !== 3, error: opcode === 3 ? "Text input failed; result may be partial" : undefined }));
    });
  });
  await page.reload();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await page.locator("#text").fill("需要保留的草稿");
  await page.locator("#send-enter").tap();
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#resume-description")).toHaveText("电脑端输入失败");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#text")).toHaveValue("需要保留的草稿");
  expect(commands).toEqual([3]);
});

test("sticky modifiers, pointer cancellation and emergency release remain synchronized across tabs", async ({ page }) => {
  await page.locator("#tab-control").click();
  const control = page.locator('#modifiers [data-modifier="224"]');
  await control.click();
  await expect(control).toHaveAttribute("aria-pressed", "true");
  await page.locator("#tab-input").click();
  await page.locator("#text").fill("不能带 Ctrl 提交");
  await expect(page.locator("#send-text")).toBeDisabled();
  await expect(page.locator("#release")).toContainText("1");
  await page.locator("#release").tap();
  await expect(page.locator("#send-text")).toBeEnabled();
  await page.locator("#tab-control").click();
  await expect(control).toHaveAttribute("aria-pressed", "false");
  const arrow = page.locator('#panel-control [data-key="82"]');
  await arrow.evaluate((element) => {
    element.addEventListener("pointerdown", (event) => {
      element.dataset.activePointer = String(event.pointerId);
    }, { once: true });
  });
  const bounds = await arrow.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect(arrow).toHaveClass(/pressed/);
  await arrow.dispatchEvent("pointercancel", {
    pointerId: Number(await arrow.getAttribute("data-active-pointer")),
    button: 0, pointerType: "mouse",
  });
  await expect(arrow).not.toHaveClass(/pressed/);
  await page.mouse.up();
  await page.locator('[data-shortcut="copy"]').click();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
});

test("native keyboard dismissal and window blur preserve the connection and draft", async ({ page }) => {
  const textarea = page.locator("#text");
  await textarea.fill("收起后继续发送");
  await expect(page.locator(".send-actions button")).toHaveCount(4);
  await textarea.evaluate((element) => element.blur());
  await expect(textarea).not.toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => sent().some((entry) => entry.opcode === 4)).toBe(true);
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await expect(page.locator("#controls")).toBeVisible();
  await expect(page.locator("#resume")).toBeHidden();
  await expect(textarea).toHaveValue("收起后继续发送");
  await page.locator("#send-text").tap();
  await expect(textarea).toHaveValue("");
  await expect(textarea).toBeFocused();
  expect(sent().filter((entry) => entry.opcode === 3).map((entry) => entry.text)).toEqual(["收起后继续发送"]);
});

test("window blur releases held controls without disconnecting", async ({ page }) => {
  await page.locator("#tab-control").click();
  const control = page.locator('#modifiers [data-modifier="224"]');
  await control.tap();
  await expect(control).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(control).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#release-count")).toBeHidden();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(4);
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await page.locator('[data-shortcut="copy"]').tap();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(6);
});

test("modifier toggles and window blur keep held status in top-right release without leaking bottom hints", async ({ page }) => {
  await page.locator("#tab-control").click();
  const modifier = page.locator('#modifiers [data-modifier="224"]');
  await modifier.tap();
  await expect(page.locator("#release-count")).toHaveText("1");
  await expect(page.locator("#release")).toHaveAttribute("title", /Ctrl/);
  await modifier.tap();
  await page.locator("#tab-input").click();
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#input-feedback")).not.toContainText("手机键盘回车 = 草稿换行");
  await expect(page.locator("#input-surface")).toHaveAttribute("data-feedback", "false");

  await page.locator("#text").fill("保留草稿");
  await page.locator("#tab-control").click();
  await modifier.tap();
  await page.locator("#tab-input").click();
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#release-count")).toHaveText("1");
  await expect(page.locator("#send-text")).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#input-feedback-text")).toBeEmpty();
  await expect(page.locator("#input-result")).toBeEmpty();
  await expect(page.locator("#release-count")).toBeHidden();
  await expect(page.locator("#send-text")).toBeEnabled();
});

test("settings and reconnect do not introduce scrolling or lose an unsent draft", async ({ page }) => {
  await page.locator("#text").fill("保留草稿");
  await page.setViewportSize({ width: 390, height: 300 });
  await page.locator("#settings-open").click();
  await expect(page.locator("#settings")).toBeVisible();
  const geometry = await page.locator("#settings").evaluate((element) => ({
    height: element.clientHeight, content: element.scrollHeight,
    top: element.getBoundingClientRect().top, bottom: element.getBoundingClientRect().bottom,
  }));
  expect(geometry.content).toBeGreaterThan(geometry.height);
  expect(geometry.top).toBeGreaterThanOrEqual(0);
  expect(geometry.bottom).toBeLessThanOrEqual(300);
  await page.locator("#settings-close").click();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#controls")).toBeHidden();
  await page.locator("#reconnect").click();
  await expect(page.locator("#controls")).toBeVisible();
  await expect(page.locator("#text")).toHaveValue("保留草稿");
});

test("backgrounding the page still suspends control", async ({ page }) => {
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#controls")).toBeHidden();
});

test("two simultaneous touches release independently", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP is required to synthesize simultaneous native touch contacts");
  await page.locator("#tab-control").click();
  const up = page.locator('#panel-control [data-key="82"]');
  const right = page.locator('#panel-control [data-key="79"]');
  const a = await up.boundingBox();
  const b = await right.boundingBox();
  const touches = [
    { x: a.x + a.width / 2, y: a.y + a.height / 2, id: 1 },
    { x: b.x + b.width / 2, y: b.y + b.height / 2, id: 2 },
  ];
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: touches });
  await expect(up).toHaveClass(/pressed/);
  await expect(right).toHaveClass(/pressed/);
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [touches[0]] });
  await expect(up).not.toHaveClass(/pressed/);
  await expect(right).toHaveClass(/pressed/);
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(right).not.toHaveClass(/pressed/);
});

test("ANSI rows retain physical staggering, modifier state and long-key proportions", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.locator("#tab-keyboard").click();
  const geometry = await page.locator("#keys-main").evaluate((keyboard) => {
    const key = (selector) => keyboard.querySelector(selector).getBoundingClientRect();
    const unit = key('[data-key="4"]').width;
    return {
      tab: key('[data-key="43"]').width / unit,
      backspace: key('[data-key="42"]').width / unit,
      enter: key('[data-key="40"]').width / unit,
      space: key('[data-key="44"]').width / unit,
      stagger: [key('[data-key="20"]').left, key('[data-key="4"]').left, key('[data-key="29"]').left],
    };
  });
  expect(geometry.tab).toBeCloseTo(1.5, 0);
  expect(geometry.backspace).toBeCloseTo(2, 0);
  expect(geometry.enter).toBeCloseTo(2.25, 0);
  expect(geometry.space).toBeCloseTo(6.25, 0);
  expect(geometry.stagger[0]).toBeLessThan(geometry.stagger[1]);
  expect(geometry.stagger[1]).toBeLessThan(geometry.stagger[2]);
  await page.locator('#keys-main [data-modifier="225"]').tap();
  await page.locator('#keys-main [data-key="4"]').tap();
  await expect(page.locator('#keys-main [data-modifier="225"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator("#release").tap();
  await expect(page.locator('#keys-main [data-modifier="225"]')).toHaveAttribute("aria-pressed", "false");
  await page.locator("#tab-aux").click();
  const numpad = page.locator(".numpad");
  const normal = await numpad.locator('[data-key="89"]').boundingBox();
  const zero = await numpad.locator('[data-key="98"]').boundingBox();
  const enter = await numpad.locator('[data-key="88"]').boundingBox();
  expect(zero.width).toBeGreaterThan(normal.width * 1.9);
  expect(enter.height).toBeGreaterThan(normal.height * 1.9);
  const enterStyles = await page.locator('#keys-main [data-key="40"], .numpad [data-key="88"]').evaluateAll((buttons) =>
    buttons.map((button) => [getComputedStyle(button).backgroundImage, getComputedStyle(button).borderColor]));
  expect(enterStyles[1]).toEqual(enterStyles[0]);
});

test("portrait uses phone-sized QWERTY keys below the touchpad with reachable symbol and function layers", async ({ page }) => {
  for (const size of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.locator("#tab-keyboard").click();
    await expect(page.locator("#keys-main")).toBeHidden();
    const keyboard = page.locator("#mobile-keyboard");
    await expect(keyboard).toBeVisible();
    const bounds = await keyboard.boundingBox();
    const pad = await page.locator("#keyboard-touchpad").boundingBox();
    await expect(page.locator(".action-dock")).toBeHidden();
    const controls = await page.locator("#controls").boundingBox();
    expect(bounds.y).toBeGreaterThan(pad.y + pad.height);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(controls.y + controls.height);
    const letters = keyboard.locator('[data-mobile-layer="letters"]');
    const q = await letters.locator('[data-key="20"]').boundingBox();
    expect(q.width).toBeGreaterThanOrEqual(24);
    expect(q.height).toBeGreaterThanOrEqual(44);
    expect(await letters.locator(".mobile-row").first().locator("button").allTextContents()).toEqual(Array.from("QWERTYUIOP"));
    await keyboard.locator('[data-key-layer="symbols"]').tap();
    await expect(keyboard.locator('[data-mobile-layer="symbols"]')).toBeVisible();
    await assertFits(page);
    await keyboard.locator('[data-key-layer="functions"]').tap();
    await expect(keyboard.locator('[data-mobile-layer="functions"]')).toBeVisible();
    await assertFits(page);
    await keyboard.locator('[data-mobile-layer="functions"] [data-key-layer="letters"]').tap();
    await expect(letters).toBeVisible();
    await assertFits(page);
  }
});

test("phone keyboard layers release a held key before hiding it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#tab-keyboard").click();
  const keyboard = page.locator("#mobile-keyboard");
  const letter = keyboard.locator('[data-mobile-layer="letters"] [data-key="4"]');
  const bounds = await letter.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(1);
  await keyboard.locator('[data-key-layer="functions"]').press("Enter");
  await expect.poll(() => sent().at(-1)?.opcode).toBe(2);
  await page.mouse.up();
  expect(sent().slice(0, 2).map(({ opcode, keys }) => [opcode, keys])).toEqual([[1, [4]], [2, [4]]]);
  await keyboard.locator('[data-mobile-layer="functions"] [data-key="69"]').tap();
  await expect.poll(() => sent().at(-1)?.keys).toEqual([69]);
  await keyboard.locator('[data-mobile-layer="functions"] [data-key-layer="letters"]').tap();
  await keyboard.locator('[data-key-layer="symbols"]').tap();
  await keyboard.locator('[data-mobile-layer="symbols"] [data-key="30"]').tap();
  await expect.poll(() => sent().at(-1)?.keys).toEqual([30]);
  await expect(page.locator("#release-count")).toBeHidden();
});

test("rotating the keyboard releases active presses but retains explicit modifiers", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#tab-keyboard").click();
  const keyboard = page.locator("#mobile-keyboard");
  const letter = keyboard.locator('[data-mobile-layer="letters"] [data-key="4"]');
  const bounds = await letter.boundingBox();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect(letter).toHaveClass(/pressed/);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator("#keys-main")).toBeVisible();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(2);
  expect(sent().at(-1)?.keys).toEqual([4]);
  await page.mouse.up();
  await expect(page.locator("#release-count")).toBeHidden();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await page.locator('#keys-main [data-modifier="225"]').tap();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(keyboard.locator('[data-mobile-layer="letters"] [data-modifier="225"]'))
    .toHaveAttribute("aria-pressed", "true");
  await page.locator("#release").tap();
});

test("touchpad taps, relative motion and explicit double click send real control frames", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  const pad = page.locator("#touchpad");
  await pad.tap();
  await expect.poll(() => sent().length).toBe(1);
  expect(sent()[0]).toMatchObject({ opcode: 11, mouse: 1, count: 1 });
  const bounds = await pad.boundingBox();
  await page.mouse.move(bounds.x + 40, bounds.y + 40);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 60);
  await page.mouse.up();
  await expect.poll(() => sent().filter((entry) => entry.opcode === 7).length).toBeGreaterThan(0);
  const moves = sent().filter((entry) => entry.opcode === 7);
  expect(moves.reduce((sum, entry) => sum + entry.delta[0], 0)).toBe(60);
  expect(moves.reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(30);
  await page.locator("#mouse-double").tap();
  await expect.poll(() => sent().at(-1)?.count).toBe(2);
  expect(sent().at(-1)).toMatchObject({ opcode: 11, mouse: 1, count: 2 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("movement and scrolling reach the transport without waiting for a display frame", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 1;
    window.cancelAnimationFrame = () => {};
  });
  const pad = page.locator("#touchpad");
  const bounds = await pad.boundingBox();
  await page.mouse.move(bounds.x + 60, bounds.y + 60);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 60);
  await expect.poll(() => sent().some((entry) => entry.opcode === 7)).toBe(true);
  await page.mouse.up();
  await pad.dispatchEvent("wheel", { deltaY: 12 });
  await expect.poll(() => sent().some((entry) => entry.opcode === 10)).toBe(true);
  expect(sent().find((entry) => entry.opcode === 7).delta).toEqual([30, 0]);
  expect(sent().find((entry) => entry.opcode === 10).delta).toEqual([0, 12]);
});

test("pointer motion does not rewrite keyboard controls or text counters", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  await page.evaluate(() => {
    window.pointerUiWrites = 0;
    const observer = new MutationObserver((records) => { window.pointerUiWrites += records.length; });
    observer.observe(document.querySelector("#controls"), {
      subtree: true, attributes: true, attributeFilter: ["disabled"],
    });
    observer.observe(document.querySelector("#text-count"), { childList: true });
  });
  const pad = await page.locator("#touchpad").boundingBox();
  await page.mouse.move(pad.x + 60, pad.y + 60);
  await page.mouse.down();
  for (let index = 1; index <= 5; index++) {
    await page.mouse.move(pad.x + 60 + (index % 2 ? 20 : 0), pad.y + 60);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  await page.mouse.up();
  await expect.poll(() => sent().some((entry) => entry.opcode === 7)).toBe(true);
  expect(await page.evaluate(() => window.pointerUiWrites)).toBe(0);
});

test("long-press dragging flushes motion before releasing and cancellation does not click", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  const pad = page.locator("#touchpad");
  await pad.evaluate((element) => element.addEventListener("pointerdown", (event) => {
    element.dataset.pointer = String(event.pointerId);
  }));
  const bounds = await pad.boundingBox();
  const x = bounds.x + 70;
  const y = bounds.y + 70;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(pad).toHaveClass(/dragging/);
  await page.mouse.move(x + 25, y + 15);
  await page.mouse.up();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  expect(sent()[0]).toMatchObject({ opcode: 8, mouse: 1 });
  expect(sent().some((entry) => entry.opcode === 7)).toBe(true);
  expect(sent().at(-1)).toMatchObject({ opcode: 9, mouse: 1 });
  await page.mouse.down();
  await expect(pad).toHaveClass(/dragging/);
  await pad.dispatchEvent("pointercancel", { pointerId: Number(await pad.getAttribute("data-pointer")) });
  await expect(pad).not.toHaveClass(/dragging/);
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  await page.mouse.up();
  expect(sent().filter((entry) => entry.opcode === 11)).toEqual([]);
  await expect(page.locator("#release-count")).toBeHidden();
});

test("two-finger scroll and right click never become one-finger cursor jumps", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP is required for native two-finger contacts");
  await page.locator("#tab-touchpad").click();
  const bounds = await page.locator("#touchpad").boundingBox();
  const points = [
    { x: bounds.x + 80, y: bounds.y + 100, id: 1 },
    { x: bounds.x + 150, y: bounds.y + 100, id: 2 },
  ];
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points });
  await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: points.map((point) => ({ ...point, y: point.y - 40 })) });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [points[0]] });
  await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...points[1], x: points[1].x + 40, y: points[1].y - 60 }] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => sent().filter((entry) => entry.opcode === 10).length).toBeGreaterThan(0);
  expect(sent().filter((entry) => entry.opcode === 10).reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(40);
  expect(sent().some((entry) => entry.opcode === 7 || entry.opcode === 11)).toBe(false);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => sent().at(-1)?.opcode).toBe(11);
  expect(sent().at(-1)).toMatchObject({ mouse: 2, count: 1 });
});

test("two-finger touch-event batches scroll up and down on both touchpads", async ({ page }) => {
  for (const [mode, id] of [["touchpad", "touchpad"], ["keyboard", "keyboard-touchpad"]]) {
    await page.locator(`#tab-${mode}`).click();
    const before = sent().length;
    await page.locator(`#${id}`).evaluate(async (element) => {
      const bounds = element.getBoundingClientRect();
      const contacts = (offset) => [1, 2].map((identifier) => ({
        identifier, target: element,
        clientX: bounds.left + 50 + identifier * 35, clientY: bounds.top + 80 + offset,
      }));
      const dispatch = (type, touches, changedTouches = touches) => {
        // Mobile WebKit does not expose a constructible Touch; provide the same contact snapshots.
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          touches: { value: touches }, targetTouches: { value: touches }, changedTouches: { value: changedTouches },
        });
        element.dispatchEvent(event);
      };
      dispatch("touchstart", contacts(0));
      dispatch("touchmove", contacts(-40));
      await new Promise(requestAnimationFrame);
      dispatch("touchmove", contacts(-10));
      await new Promise(requestAnimationFrame);
      dispatch("touchend", [], contacts(-10));
    });
    await expect.poll(() => sent().slice(before).filter((entry) => entry.opcode === 10)
      .reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(10);
    const commands = sent().slice(before);
    expect(commands.every((entry) => entry.opcode === 10)).toBe(true);
    expect(commands.some((entry) => entry.delta[1] > 0)).toBe(true);
    expect(commands.some((entry) => entry.delta[1] < 0)).toBe(true);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  }
});

test("a staggered flick glides on the wire until changing tabs", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  const contacts = (y) => [[1, 50, y], [2, 90, y]];
  const frame = () => page.evaluate(() => new Promise(requestAnimationFrame));
  const scrollCount = () => sent().filter((entry) => entry.opcode === 10).length;
  await touchSnapshot(page, "#touchpad", "touchstart", contacts(120));
  for (let i = 1; i <= 5; i++) {
    await frame();
    await touchSnapshot(page, "#touchpad", "touchmove", contacts(120 - i * 12));
  }
  const before = scrollCount();
  const [first, second] = contacts(60);
  await touchSnapshot(page, "#touchpad", "touchend", [second], [first]);
  await expect.poll(scrollCount).toBeGreaterThan(before + 2);
  await touchSnapshot(page, "#touchpad", "touchend", [], [second]);
  await page.locator("#tab-keyboard").click();
  await frame();
  const stopped = scrollCount();
  for (let i = 0; i < 6; i++) await frame();
  expect(scrollCount()).toBe(stopped);
});

test("touchpad wheel gestures scroll without highlighting the pressed surface", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  const pad = page.locator("#touchpad");
  const appearance = () => pad.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.backgroundImage, style.boxShadow,
      getComputedStyle(element, "::after").opacity];
  });
  const initial = await appearance();
  const bounds = await pad.boundingBox();
  await page.mouse.move(bounds.x + 80, bounds.y + 80);
  await page.mouse.down();
  expect(await appearance()).toEqual(initial);
  await expect(pad).toHaveClass(/dragging/);
  expect(await appearance()).toEqual(initial);
  await expect(pad).toHaveCSS("border-top-color", "rgb(142, 171, 201)");
  await page.mouse.up();
  await pad.dispatchEvent("wheel", { deltaY: 120, deltaMode: 0 });
  await expect.poll(() => sent().filter((entry) => entry.opcode === 10)
    .reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(120);
  await pad.dispatchEvent("wheel", { deltaY: -80, deltaMode: 0 });
  await expect.poll(() => sent().filter((entry) => entry.opcode === 10)
    .reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(40);
  await pad.dispatchEvent("wheel", { deltaY: 3, deltaMode: 1 });
  await expect.poll(() => sent().filter((entry) => entry.opcode === 10)
    .reduce((sum, entry) => sum + entry.delta[1], 0)).toBe(88);
  expect(await appearance()).toEqual(initial);
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("the keyboard touchpad works and changing tabs releases an active drag", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#tab-keyboard").click();
  const pad = page.locator("#keyboard-touchpad");
  await pad.tap();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(11);
  const bounds = await pad.boundingBox();
  await page.mouse.move(bounds.x + 50, bounds.y + 50);
  await page.mouse.down();
  await expect(pad).toHaveClass(/dragging/);
  await page.locator("#tab-touchpad").press("Enter");
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  await page.mouse.up();
  expect(sent().map((entry) => entry.opcode)).toEqual([11, 8, 9]);
  await expect(page.locator("#release-count")).toBeHidden();
});

test("separate mouse buttons flush the other finger's final motion before releasing", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP is required for independent button and touchpad contacts");
  await page.locator("#tab-touchpad").click();
  const button = await page.locator('#panel-touchpad [data-mouse="1"]').boundingBox();
  const pad = await page.locator("#touchpad").boundingBox();
  const first = { x: button.x + button.width / 2, y: button.y + button.height / 2, id: 1 };
  const second = { x: pad.x + 80, y: pad.y + 80, id: 2 };
  // Stalled rendering must not delay motion or reorder the button boundary.
  await page.evaluate(() => {
    window.requestAnimationFrame = () => 1;
    window.cancelAnimationFrame = () => {};
  });
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first] });
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [first, second] });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove", touchPoints: [first, { ...second, x: second.x + 20, y: second.y + 10 }],
  });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => sent().at(-1)?.opcode).toBe(9);
  expect(sent().map((entry) => entry.opcode)).toEqual([8, 7, 9]);
  expect(sent()[1].delta).toEqual([30, 15]);
  await expect(page.locator("#release-count")).toBeHidden();
});

for (const rejection of ["unauthorized", "auth-close"]) {
  test(`${rejection} clears stale credentials and returns directly to accessible pairing`, async ({ page }) => {
    await page.routeWebSocket("**/ws/control", (socket) => {
      socket.onMessage(() => {
        if (rejection === "auth-close") socket.close({ code: 4401, reason: "unauthorized" });
        else socket.send(JSON.stringify({ kind: "error", error: rejection }));
      });
    });
    await page.reload();
    await expect(page.locator("#pairing")).toBeVisible();
    await expect(page.locator("#pairing")).toBeFocused();
    await expect(page.locator("#resume")).toBeHidden();
    await expect(page.locator("#connecting")).toBeHidden();
    await expect(page.locator("#notice")).toHaveAttribute("data-severity", "error");
    await expect(page.locator("#notice-text")).toContainText("连接凭证已失效");
    expect(await page.evaluate(() => sessionStorage.getItem("nearby-token"))).toBeNull();
    await page.reload();
    await expect(page.locator("#pairing")).toBeVisible();
    await expect(page.locator("#forget")).toBeHidden();
  });
}

test("connecting has focus and progress, cancellation returns to resume, and re-pair is always reachable", async ({ page }) => {
  await page.routeWebSocket("**/ws/control", () => {});
  await page.reload();
  await expect(page.locator("#connecting")).toBeVisible();
  await expect(page.locator("#connecting")).toBeFocused();
  for (const id of ["pairing", "resume", "controls"]) await expect(page.locator(`#${id}`)).toBeHidden();
  await expect(page.locator("#status-dot")).toHaveAttribute("data-state", "connecting");
  await page.locator("#connect-cancel").click();
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#resume")).toBeFocused();
  await expect(page.locator("#notice")).toBeHidden();
  expect(await page.evaluate(() => !!sessionStorage.getItem("nearby-token"))).toBe(true);
  await page.locator("#repair").click();
  await expect(page.locator("#pairing")).toBeVisible();
  await expect(page.locator("#pairing")).toBeFocused();
  expect(await page.evaluate(() => sessionStorage.getItem("nearby-token"))).toBeNull();
});

test("a connection timeout leaves a concise resume message without an extra top notice", async ({ page }) => {
  await page.routeWebSocket("**/ws/control", () => {});
  await page.clock.install();
  await page.reload();
  await expect(page.locator("#connecting")).toBeVisible();
  await page.clock.fastForward(4100);
  await expect(page.locator("#connecting")).toBeHidden();
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#resume-title")).toHaveText("连接已断开");
  await expect(page.locator("#resume-description")).toHaveText("连接超时");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#repair")).toBeVisible();
});

test("empty pairing input is localized and the pairing form stays busy until HTTP completes", async ({ page }) => {
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(server.origin);
  await page.locator("#pair-link").press("Enter");
  await expect(page.locator("#notice-text")).toHaveText("请输入配对链接或密钥");
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "warn");
  await page.locator("#notice-close").click();
  await page.evaluate(() => {
    window.fetch = () => new Promise((resolve) => {
      window.finishPair = () => resolve(new Response("pairing link used or invalid", { status: 401 }));
    });
  });
  await page.locator("#pair-link").fill("invalid-key");
  await page.locator("#pair-link").press("Enter");
  await expect(page.locator("#pair-submit")).toBeDisabled();
  await expect(page.locator("#pair-submit")).toHaveText("正在配对…");
  await expect(page.locator("#pairing")).toBeVisible();
  await page.evaluate(() => window.finishPair());
  await expect(page.locator("#pair-submit")).toBeEnabled();
  await expect(page.locator("#pair-submit")).toHaveText("配对并连接");
  await expect(page.locator("#notice-text")).toHaveText("配对链接或密钥无效或已使用");
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "error");
});

test("busy and replaced connections show concise resume copy without an extra top notice or discarding credentials", async ({ page }) => {
  let reason = "another controller is active";
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage(() => socket.send(JSON.stringify({ kind: "error", error: reason })));
  });
  await page.reload();
  await expect(page.locator("#resume")).toBeVisible();
  await expect(page.locator("#resume-description")).toHaveText("已有其他设备正在控制");
  await expect(page.locator("#notice")).toBeHidden();
  expect(await page.evaluate(() => !!sessionStorage.getItem("nearby-token"))).toBe(true);
  reason = "connection replaced";
  await page.locator("#reconnect").click();
  await expect(page.locator("#resume-description")).toHaveText("控制连接已被替换");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#repair")).toBeVisible();
});

test("background events preserve an existing disconnect reason and offline resume state", async ({ page }) => {
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage(() => socket.send(JSON.stringify({ kind: "error", error: "another controller is active" })));
  });
  await page.reload();
  await expect(page.locator("#resume-description")).toHaveText("已有其他设备正在控制");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#status-dot")).toHaveAttribute("data-state", "offline");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
  });
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#status-dot")).toHaveAttribute("data-state", "offline");
  await expect(page.locator("#resume-title")).toHaveText("连接已断开");
  await expect(page.locator("#resume-description")).toHaveText("已有其他设备正在控制");
});

test("background events leave pairing settings open before a connection exists", async ({ page }) => {
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(server.origin);
  await expect(page.locator("#pairing")).toBeVisible();
  await page.locator("#settings-open").click();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
  });
  await expect(page.locator("#settings")).toBeVisible();
  await expect(page.locator("#status-dot")).toHaveAttribute("data-state", "idle");
});

test("surface segments are idempotent and keyboard accessible with a calm pointer badge", async ({ page }) => {
  const text = page.locator("#text");
  const pointer = page.locator("#surface-pointer");
  await text.fill("可以始终看清的草稿");
  const initial = await text.boundingBox();
  await page.locator("#surface-text").tap();
  await expect(page.locator("#input-touchpad")).toBeHidden();
  await expect(page.locator("#surface-toggle")).toHaveAttribute("role", "radiogroup");
  await pointer.tap();
  await expect(page.locator("#pointer-badge")).toBeVisible();
  await expect(page.locator("#input-touchpad")).toHaveAttribute("tabindex", "0");
  await pointer.tap();
  await expect(pointer).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#input-touchpad")).toBeVisible();
  await pointer.press("ArrowLeft");
  await expect(page.locator("#surface-text")).toBeFocused();
  await expect(page.locator("#surface-text")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#input-touchpad")).toHaveAttribute("tabindex", "-1");
  await expect(page.locator("#pointer-badge")).toBeHidden();
  await expect(text).toHaveValue("可以始终看清的草稿");
  expect(await text.boundingBox()).toEqual(initial);
  expect(sent()).toEqual([]);
});

test("held keys use top-right release with focus preservation and no bottom held banner", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator("#tab-control").click();
  await page.locator('#modifiers [data-modifier="227"]').tap();
  await page.locator("#tab-input").click();
  await page.locator("#text").fill("保留这段草稿");
  const before = await page.locator("#text").boundingBox();
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#send-text")).toBeDisabled();
  await expect(page.locator("#release-count")).toHaveText("1");
  await expect(page.locator("#release")).toHaveAttribute("aria-label", "释放所有按键（已按住 1 个）");
  await expect(page.locator("#release")).toHaveAttribute("title", new RegExp(`已按住 ${process.platform === "darwin" ? "⌘" : "Win"}`));
  await assertFits(page);
  await page.locator("#release").tap();
  await expect(page.locator("#send-text")).toBeEnabled();
  await expect(page.locator("#text")).toBeFocused();
  await expect(page.locator("#text")).toHaveValue("保留这段草稿");
  expect(await page.locator("#text").boundingBox()).toEqual(before);
  await page.locator("#send-text").tap();
  await expect(page.locator("#input-feedback")).toContainText("已发送");
  expect(await page.locator("#text").boundingBox()).toEqual(before);
});

test("inline feedback reserves padding only when visible and keeps short editors usable", async ({ page }) => {
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#text")).toHaveCSS("padding-bottom", "18px");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator("#text")).toHaveCSS("padding-bottom", "12px");
  await page.locator("#text").fill("短视口测试");
  await page.locator("#send-text").tap();
  for (const [width, height, padding] of [[390, 844, 44], [844, 390, 40], [844, 320, 12], [844, 280, 12], [844, 230, 12]]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator("#input-feedback")).toBeVisible();
    await expect(page.locator("#input-surface")).toHaveAttribute("data-feedback", "true");
    await expect(page.locator("#text")).toHaveCSS("padding-bottom", `${padding}px`);
    await expect(page.locator("#text")).toHaveCSS("scroll-padding-bottom", `${padding}px`);
    await assertFits(page);
  }
});

test("the navigation panel labels the keyboard Home key separately from TV Home", async ({ page }) => {
  await page.locator("#tab-control").click();
  const home = page.locator("#panel-control").getByRole("button", { name: "Home", exact: true });
  await expect(home).toHaveAttribute("data-key", "74");
  await home.tap();
  await expect.poll(() => sent().slice(-2).map(({ opcode, keys }) => ({ opcode, keys })))
    .toEqual([{ opcode: 1, keys: [74] }, { opcode: 2, keys: [74] }]);
  await page.locator("#tab-remote").click();
  await expect(page.locator("#panel-remote").getByRole("button", { name: "主页", exact: true }))
    .toHaveAttribute("data-tap-key", "74");
});

test("keyboard and remote reclaim the dock while portrait tools retain Undo and distinct locked modifiers", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.locator("#tab-keyboard").click();
  await expect(page.locator(".action-dock")).toBeHidden();
  const tools = page.locator(".mobile-tools");
  expect((await tools.boundingBox()).height).toBeGreaterThanOrEqual(38);
  await tools.locator('[data-shortcut="undo"]').tap();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(6);
  expect(sent().at(-1).keys).toEqual([process.platform === "darwin" ? 227 : 224, 29]);
  const control = tools.locator('[data-modifier="224"]');
  await control.tap();
  await expect(control).toHaveAttribute("aria-pressed", "true");
  const style = await control.evaluate((element) => ({
    border: getComputedStyle(element).borderColor,
    dot: getComputedStyle(element, "::after").backgroundColor,
  }));
  expect(style.border).toBe("rgb(157, 207, 245)");
  expect(style.dot).toBe("rgb(178, 221, 255)");
  await assertFits(page);
  await page.locator("#release").tap();
  await page.locator("#tab-remote").click();
  await expect(page.locator(".action-dock")).toBeHidden();
  await page.locator("#tab-input").click();
  await expect(page.locator(".action-dock")).toBeVisible();
});

test("remote backward and forward repeat on hold, release cleanly, and stay grouped in short landscape", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 230 });
  await page.locator("#tab-remote").click();
  const geometry = await page.locator(".remote-media button").evaluateAll((buttons) =>
    buttons.map((button) => ({ top: button.getBoundingClientRect().top, bottom: button.getBoundingClientRect().bottom })));
  expect(new Set(geometry.map(({ top }) => top)).size).toBe(1);
  expect(new Set(geometry.map(({ bottom }) => bottom)).size).toBe(1);
  for (const key of [80, 79]) {
    const button = page.locator(`.remote-media [data-key="${key}"]`);
    const rect = await button.boundingBox();
    await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await page.mouse.down();
    await expect(button).toHaveClass(/pressed/);
    await expect.poll(() => (server.errors().match(new RegExp(`key=${key} down=true`, "g")) || []).length).toBeGreaterThanOrEqual(2);
    await page.locator("#tab-input").press("Enter");
    await expect.poll(() => sent().at(-1)).toMatchObject({ opcode: 2, keys: [key] });
    await page.mouse.up();
    await page.locator("#tab-remote").click();
  }
  await assertFits(page);
});

test("settings uses scrollable 44px targets, closes on backdrop, and resets two-step forget confirmation", async ({ page }) => {
  await page.locator("#text").fill("忘记配对也保留草稿");
  await page.setViewportSize({ width: 390, height: 280 });
  await page.locator("#settings-open").click();
  await expect(page.locator("#settings")).toHaveCSS("overflow-y", "auto");
  const targets = await page.locator("#settings button, #settings select").evaluateAll((elements) =>
    elements.filter((element) => element.getBoundingClientRect().height > 0).map((element) => element.getBoundingClientRect().height));
  expect(Math.min(...targets)).toBeGreaterThanOrEqual(44);
  await page.locator("#forget").click();
  await expect(page.locator("#forget-confirmation")).toBeVisible();
  expect(await page.evaluate(() => !!sessionStorage.getItem("nearby-token"))).toBe(true);
  await page.locator("#forget-cancel").click();
  await expect(page.locator("#forget-confirmation")).toBeHidden();
  await page.locator("#forget").click();
  await page.mouse.click(1, 1);
  await expect(page.locator("#settings")).not.toBeVisible();
  await page.locator("#settings-open").click();
  await expect(page.locator("#forget-confirmation")).toBeHidden();
  await page.locator("#forget").click();
  await page.clock.install();
  await page.locator("#forget-confirm").click();
  await expect(page.locator("#pairing")).toBeVisible();
  await expect(page.locator("#pairing")).toBeFocused();
  await expect(page.locator("#text")).toHaveValue("忘记配对也保留草稿");
  await expect(page.locator("#notice-text")).not.toContainText("--key");
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "info");
  await page.clock.fastForward(3100);
  await expect(page.locator("#notice")).toBeHidden();
});

test("forgetting while text and key commands are in flight preserves the intentional info toast", async ({ page }) => {
  let textPending = false;
  let keyPending = false;
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(JSON.stringify({ kind: "ready", platform: "macos", dry_run: true }));
        return;
      }
      const frame = Buffer.from(message);
      if (frame[1] === 3) textPending = true;
      else if (frame[1] === 1) keyPending = true;
      else socket.send(JSON.stringify({ kind: "ack", sequence: frame.readUInt32LE(2), ok: true }));
    });
  });
  await page.reload();
  await expect(page.locator("#controls")).toBeVisible();
  const now = new Date();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now);
  await page.locator("#tab-control").click();
  await page.locator('#modifiers [data-modifier="224"]').tap();
  await page.locator('#modifiers [data-modifier="224"]').tap();
  await expect.poll(() => keyPending).toBe(true);
  await page.locator("#tab-input").click();
  await page.locator("#text").fill("主动断开仍保留草稿");
  await page.locator("#send-text").tap();
  await expect.poll(() => textPending).toBe(true);
  await expect(page.locator("#input-feedback")).toContainText("正在发送");
  await page.locator("#settings-open").click();
  await page.locator("#forget").click();
  await page.locator("#forget-confirm").click();
  await expect(page.locator("#pairing")).toBeVisible();
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "info");
  await expect(page.locator("#notice-text")).toContainText("已忘记此配对");
  await expect(page.locator("#notice-text")).not.toContainText("；未确认输入");
  await expect(page.locator("#input-feedback")).toBeHidden();
  await expect(page.locator("#text")).toHaveValue("主动断开仍保留草稿");
  await page.clock.fastForward(500);
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "info");
  await expect(page.locator("#notice-text")).toContainText("已忘记此配对");
});

test("clearing a pairing with blocked session storage does not warn about saving credentials", async ({ page }) => {
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.locator("#resume")).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });
  });
  await page.locator("#repair").click();
  await expect(page.locator("#pairing")).toBeVisible();
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#notice-text")).not.toContainText("无法保存配对凭证");
});

test("pointer preferences persist locally and apply to the shared, main and keyboard touchpads", async ({ page }) => {
  await page.locator("#settings-open").click();
  await expect(page.locator(".gesture-guide")).toContainText("双指滑动 · 滚轮");
  await page.locator("#pointer-sensitivity").selectOption("1");
  await page.locator("#scroll-direction").selectOption("traditional");
  await page.locator("#settings-close").click();
  await page.reload();
  await expect(page.locator("#status")).toHaveText("已连接电脑");
  await expect(page.locator("#pointer-sensitivity")).toHaveValue("1");
  await expect(page.locator("#scroll-direction")).toHaveValue("traditional");
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [mode, selector] of [["input", "#input-touchpad"], ["touchpad", "#touchpad"], ["keyboard", "#keyboard-touchpad"]]) {
    await page.locator(`#tab-${mode}`).click();
    if (mode === "input") await page.locator("#surface-pointer").tap();
    const before = sent().length;
    await touchSnapshot(page, selector, "touchstart", [[1, 40, 50]]);
    await touchSnapshot(page, selector, "touchmove", [[1, 60, 50]]);
    await touchSnapshot(page, selector, "touchend", [], [[1, 60, 50]]);
    await expect.poll(() => sent().slice(before).filter(({ opcode }) => opcode === 7)
      .reduce((sum, { delta }) => sum + delta[0], 0)).toBe(20);
    await touchSnapshot(page, selector, "touchstart", [[2, 40, 50], [3, 80, 50]]);
    await touchSnapshot(page, selector, "touchmove", [[2, 40, 70], [3, 80, 70]]);
    await touchSnapshot(page, selector, "touchend", [], [[2, 40, 70], [3, 80, 70]]);
    await expect.poll(() => sent().slice(before).filter(({ opcode }) => opcode === 10)
      .reduce((sum, { delta }) => sum + delta[1], 0)).toBe(20);
  }
});

test("dry-run, connection names, suspended copy and persistent error severity are accessible", async ({ page }) => {
  await expect(page.locator("#dry-run")).toBeVisible();
  await expect(page.locator("#settings-open")).toHaveAttribute("aria-label", /设置（已连接 · 良好/);
  await expect(page.locator("#connection-detail")).toContainText(process.platform === "darwin" ? "macOS" : "Windows");
  const placeholderContrast = await page.locator("#text").evaluate((element) => {
    const luminance = (color) => {
      const rgb = color.match(/\d+/g).slice(0, 3).map((value) => Number(value) / 255)
        .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
    };
    const foreground = luminance(getComputedStyle(element, "::placeholder").color);
    const background = luminance(getComputedStyle(element).backgroundColor);
    return (foreground + 0.05) / (background + 0.05);
  });
  expect(placeholderContrast).toBeGreaterThanOrEqual(4.5);
  await page.locator("#settings-open").click();
  await expect(page.locator("#connection-security")).toHaveText("HTTP 未加密，仅用于可信 Wi-Fi。");
  await page.locator("#settings-close").click();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.locator("#resume-title")).toHaveText("控制已暂停");
  await expect(page.locator("#resume-description")).toHaveText("已切到后台");
  await expect(page.locator("#notice")).toBeHidden();
  await expect(page.locator("#latency")).toHaveText("—");
  await expect(page.locator("#dry-run")).toBeHidden();
  await expect(page.locator("#settings-open")).toHaveAttribute("aria-label", "设置（控制已暂停）");
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage(() => socket.send(JSON.stringify({ kind: "error", error: "another controller is active" })));
  });
  await page.locator("#reconnect").click();
  await expect(page.locator("#resume-title")).toHaveText("连接已断开");
  await expect(page.locator("#resume-description")).toHaveText("已有其他设备正在控制");
  await expect(page.locator("#notice")).toBeHidden();
});

test("HTTPS settings reports encryption instead of an HTTP warning", async ({ page }) => {
  await page.route("https://nearby.test/**", async (route) => {
    const response = await page.request.get(server.origin + new URL(route.request().url()).pathname);
    await route.fulfill({ response });
  });

  await page.goto("https://nearby.test/");
  await expect(page.locator("#pairing")).toBeVisible();
  await page.locator("#settings-open").click();
  await expect(page.locator("#connection-security")).toHaveText("HTTPS 加密连接，配对凭证仅发送至当前地址。");
  await expect(page.locator("#settings")).not.toContainText("HTTP 未加密");
});

test("header tabs show icons, scroll horizontally for arbitrary tabs, and primary actions are icon-first", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const iconsVisible = await page.locator(".tabs button svg").evaluateAll((icons) =>
    icons.every((svg) => {
      const rect = svg.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(svg).display !== "none";
    }),
  );
  expect(iconsVisible).toBe(true);

  await expect(page.locator("#surface-text")).toHaveText("");
  await expect(page.locator("#surface-text")).toHaveAttribute("aria-label", "文字");
  await expect(page.locator("#surface-pointer")).toHaveText("");
  await expect(page.locator("#surface-pointer")).toHaveAttribute("aria-label", "指针");
  await expect(page.locator("#send-text")).toHaveText("");
  await expect(page.locator("#send-text")).toHaveAttribute("aria-label", "发送");
  await expect(page.locator("#send-enter")).toHaveText("");
  await expect(page.locator("#send-enter")).toHaveAttribute("aria-label", "发送并回车");
  for (const label of ["电脑撤销", "电脑退格", "电脑回车"]) {
    const button = page.getByRole("button", { name: label, exact: true });
    await expect(button).toHaveText("");
    await expect(button.locator("svg")).toBeVisible();
  }

  const scrollable = await page.locator(".tabs").evaluate((tabs) => ({
    overflowX: getComputedStyle(tabs).overflowX,
    canScroll: tabs.scrollWidth > tabs.clientWidth,
    pageOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  }));
  expect(scrollable.overflowX).toBe("auto");
  expect(scrollable.canScroll).toBe(true);
  expect(scrollable.pageOverflowX).toBe(false);

  await page.locator("#tab-remote").click();
  await assertFits(page);
  const remoteInView = await page.evaluate(() => {
    const tabs = document.querySelector(".tabs").getBoundingClientRect();
    const active = document.querySelector("#tab-remote").getBoundingClientRect();
    return active.left >= tabs.left - 1 && active.right <= tabs.right + 1;
  });
  expect(remoteInView).toBe(true);

  const extraTabsScroll = await page.locator(".tabs").evaluate((tabs) => {
    for (let i = 0; i < 4; i++) {
      const extra = document.createElement("button");
      extra.textContent = `扩展 ${i + 1}`;
      tabs.append(extra);
    }
    return {
      overflowsInternally: tabs.scrollWidth > tabs.clientWidth,
      pageOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    };
  });
  expect(extraTabsScroll.overflowsInternally).toBe(true);
  expect(extraTabsScroll.pageOverflowX).toBe(false);
});

test("non-demo Windows connections use a localized platform name without the demo badge", async ({ page }) => {
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      socket.send(JSON.stringify(typeof message === "string"
        ? { kind: "ready", platform: "windows", dry_run: false, transport: "direct" }
        : { kind: "ack", sequence: Buffer.from(message).readUInt32LE(2), ok: true }));
    });
  });
  await page.reload();
  await expect(page.locator("#connection-detail")).toHaveText("局域网直连 · Windows");
  await expect(page.locator("#dry-run")).toBeHidden();
  await expect(page.locator("#settings-open")).toHaveAttribute("aria-label", /已连接 · 良好/);
  await expect(page.locator("#settings-open")).not.toHaveAttribute("aria-label", /演示/);
});

test("blocked local preference storage remains usable and reports a warning without crashing", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });
  });
  await page.reload();
  await expect(page.locator("#controls")).toBeVisible();
  await page.locator("#settings-open").click();
  await page.locator("#pointer-sensitivity").selectOption("2.2");
  await expect(page.locator("#pointer-sensitivity")).toHaveValue("2.2");
  await page.locator("#settings-close").click();
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "warn");
  await expect(page.locator("#notice")).toContainText("偏好设置仅在当前页面生效");
  await page.locator("#notice-close").click();
  await page.locator("#tab-touchpad").click();
  await page.locator("#touchpad").tap();
  await expect.poll(() => sent().at(-1)?.opcode).toBe(11);
});

test("pairing still connects when session storage is blocked and preserves the visible storage warning", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "sessionStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });
  });
  await page.route("**/api/pair", (route) => route.fulfill({ json: { token: "a".repeat(64) } }));
  await page.routeWebSocket("**/ws/control", (socket) => {
    socket.onMessage((message) => {
      socket.send(JSON.stringify(typeof message === "string"
        ? { kind: "ready", platform: "macos", dry_run: true }
        : { kind: "ack", sequence: Buffer.from(message).readUInt32LE(2), ok: true }));
    });
  });
  await page.goto("about:blank");
  await page.goto(server.origin + "/#pair=local-key");
  await expect(page.locator("#controls")).toBeVisible();
  await expect(page.locator("#notice")).toHaveAttribute("data-severity", "warn");
  await expect(page.locator("#notice")).toContainText("无法保存配对凭证");
});

test("send actions align column-for-column with equal widths across all three columns in portrait and landscape", async ({ page }) => {
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    const rects = await page.evaluate(() => {
      const top = [...document.querySelectorAll(".send-actions > *")].map((el) => el.getBoundingClientRect());
      const bottom = [...document.querySelectorAll(".action-dock > *")].map((el) => el.getBoundingClientRect());
      return { top, bottom };
    });
    expect(rects.top).toHaveLength(3);
    expect(rects.bottom).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(rects.top[i].left - rects.bottom[i].left)).toBeLessThanOrEqual(1);
      expect(Math.abs(rects.top[i].width - rects.bottom[i].width)).toBeLessThanOrEqual(1);
      expect(Math.abs(rects.top[i].width - rects.top[0].width)).toBeLessThanOrEqual(1);
      expect(Math.abs(rects.bottom[i].width - rects.bottom[0].width)).toBeLessThanOrEqual(1);
    }
  }
});

test("haptic strength preference persists and triggers intensity-scaled button vibration", async ({ page }) => {
  await page.addInitScript(() => {
    window.__vibrations = [];
    Object.defineProperty(navigator, "vibrate", {
      configurable: true,
      value: (pattern) => { window.__vibrations.push(pattern); return true; },
    });
  });
  await page.reload();
  await expect(page.locator("#controls")).toBeVisible();

  await page.locator("#settings-open").click();
  await expect(page.locator("#haptic-strength")).toHaveValue("light");
  await page.locator("#haptic-strength").selectOption("strong");
  expect(await page.evaluate(() => window.__vibrations.at(-1))).toBe(36);
  await page.locator("#settings-close").click();

  await page.reload();
  await expect(page.locator("#controls")).toBeVisible();
  await page.locator("#settings-open").click();
  await expect(page.locator("#haptic-strength")).toHaveValue("strong");
  await page.locator("#settings-close").click();

  await page.evaluate(() => { window.__vibrations = []; });
  await page.locator("#text").fill("震动测试");
  await page.getByRole("button", { name: "电脑撤销", exact: true }).tap();
  await page.locator("#send-enter").tap();
  expect(await page.evaluate(() => window.__vibrations)).toEqual([36, 52]);

  await page.locator("#settings-open").click();
  await page.locator("#haptic-strength").selectOption("off");
  await page.locator("#settings-close").click();
  await page.evaluate(() => { window.__vibrations = []; });
  await page.getByRole("button", { name: "电脑回车", exact: true }).tap();
  expect(await page.evaluate(() => window.__vibrations)).toEqual([]);
});

test("rapid repeated clicks never select button icons or labels", async ({ page }) => {
  const unselectable = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")];
    return buttons.every((btn) => {
      const style = getComputedStyle(btn);
      const userSelect = style.userSelect || style.webkitUserSelect;
      const childrenOk = [...btn.querySelectorAll("*")].every((child) => {
        const cs = getComputedStyle(child);
        return (cs.userSelect || cs.webkitUserSelect) === "none";
      });
      return userSelect === "none" && childrenOk;
    });
  });
  expect(unselectable).toBe(true);

  const controlTab = page.locator("#tab-control");
  await controlTab.click({ clickCount: 3 });
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  const esc = page.locator("#panel-control button", { hasText: "Esc" });
  await esc.click({ clickCount: 3 });
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
});

test("right-edge touchpad scroll strip scrolls vertically with one finger and never triggers clicks", async ({ page }) => {
  await page.locator("#tab-touchpad").click();
  const strip = page.locator("#touchpad .touchpad-scroll");
  await expect(strip).toBeVisible();
  const box = await strip.boundingBox();
  expect(box).not.toBeNull();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchstart", [[1, cx, cy]]);
  await expect(strip).toHaveClass(/scrolling/);
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchmove", [[1, cx + 8, cy - 40]]);
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchend", [], [[1, cx + 8, cy - 40]]);
  await expect(strip).not.toHaveClass(/scrolling/);

  await expect.poll(() => sent().filter((frame) => frame.opcode === 10).length).toBeGreaterThan(0);
  const scrollFrames = sent().filter((frame) => frame.opcode === 10);
  expect(scrollFrames.every((frame) => frame.delta[0] === 0 && frame.delta[1] > 0)).toBe(true);
  expect(scrollFrames.reduce((sum, frame) => sum + frame.delta[1], 0)).toBe(60);

  const beforeTapCount = sent().length;
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchstart", [[2, cx, cy]]);
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchend", [], [[2, cx, cy]]);
  await page.waitForTimeout(50);
  expect(sent().slice(beforeTapCount)).toEqual([]);

  await page.locator("#settings-open").click();
  await page.locator("#scroll-direction").selectOption("traditional");
  await page.locator("#settings-close").click();
  const beforeTraditional = sent().length;
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchstart", [[3, cx, cy]]);
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchmove", [[3, cx, cy - 40]]);
  await touchSnapshot(page, "#touchpad .touchpad-scroll", "touchend", [], [[3, cx, cy - 40]]);
  await expect.poll(() => sent().slice(beforeTraditional).filter((frame) => frame.opcode === 10).length).toBeGreaterThan(0);
  const traditionalFrames = sent().slice(beforeTraditional).filter((frame) => frame.opcode === 10);
  expect(traditionalFrames.every((frame) => frame.delta[0] === 0 && frame.delta[1] < 0)).toBe(true);
  expect(traditionalFrames.reduce((sum, frame) => sum + frame.delta[1], 0)).toBe(-60);
});

test("haptics fall back to native iOS switch toggles and retry blocked pointerdown vibrations on click", async ({ page, browserName }) => {
  if (browserName === "webkit") {
    const initial = await page.evaluate(() => {
      const sw = document.getElementById("nearby-haptic-switch");
      return { exists: Boolean(sw?.hasAttribute("switch")), checked: Boolean(sw?.checked) };
    });
    expect(initial.exists).toBe(true);
    await page.getByRole("button", { name: "电脑撤销", exact: true }).tap();
    expect(await page.evaluate(() => document.getElementById("nearby-haptic-switch")?.checked)).toBe(!initial.checked);

    await page.locator("#settings-open").click();
    await page.locator("#haptic-strength").selectOption("off");
    await page.locator("#settings-close").click();
    const beforeOff = await page.evaluate(() => document.getElementById("nearby-haptic-switch")?.checked);
    await page.getByRole("button", { name: "电脑撤销", exact: true }).tap();
    expect(await page.evaluate(() => document.getElementById("nearby-haptic-switch")?.checked)).toBe(beforeOff);
  } else {
    await page.addInitScript(() => {
      window.__vibrateCalls = [];
      let blocked = true;
      Object.defineProperty(navigator, "vibrate", {
        configurable: true,
        value: (pattern) => {
          window.__vibrateCalls.push(pattern);
          if (blocked) { blocked = false; return false; }
          return true;
        },
      });
    });
    await page.reload();
    await expect(page.locator("#controls")).toBeVisible();
    await page.getByRole("button", { name: "电脑撤销", exact: true }).click();
    expect(await page.evaluate(() => window.__vibrateCalls)).toEqual([14, 14]);
  }
});
