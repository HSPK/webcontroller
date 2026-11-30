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
  private hasLatency = false;
  private lastSignalState?: string;
  private lastSignalLabel?: string;
  private lastSettingsLabel?: string;
  private demoMode = false;
  private smoothedRtt: number | null = null;
  private jitter = 0;
  private quality: "stable" | "unstable" | "poor" = "stable";
  private readonly dot = element("status-dot", HTMLElement);
  private readonly latency = element("latency", HTMLElement);
  private readonly status = element("status", HTMLElement);
  private readonly controls = element("controls", HTMLElement);
  private readonly pairing = element("pairing", HTMLElement);
  private readonly resume = element("resume", HTMLElement);
  private readonly connecting = element("connecting", HTMLElement);
  private readonly resumeTitle = element("resume-title", HTMLElement);
  private readonly resumeDescription = element("resume-description", HTMLElement);
  private readonly settingsOpen = element("settings-open", HTMLButtonElement);
  private readonly demo = element("dry-run", HTMLElement);
  private readonly forget = element("forget", HTMLButtonElement);
  private readonly detail = element("connection-detail", HTMLElement);
  private readonly settings = element("settings", HTMLDialogElement);
  private currentView: HTMLElement | null = null;

  constructor(controller: Controller, private readonly notice: Notice, private readonly options: Options) {
    controller.on("state", (state) => this.render(state));
    controller.on("latency", (rtt) => this.renderLatency(rtt));
    element("settings-open", HTMLButtonElement).addEventListener("click", () => {
      element("text", HTMLTextAreaElement).blur();
      options.releasePointers();
      this.settings.showModal();
    });
    element("settings-close", HTMLButtonElement).addEventListener("click", () => this.settings.close());
    this.settings.addEventListener("click", (event) => {
      if (event.target !== this.settings) return;
      const bounds = this.settings.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right
          || event.clientY < bounds.top || event.clientY > bounds.bottom) this.settings.close();
    });
    setText(element("connection-security", HTMLElement), location.protocol === "http:"
      ? "HTTP 未加密，仅用于可信 Wi-Fi。" : "HTTPS 加密连接，配对凭证仅发送至当前地址。");
    this.render({ connected: false });
  }

  private signal(state: string, label: string, summary = label): void {
    if (state !== this.lastSignalState) {
      this.lastSignalState = state;
      this.dot.dataset.state = state;
      this.dot.hidden = state === "stable" || state === "idle";
    }
    if (label !== this.lastSignalLabel) {
      this.lastSignalLabel = label;
      this.dot.title = label;
      this.dot.setAttribute("aria-label", label);
    }
    const settingsLabel = `设置（${summary}${this.demoMode ? " · 演示模式" : ""}）`;
    if (settingsLabel !== this.lastSettingsLabel) {
      this.lastSettingsLabel = settingsLabel;
      this.settingsOpen.setAttribute("aria-label", settingsLabel);
    }
  }

  private render(state: ConnectionState): void {
    const paired = this.options.paired();
    const connecting = !state.connected && !!state.connecting;
    const suspended = !state.connected && state.suspended;
    if (connecting && this.options.storageAvailable()) this.notice.show();
    this.controls.hidden = !state.connected;
    this.pairing.hidden = paired || state.connected || connecting;
    this.connecting.hidden = !connecting;
    this.resume.hidden = !paired || state.connected || connecting;
    this.forget.hidden = !paired;
    this.demoMode = state.connected && state.dry_run;
    this.demo.hidden = !this.demoMode;
    this.smoothedRtt = null;
    this.jitter = 0;
    this.quality = "stable";
    this.signal(state.connected ? "stable" : connecting ? "connecting" : paired ? suspended ? "suspended" : "offline" : "idle",
      state.connected ? "已连接" : connecting ? "正在连接" : paired ? suspended ? "控制已暂停" : "连接已断开" : "等待配对");
    setText(this.status, state.connected ? "已连接电脑" : connecting ? "正在连接…" : paired ? (suspended ? "控制已暂停" : "连接已断开") : "等待配对");
    setText(this.detail, state.connected
      ? `${state.dry_run ? "演示模式" : state.transport === "direct" ? "局域网直连" : "服务器中继"} · ${{ macos: "macOS", windows: "Windows", linux: "Linux" }[state.platform] || "电脑"}`
      : "同一 Wi-Fi · 电脑控制器");
    const reason = state.connected ? "" : state.reason || "";
    setText(this.resumeTitle, suspended ? "控制已暂停" : "连接已断开");
    setText(this.resumeDescription, suspended
      ? (reason || "已切到后台")
      : (reason && reason !== "连接已断开" ? reason : "请重新连接"));
    if (state.connected) {
      this.options.platform(state.platform);
      if (this.options.storageAvailable()) this.notice.show();
    } else {
      this.options.clearHeld();
      this.hasLatency = false;
      setText(this.latency, "—");
      if (suspended || (paired && !connecting)) {
        this.settings.close();
        if (this.options.storageAvailable()) this.notice.show();
      } else if (state.reason && state.authFailed) {
        this.settings.close();
        this.notice.show(state.reason, "error");
      }
    }
    const nextView = state.connected ? this.controls : connecting ? this.connecting : paired ? this.resume : this.pairing;
    if (this.currentView !== nextView) {
      this.currentView = nextView;
      nextView.focus({ preventScroll: true });
    }
    this.options.changed();
  }

  private renderLatency(rtt: number): void {
    if (this.smoothedRtt === null) {
      this.smoothedRtt = rtt;
    } else {
      const deviation = Math.abs(rtt - this.smoothedRtt);
      this.smoothedRtt = this.smoothedRtt * 0.7 + rtt * 0.3;
      this.jitter = this.jitter * 0.85 + deviation * 0.15;
    }
    const now = performance.now();
    if (!this.hasLatency || now - this.lastLatencyUpdate >= 250) {
      this.hasLatency = true;
      this.lastLatencyUpdate = now;
      const displayRtt = Math.round(this.smoothedRtt);
      setText(this.latency, `${displayRtt} ms`);
      if (this.quality === "poor") {
        if (this.smoothedRtt < 220) this.quality = this.smoothedRtt > 130 || this.jitter > 65 ? "unstable" : "stable";
      } else if (this.quality === "unstable") {
        if (this.smoothedRtt > 280) this.quality = "poor";
        else if (this.smoothedRtt < 100 && this.jitter < 45) this.quality = "stable";
      } else {
        if (this.smoothedRtt > 280) this.quality = "poor";
        else if (this.smoothedRtt > 130 || this.jitter > 65) this.quality = "unstable";
      }
      const label = { stable: "良好", unstable: "波动", poor: "较差" }[this.quality];
      const summary = `已连接 · ${label}`;
      this.signal(this.quality, `${summary} · 网络延迟 ${displayRtt} ms`, summary);
    }
  }
}
