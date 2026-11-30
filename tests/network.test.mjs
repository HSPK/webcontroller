import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { encodeFrame } from "./.generated/protocol.js";
import { launch, localArgs, pair, Peer, stop } from "./helpers.mjs";

test("LAN server pairs once, enforces origins, and serves the complete offline client", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  for (const path of ["/", "/app.js", "/style.css"]) {
    const response = await fetch(server.origin + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(response.headers.get("content-security-policy").includes("frame-ancestors 'none'"));
  }
  const html = await (await fetch(server.origin)).text();
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  for (const [path, file] of [["/app.js", "app.js"], ["/style.css", "style.css"]]) {
    const embedded = await (await fetch(server.origin + path)).text();
    assert.equal(embedded, await readFile(new URL(`../web/dist/${file}`, import.meta.url), "utf8"));
  }
  for (const path of ["/app.mjs", "/protocol.mjs", "/transport.mjs", "/touchpad.mjs"]) {
    assert.equal((await fetch(server.origin + path)).status, 404);
  }
  assert.equal((await fetch(server.origin, { headers: { origin: "https://evil.example" } })).status, 403);
  const token = await pair(server);
  assert.equal(token.length, 64);
  await assert.rejects(() => pair(server));
});

test("authenticated control is exclusive, ordered, Unicode-safe and never replays input", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const invalid = new Peer(server.origin);
  t.after(() => invalid.close());
  assert.deepEqual(await invalid.open("invalid"), { kind: "error", error: "unauthorized" });
  const first = new Peer(server.origin);
  t.after(() => first.close());
  assert.equal((await first.open(token)).kind, "ready");
  const busy = new Peer(server.origin);
  t.after(() => busy.close());
  assert.match((await busy.open(token)).error, /another controller/);
  assert.equal((await first.command("chord", [0xe3, 6])).ok, true);
  for (const key of [0x80, 0x81]) {
    assert.equal((await first.command("down", key)).ok, true);
    assert.equal((await first.command("up", key)).ok, true);
    assert.match(server.errors(), new RegExp(`key=${key} down=true`));
    assert.match(server.errors(), new RegExp(`key=${key} down=false`));
  }
  assert.equal((await first.command("text", "你好 👋")).ok, true);
  assert.equal((await first.command("down", 0xe0)).ok, true);
  const failed = await first.command("text", "must not inject with Ctrl held");
  assert.equal(failed.ok, false);
  assert.match(failed.error, /modifier/);
  await first.close();
  const resumed = new Peer(server.origin);
  t.after(() => resumed.close());
  assert.equal((await resumed.open(token)).kind, "ready");
  assert.equal((await resumed.command("text", "new session")).ok, true);
  assert.match(server.errors(), /key=224 down=false/);
});

test("custom keys support repeated pairing and restart without preserving old session credentials", async (t) => {
  const key = "test-key:&+#=中文-123456";
  const first = await launch([...localArgs, "--key", key]);
  t.after(() => first.stop());
  assert.equal(new URLSearchParams(new URL(first.pairingUrl).hash.slice(1)).get("pair"), key);
  const rejected = await fetch(first.origin + "/api/pair", {
    method: "POST",
    headers: { origin: first.origin, "content-type": "application/json" },
    body: JSON.stringify({ ticket: key + "-wrong" }),
  });
  assert.equal(rejected.status, 401);
  const token = await pair(first);
  assert.equal(await pair(first), token);
  const peer = new Peer(first.origin);
  t.after(() => peer.close());
  assert.equal((await peer.open(token)).kind, "ready");
  assert.equal(await pair(first), token);
  assert.equal((await peer.command("heartbeat")).ok, true);
  await peer.close();
  await first.stop();
  const second = await launch([...localArgs, "--key", key]);
  t.after(() => second.stop());
  const stale = new Peer(second.origin);
  t.after(() => stale.close());
  assert.deepEqual(await stale.open(token), { kind: "error", error: "unauthorized" });
  const nextToken = await pair(second);
  assert.notEqual(nextToken, token);
  const next = new Peer(second.origin);
  t.after(() => next.close());
  assert.equal((await next.open(nextToken)).kind, "ready");
  assert.equal((await next.command("text", "paired again")).ok, true);
});

