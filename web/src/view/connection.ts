import type { ConnectionState, Controller } from "../transport";
import { element, setText } from "./dom";
import type { Notice } from "./notice";

interface Options {
  paired: () => boolean;
  storageAvailable: () => boolean;
  clearHeld: () => void;
  releasePointers: () => void;
  changed: () => void;
  platform: (name: string) => void;
}

export class ConnectionView {
  private lastLatencyUpdate = -Infinity;
  private lastRtt: number | null = null;
  private jitter = 0;
  private readonly dot = element("status-dot", HTMLElement);
  private readonly latency = element("latency", HTMLElement);
  private readonly status = element("status", HTMLElement);
  private readonly controls = element("controls", HTMLElement);
  private readonly pairing = element("pairing", HTMLElement);
  private readonly resume = element("resume", HTMLElement);
  private readonly forget = element("forget", HTMLButtonElement);
  private readonly detail = element("connection-detail", HTMLElement);
  private readonly settings = element("settings", HTMLDialogElement);

  constructor(controller: Controller, private readonly notice: Notice, private readonly options: Options) {
    controller.on("state", (state) => this.render(state));
    controller.on("latency", (rtt) => this.renderLatency(rtt));
    element("settings-open", HTMLButtonElement).addEventListener("click", () => {
      element("text", HTMLTextAreaElement).blur();
      options.releasePointers();
      this.settings.showModal();
    });
    element("settings-close", HTMLButtonElement).addEventListener("click", () => this.settings.close());
  }

  private signal(state: string, label: string): void {
    if (this.dot.dataset.state !== state) this.dot.dataset.state = state;
    if (this.dot.title !== label) {
      this.dot.title = label;
      this.dot.setAttribute("aria-label", label);
    }
  }

  private render(state: ConnectionState): void {
    const paired = this.options.paired();
    const connecting = !state.connected && !!state.connecting;
    this.controls.hidden = !state.connected;
    this.pairing.hidden = paired;
    this.resume.hidden = !paired || state.connected || connecting;
    this.forget.hidden = !paired;
    this.lastRtt = null;
    this.jitter = 0;
    this.signal(state.connected || connecting ? "connecting" : paired ? "offline" : "idle",
      state.connected ? "连接中，等待输入确认" : connecting ? "连接中" : paired ? "连接已断开" : "等待配对");
    setText(this.status, state.connected ? "已连接电脑" : connecting ? "正在连接…" : paired ? "控制已暂停" : "等待配对");
    setText(this.detail, state.connected
      ? `${state.dry_run ? "演示模式" : state.transport === "direct" ? "局域网直连" : "服务器中继"} · ${state.platform}`
      : "同一 Wi-Fi · 电脑控制器");
    if (state.connected) {
      this.options.platform(state.platform);
      if (this.options.storageAvailable()) this.notice.show();
    } else {
      this.options.clearHeld();
      setText(this.latency, "—");
      if (state.reason && paired) {
        this.settings.close();
        this.notice.show(state.reason);
      }
    }
    this.options.changed();
  }

  private renderLatency(rtt: number): void {
    if (this.lastRtt !== null) this.jitter = this.jitter * 0.8 + Math.abs(rtt - this.lastRtt) * 0.2;
    this.lastRtt = rtt;
    const now = performance.now();
    if (now - this.lastLatencyUpdate >= 250 || this.latency.textContent === "—") {
      this.lastLatencyUpdate = now;
      setText(this.latency, String(rtt));
      const state = rtt > 250 ? "poor" : rtt > 80 || this.jitter > 30 ? "unstable" : "stable";
      const label = { stable: "连接稳定", unstable: "连接波动", poor: "连接较差" }[state];
      this.signal(state, `${label} · RTT ${rtt} ms`);
    }
  }
}
