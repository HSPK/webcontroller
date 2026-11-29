import { errorMessage } from "./errors";
import type { Controller } from "./transport";
import { element } from "./view/dom";
import type { Notice } from "./view/notice";

export class Pairing {
  private token: string | null = null;
  private submitting = false;
  storageAvailable = true;
  private readonly pairButton = element("pair-submit", HTMLButtonElement);
  private readonly link = element("pair-link", HTMLInputElement);

  constructor(private readonly controller: Controller, private readonly notice: Notice) {
    element("pair-form", HTMLFormElement).addEventListener("submit", (event) => {
      event.preventDefault();
      if (this.submitting) return;
      try {
        const value = this.link.value.trim();
        if (!value) {
          notice.show("请输入配对链接或密钥", "warn");
          this.link.focus();
          return;
        }
        if (!value.includes("://")) {
          void this.pair(value);
          return;
        }
        const link = new URL(value);
        if (link.origin !== location.origin) {
          notice.show("配对链接属于另一地址。请直接在浏览器打开该链接，避免把凭证发给错误电脑。", "warn");
          return;
        }
        const ticket = new URLSearchParams(link.hash.slice(1)).get("pair");
        if (!ticket) throw new Error("链接中没有配对凭证");
        void this.pair(ticket);
      } catch (error) {
        notice.report(error);
      }
    });
    element("reconnect", HTMLButtonElement).addEventListener("click", () => {
      if (this.token) controller.connect(this.token);
    });
    element("connect-cancel", HTMLButtonElement).addEventListener("click", () => controller.close(""));
    element("repair", HTMLButtonElement).addEventListener("click", () => this.forget());
    controller.on("state", (state) => {
      if (!state.connected && state.authFailed) this.saveToken(null);
    });
    const settings = element("settings", HTMLDialogElement);
    const confirmation = element("forget-confirmation", HTMLElement);
    const forget = element("forget", HTMLButtonElement);
    const resetConfirmation = () => {
      confirmation.hidden = true;
      forget.hidden = !this.paired;
    };
    element("forget", HTMLButtonElement).addEventListener("click", () => {
      forget.hidden = true;
      confirmation.hidden = false;
      element("forget-cancel", HTMLButtonElement).focus();
    });
    element("forget-cancel", HTMLButtonElement).addEventListener("click", () => {
      resetConfirmation();
      forget.focus();
    });
    element("forget-confirm", HTMLButtonElement).addEventListener("click", () => {
      settings.close();
      this.forget();
      notice.show("已忘记此配对。重启电脑端可撤销连接凭证；若使用配对密钥，还需更换密钥以撤销旧链接。");
    });
    settings.addEventListener("close", resetConfirmation);
  }

  get paired(): boolean { return !!this.token; }

  start(): void {
    try {
      this.token = sessionStorage.getItem("nearby-token");
    } catch {
      this.storageAvailable = false;
      this.notice.show("浏览器禁止会话存储，刷新会失去配对。当前页面仍可使用。", "warn");
    }
    const ticket = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    if (ticket) void this.pair(ticket);
    else if (this.token) this.controller.connect(this.token);
  }

  private forget(): void {
    this.saveToken(null);
    this.controller.close("");
  }

  private saveToken(value: string | null): void {
    this.token = value;
    try {
      if (value) sessionStorage.setItem("nearby-token", value);
      else sessionStorage.removeItem("nearby-token");
    } catch {
      this.storageAvailable = false;
      if (value !== null) this.notice.show("无法保存配对凭证；刷新页面会丢失配对。当前连接仍可使用。", "warn");
    }
  }

  private async pair(ticket: string): Promise<void> {
    this.pairButton.disabled = true;
    this.pairButton.textContent = "正在配对…";
    this.submitting = true;
    this.notice.show();
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 8000);
    try {
      const response = await fetch("/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket }),
        signal: abort.signal,
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(response.status === 429 ? "too many pairing attempts"
          : response.status === 401 ? "pairing link expired, used, or invalid" : errorMessage(detail));
      }
      const result: unknown = await response.json();
      if (typeof result !== "object" || result === null || !("token" in result)
          || typeof result.token !== "string" || result.token.length !== 64) throw new Error("无效的配对响应");
      this.saveToken(result.token);
      this.link.value = "";
      this.controller.connect(result.token);
    } catch (error) {
      this.notice.report(abort.signal.aborted ? new Error("配对请求超时，请检查电脑端与网络后重试") : error);
    } finally {
      clearTimeout(timeout);
      this.submitting = false;
      this.pairButton.disabled = false;
      this.pairButton.textContent = "配对并连接";
    }
  }
}
