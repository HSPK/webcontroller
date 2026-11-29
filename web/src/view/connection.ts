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
  private readonly connecting = element("connecting", HTMLElement);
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

  private signal(state: string, label: string): void {
    if (this.dot.dataset.state !== state) this.dot.dataset.state = state;
    this.dot.hidden = state === "stable" || state === "idle";
    if (this.dot.title !== label) {
      this.dot.title = label;
      this.dot.setAttribute("aria-label", label);
    }
    const summary = label.split(" · 网络延迟")[0];
    this.settingsOpen.setAttribute("aria-label", `设置（${summary}${this.demo.hidden ? "" : " · 演示模式"}）`);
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
    this.demo.hidden = !state.connected || !state.dry_run;
    this.lastRtt = null;
    this.jitter = 0;
    this.signal(state.connected ? "stable" : connecting ? "connecting" : paired ? suspended ? "suspended" : "offline" : "idle",
      state.connected ? "已连接" : connecting ? "正在连接" : paired ? suspended ? "控制已暂停" : "连接已断开" : "等待配对");
    setText(this.status, state.connected ? "已连接电脑" : connecting ? "正在连接…" : paired ? "控制已暂停" : "等待配对");
    setText(this.detail, state.connected
      ? `${state.dry_run ? "演示模式" : state.transport === "direct" ? "局域网直连" : "服务器中继"} · ${{ macos: "macOS", windows: "Windows", linux: "Linux" }[state.platform] || "电脑"}`
      : "同一 Wi-Fi · 电脑控制器");
    setText(this.resumeDescription, suspended && state.reason ? state.reason
      : "连接已断开，重新连接后可继续控制；不会重放之前的输入。");
    if (state.connected) {
      this.options.platform(state.platform);
      if (this.options.storageAvailable()) this.notice.show();
    } else {
      this.options.clearHeld();
      setText(this.latency, "—");
      if (suspended) {
        this.settings.close();
        this.notice.show();
      } else if (state.reason && (paired || state.authFailed)) {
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
    if (this.lastRtt !== null) this.jitter = this.jitter * 0.8 + Math.abs(rtt - this.lastRtt) * 0.2;
    this.lastRtt = rtt;
    const now = performance.now();
    if (now - this.lastLatencyUpdate >= 250 || this.latency.textContent === "—") {
      this.lastLatencyUpdate = now;
      setText(this.latency, `${rtt} ms`);
      const state = rtt > 250 ? "poor" : rtt > 80 || this.jitter > 30 ? "unstable" : "stable";
      const label = { stable: "良好", unstable: "波动", poor: "较差" }[state];
      this.signal(state, `已连接 · ${label} · 网络延迟 ${rtt} ms`);
    }
  }
}
