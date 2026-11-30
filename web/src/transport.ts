import { createFrameEncoder } from "./protocol";
import type { CommandKind, CommandValues, EmptyKind } from "./protocol";
import { errorMessage, isAuthenticationError } from "./errors";

interface Ready {
  kind: "ready";
  platform: string;
  dry_run: boolean;
  transport?: string;
}
export interface Ack {
  kind: "ack";
  sequence: number;
  ok: boolean;
  error?: string;
}
export type ConnectionState =
  | ({ connected: true } & Ready)
  | ({ connected: false; reason?: string } & DisconnectedState);
interface DisconnectedState { connecting?: boolean; authFailed?: boolean; suspended?: boolean }
interface Events { state: ConnectionState; latency: number }
interface Pending {
  resolve: (ack: Ack) => void;
  reject: (error: unknown) => void;
  started: number;
  kind: CommandKind;
}

export class IntentionalCloseError extends Error {}

function parseMessage(data: unknown): Ready | Ack | { kind: "error"; error?: string } {
  if (typeof data !== "string") throw new Error("收到无效的服务端消息");
  const value: unknown = JSON.parse(data);
  if (typeof value !== "object" || value === null) throw new Error("收到无效的服务端消息");
  const message = value as Record<string, unknown>;
  if (message.kind === "ready") {
    if (typeof message.platform !== "string" || typeof message.dry_run !== "boolean"
        || (message.transport !== undefined && typeof message.transport !== "string")) {
      throw new Error("收到无效的连接响应");
    }
    return value as Ready;
  }
  if (message.kind === "ack") {
    if (typeof message.sequence !== "number" || !Number.isInteger(message.sequence)
        || typeof message.ok !== "boolean" || (message.error !== undefined && typeof message.error !== "string")) {
      throw new Error("收到无效的输入确认");
    }
    return value as Ack;
  }
  if (message.kind === "error") {
    if (message.error !== undefined && typeof message.error !== "string") throw new Error("收到无效的服务端错误");
    return value as { kind: "error"; error?: string };
  }
  throw new Error("收到未知的服务端消息");
}

export class Controller {
  socket: WebSocket | null = null;
  sequence = 0;
  ready = false;
  pending = new Map<number, Pending>();
  timer: ReturnType<typeof setInterval> | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = -Infinity;
  private readonly encodeFrame = createFrameEncoder();
  private readonly listeners: { [K in keyof Events]: ((detail: Events[K]) => void)[] } = {
    state: [], latency: [],
  };

  private emit<K extends keyof Events>(kind: K, detail: Events[K]): void {
    const listeners = this.listeners[kind];
    for (let index = 0, count = listeners.length; index < count; index++) {
      try {
        listeners[index](detail);
      } catch (error) {
        if (typeof globalThis.reportError === "function") globalThis.reportError(error);
        else queueMicrotask(() => { throw error; });
      }
    }
  }

  on<K extends keyof Events>(kind: K, listener: (detail: Events[K]) => void): void {
    this.listeners[kind].push(listener);
  }

  connect(token: string): void {
    this.close("", { connecting: true });
    const url = new URL("/ws/control", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.close(errorMessage(error));
      return;
    }
    this.socket = socket;
    this.sequence = 0;
    this.connectTimeout = setTimeout(() => {
      if (this.socket === socket && !this.ready) this.close("连接超时");
    }, 4000);
    socket.addEventListener("open", () => {
      if (this.socket === socket) socket.send(JSON.stringify({ token }));
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      try {
        const message = parseMessage(event.data);
        if (message.kind === "ready") {
          this.clearConnectTimeout();
          this.ready = true;
          this.emit("state", { ...message, connected: true });
          if (this.socket !== socket) return;
          this.timer = setInterval(() => {
            const now = performance.now();
            const oldest = this.pending.values().next().value;
            if (oldest && now - oldest.started >= 1200) {
              this.close("响应超时");
              return;
            }
            if (now - this.lastSentAt >= 200) {
              this.send("heartbeat").catch(() => {});
            }
          }, 250);
          this.send("heartbeat").catch(() => {});
        } else if (message.kind === "ack") {
          const entry = this.pending.get(message.sequence);
          if (!entry || typeof message.ok !== "boolean") throw new Error("收到无效的输入确认");
          this.pending.delete(message.sequence);
          if (message.ok) {
            if (entry.kind !== "text") {
              this.emit("latency", Math.round(performance.now() - entry.started));
            }
            entry.resolve(message);
          } else {
            entry.reject(new Error(errorMessage(message.error || "电脑端输入失败")));
            this.close(message.error || "电脑端输入失败");
          }
        } else if (message.kind === "error") {
          this.close(message.error || "连接被拒绝");
        } else {
          throw new Error("收到未知的服务端消息");
        }
      } catch (error) {
        this.close(errorMessage(error));
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      const authFailed = isAuthenticationError(event.reason)
        || [4001, 4401].includes(event.code) || (!this.ready && event.code === 1008);
      this.close(authFailed ? "unauthorized" : event.reason || "连接已断开", { authFailed });
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.close("网络连接失败");
    });
  }

  send<K extends CommandKind>(kind: K, value: CommandValues[K]): Promise<Ack>;
  send(kind: EmptyKind): Promise<Ack>;
  send(kind: CommandKind, value?: CommandValues[CommandKind]): Promise<Ack> {
    return new Promise<Ack>((resolve, reject) => {
      if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) {
        reject(new Error("尚未连接电脑"));
        return;
      }
      if (this.pending.size >= 32 || this.socket.bufferedAmount > 8192) {
        this.close("网络拥塞，已暂停");
        reject(new Error("网络拥塞"));
        return;
      }
      let frame;
      try {
        frame = this.encodeFrame(this.sequence + 1, kind, value);
      } catch (error) {
        reject(error);
        return;
      }
      const sequence = ++this.sequence;
      const started = performance.now();
      this.lastSentAt = started;
      this.pending.set(sequence, { resolve, reject, started, kind });
      try {
        this.socket.send(frame);
      } catch (error) {
        this.close(`发送失败：${errorMessage(error)}`);
      }
    });
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeout !== null) clearTimeout(this.connectTimeout);
    this.connectTimeout = null;
  }

  close(reason = "控制已暂停", state: DisconnectedState = {}): void {
    const authFailed = state.authFailed || isAuthenticationError(reason);
    reason = reason ? errorMessage(reason) : "";
    this.clearConnectTimeout();
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close();
    for (const entry of this.pending.values()) {
      entry.reject(reason
        ? new Error(`${reason}；未确认输入的执行结果可能不确定`)
        : new IntentionalCloseError("连接已关闭；未确认输入的执行结果可能不确定"));
    }
    this.pending.clear();
    this.emit("state", { connected: false, reason, ...state, authFailed });
  }

  suspend(): void {
    if (!this.socket && !this.ready) return;
    if (this.ready) this.send("release").catch(() => {});
    this.close("已切到后台", { suspended: true });
  }
}