test("lease expiry releases held keys even when transport pings continue", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const first = new Peer(server.origin);
  t.after(() => first.close());
  await first.open(token);
  await first.command("down", 82);
  const pings = setInterval(() => {
    if (first.socket.readyState === 1) first.socket.ping();
  }, 100);
  t.after(() => clearInterval(pings));
  await delay(1450);
  assert.match(server.errors(), /key=82 down=false/);
  const second = new Peer(server.origin);
  t.after(() => second.close());
  assert.equal((await second.open(token)).kind, "ready");
  assert.equal((await second.command("heartbeat")).ok, true);
});

test("duplicate sequence closes the old controller and releases its keys", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const first = new Peer(server.origin);
  t.after(() => first.close());
  await first.open(token);
  await first.command("down", 4);
  first.sequence = 0;
  first.socket.send(new Uint8Array([1, 5, 1, 0, 0, 0]));
  await delay(150);
  assert.equal(first.closed, true);
  assert.match(server.errors(), /key=4 down=false/);
});

test("pipelined control ACKs are ordered and an execution failure fences later input", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const peer = new Peer(server.origin);
  t.after(() => peer.close());
  await peer.open(token);
  const burst = await Promise.all(Array.from({ length: 32 }, () => peer.command("move", [1, -2])));
  assert.deepEqual(burst.map(({ sequence, ok }) => [sequence, ok]), Array.from({ length: 32 }, (_, i) => [i + 1, true]));

  const closed = once(peer.socket, "close");
  const down = peer.command("down", 0xe0);
  const failed = peer.command("text", "cannot type while Ctrl is held");
  peer.socket.send(encodeFrame(++peer.sequence, "down", 8));
  assert.deepEqual(await down, { kind: "ack", sequence: 33, ok: true });
  assert.match((await failed).error, /modifier/);
  await closed;
  assert.deepEqual(peer.messages, []);
  assert.match(server.errors(), /key=224 down=false/);
  assert.doesNotMatch(server.errors(), /key=8 down=true/);
});

test("held keys keep repeating while pointer traffic continuously occupies the executor", { timeout: 10000 }, async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const peer = new Peer(server.origin);
  t.after(() => peer.close());
  await peer.open(token);
  await peer.command("down", 82);
  const until = performance.now() + 900;
  while (performance.now() < until) {
    assert.equal((await peer.command("move", [1, 0])).ok, true);
  }
  await peer.command("up", 82);
  assert.ok((server.errors().match(/key=82 down=true/g) || []).length >= 4, "pointer traffic must not starve key repeat");
  assert.match(server.errors(), /key=82 down=false/);
});

