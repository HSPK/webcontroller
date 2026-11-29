import { encodeFrame } from "./protocol";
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

export class Controller extends EventTarget {
  socket: WebSocket | null = null;
  sequence = 0;
  ready = false;
  pending = new Map<number, Pending>();
  timer: ReturnType<typeof setInterval> | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;

  private emit<K extends keyof Events>(kind: K, detail: Events[K]): void {
    this.dispatchEvent(new CustomEvent(kind, { detail }));
  }

  on<K extends keyof Events>(kind: K, listener: (detail: Events[K]) => void): void {
    this.addEventListener(kind, (event) => listener((event as CustomEvent<Events[K]>).detail));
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
      if (this.socket === socket && !this.ready) this.close("连接超时，请检查电脑端与网络");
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
          this.timer = setInterval(() => {
            const oldest = this.pending.values().next().value;
            if (oldest && performance.now() - oldest.started >= 1000) {
              this.close("输入确认超时，结果可能不确定；未自动重试");
              return;
            }
            this.send("heartbeat").catch(() => {});
          }, 250);
          this.send("heartbeat").catch(() => {});
        } else if (message.kind === "ack") {
          const entry = this.pending.get(message.sequence);
          if (!entry || typeof message.ok !== "boolean") throw new Error("收到无效的输入确认");
          this.pending.delete(message.sequence);
          if (message.ok) {
            this.emit("latency", Math.round(performance.now() - entry.started));
            entry.resolve(message);
          } else {
            entry.reject(new Error(errorMessage(message.error || "电脑端输入失败")));
            this.close(message.error || "电脑端输入失败，连接已关闭");
          }
        } else if (message.kind === "error") {
          this.close(message.error || "连接被拒绝，请检查电脑端后重新连接");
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
      this.close(authFailed ? "unauthorized" : event.reason || "连接已断开，按键会由电脑端自动释放", { authFailed });
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.close("网络连接失败，请检查 Wi-Fi 和防火墙");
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
        this.close("网络拥塞，已暂停控制，避免积压输入");
        reject(new Error("网络拥塞；未自动重试"));
        return;
      }
      let frame;
      try {
        frame = encodeFrame(this.sequence + 1, kind, value);
      } catch (error) {
        reject(error);
        return;
      }
      const sequence = ++this.sequence;
      this.pending.set(sequence, { resolve, reject, started: performance.now(), kind });
      try {
        this.socket.send(frame);
      } catch (error) {
        this.close(`发送失败，结果可能不确定：${errorMessage(error)}`);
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
    this.close("切换应用后已暂停控制，以免误触。重新连接即可继续，之前的输入不会重放。", { suspended: true });
  }
}