test("standalone daemon connects outbound, reports its platform and injects relayed input", async (t) => {
  const daemonToken = randomBytes(32).toString("hex");
  const server = await launch([
    "server", "--host", "127.0.0.1", "--port", "0", "--no-qr", "--daemon-token", daemonToken,
  ]);
  t.after(() => server.stop());
  assert.equal((await (await fetch(server.origin + "/health")).json()).daemon_online, false);
  const child = spawn(new URL("../target/debug/webcontroller", import.meta.url).pathname, [
    "daemon", "--server", server.origin, "--dry-run",
  ], {
    env: { ...process.env, WEBCONTROLLER_DAEMON_TOKEN: daemonToken, RUST_LOG: "webcontroller=debug" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  t.after(() => stop(child));
  let online = false;
  for (let i = 0; i < 100; i++) {
    online = (await (await fetch(server.origin + "/health")).json()).daemon_online;
    if (online) break;
    await delay(30);
  }
  assert.equal(online, true, errors);
  const token = await pair(server);
  const peer = new Peer(server.origin);
  t.after(() => peer.close());
  const ready = await peer.open(token);
  assert.equal(ready.transport, "relay");
  assert.equal(ready.dry_run, true);
  assert.ok(["macos", "windows", "linux"].includes(ready.platform));
  assert.equal((await peer.command("text", "远端输入 👋")).ok, true);
  assert.equal((await peer.command("chord", [0xe0, 6])).ok, true);
  assert.equal((await peer.command("move", [12, -9])).ok, true);
  assert.equal((await peer.command("click", [1, 2])).ok, true);
  assert.equal((await peer.command("scroll", [0, 40])).ok, true);
  const firstSequence = peer.sequence + 1;
  const burst = await Promise.all(Array.from({ length: 32 }, () => peer.command("move", [1, 2])));
  assert.deepEqual(burst.map(({ sequence, ok }) => [sequence, ok]), Array.from({ length: 32 }, (_, i) => [firstSequence + i, true]));
  const closed = once(peer.socket, "close");
  const down = peer.command("down", 0xe0);
  const failed = peer.command("text", "cannot type while Ctrl is held");
  peer.socket.send(encodeFrame(++peer.sequence, "down", 8));
  assert.equal((await down).ok, true);
  assert.match((await failed).error, /modifier/);
  await closed;
  await stop(child);
  assert.match(errors, /key=224 down=false/);
  assert.doesNotMatch(errors, /key=8 down=true/);
  for (let i = 0; i < 50; i++) {
    if (!(await (await fetch(server.origin + "/health")).json()).daemon_online) break;
    await delay(30);
  }
  const offline = new Peer(server.origin);
  t.after(() => offline.close());
  assert.match((await offline.open(token)).error, /offline/);
});

test("relay sends a full ordered daemon window before ACK and closes on mismatch", { timeout: 10000 }, async (t) => {
  const daemonToken = randomBytes(32).toString("hex");
  const server = await launch([
    "server", "--host", "127.0.0.1", "--port", "0", "--no-qr", "--daemon-token", daemonToken,
  ]);
  t.after(() => server.stop());
  const daemon = new WebSocket(server.origin.replace(/^http/, "ws") + "/ws/daemon");
  t.after(() => daemon.terminate());
  const sequences = [];
  let markWindow;
  const window = new Promise((resolve) => { markWindow = resolve; });
  const ack = (sequence) => daemon.send(JSON.stringify({ kind: "ack", sequence, ok: true }));
  daemon.on("message", (frame, binary) => {
    if (!binary) return;
    const sequence = frame.readUInt32LE(2);
    if (sequence === 1) ack(sequence); // The controller admission release.
    else {
      sequences.push(sequence);
      if (sequences.length === 16) markWindow();
    }
  });
  await once(daemon, "open");
  const ready = once(daemon, "message");
  daemon.send(JSON.stringify({ token: daemonToken, platform: "linux", dry_run: true }));
  assert.equal(JSON.parse((await ready)[0]).kind, "ready");

  const peer = new Peer(server.origin);
  t.after(() => peer.close());
  assert.equal((await peer.open(await pair(server))).transport, "relay");
  const failed = peer.command("move", [1, 0]);
  for (let i = 0; i < 16; i++) peer.socket.send(encodeFrame(++peer.sequence, "move", [1, 0]));
  const closed = once(daemon, "close");
  await Promise.race([window, closed.then(() => assert.fail("relay closed before filling the window"))]);
  assert.deepEqual(sequences, Array.from({ length: 16 }, (_, i) => i + 2));
  ack(3);
  const failure = await failed;
  assert.equal(failure.sequence, 1);
  assert.equal(failure.ok, false);
  assert.match(failure.error, /invalid daemon ACK/);
  await closed;
  assert.equal(sequences.length, 16);
});

test("mouse movement, buttons and scroll share control leases and release after a lost drag", async (t) => {
  const server = await launch(localArgs);
  t.after(() => server.stop());
  const token = await pair(server);
  const peer = new Peer(server.origin);
  t.after(() => peer.close());
  await peer.open(token);
  for (const [command, value] of [
    ["mouse-down", 1], ["move", [100, -30]], ["scroll", [-10, 40]],
    ["mouse-up", 1], ["click", [2, 1]], ["click", [1, 2]], ["mouse-down", 1],
  ]) {
    assert.equal((await peer.command(command, value)).ok, true);
  }
  await delay(1450);
  assert.match(server.errors(), /Move \{ x: 100, y: -30, buttons: 1 \}/);
  assert.match(server.errors(), /Button \{ button: 1, down: false, count: 1 \}/);
  const replacement = new Peer(server.origin);
  t.after(() => replacement.close());
  assert.equal((await replacement.open(token)).kind, "ready");
  assert.equal((await replacement.command("click", [1, 1])).ok, true);
});
