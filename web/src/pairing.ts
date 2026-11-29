import { errorMessage } from "./errors";
import type { Controller } from "./transport";
import { element } from "./view/dom";
import type { Notice } from "./view/notice";

export class Pairing {
  private token: string | null = null;
  storageAvailable = true;
  private readonly pairButton = element("pair-button", HTMLButtonElement);
  private readonly link = element("pair-link", HTMLInputElement);

  constructor(private readonly controller: Controller, private readonly notice: Notice) {
    this.pairButton.addEventListener("click", () => {
      try {
        const value = this.link.value.trim();
        if (value && !value.includes("://")) {
          this.pair(value);
          return;
        }
        const link = new URL(value);
        if (link.origin !== location.origin) {
          notice.show("配对链接属于另一地址。请直接在浏览器打开该链接，避免把凭证发给错误电脑。");
          return;
        }
        const ticket = new URLSearchParams(link.hash.slice(1)).get("pair");
        if (!ticket) throw new Error("链接中没有配对凭证");
        this.pair(ticket);
      } catch (error) {
        notice.report(new Error(`请输入有效的配对链接或密钥：${errorMessage(error)}`));
      }
    });
    element("reconnect", HTMLButtonElement).addEventListener("click", () => {
      if (this.token) controller.connect(this.token);
    });
    element("forget", HTMLButtonElement).addEventListener("click", () => {
      element("settings", HTMLDialogElement).close();
      this.saveToken(null);
      controller.suspend();
      element("pairing", HTMLElement).hidden = false;
      element("resume", HTMLElement).hidden = true;
      notice.show("已清除此页面凭证。重启服务可撤销会话凭证；若使用 --key，还需更换密钥以撤销旧配对链接。");
    });
  }

  get paired(): boolean { return !!this.token; }

  start(): void {
    try {
      this.token = sessionStorage.getItem("nearby-token");
    } catch {
      this.storageAvailable = false;
      this.notice.show("浏览器禁止会话存储，刷新会失去配对。当前页面仍可使用。");
    }
    const ticket = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    if (ticket) this.pair(ticket);
    else if (this.token) this.controller.connect(this.token);
  }

  private saveToken(value: string | null): void {
    this.token = value;
    try {
      if (value) sessionStorage.setItem("nearby-token", value);
      else sessionStorage.removeItem("nearby-token");
    } catch {
      this.storageAvailable = false;
      this.notice.show("无法保存配对凭证；刷新页面会丢失配对。当前连接仍可使用。");
    }
  }

  private async pair(ticket: string): Promise<void> {
    this.pairButton.disabled = true;
    this.notice.show();
    try {
      const response = await fetch("/api/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket }),
      });
      if (!response.ok) throw new Error(`配对失败：${await response.text()}`);
      const result: unknown = await response.json();
      if (typeof result !== "object" || result === null || !("token" in result)
          || typeof result.token !== "string" || result.token.length !== 64) throw new Error("无效的配对响应");
      this.saveToken(result.token);
      this.link.value = "";
      this.controller.connect(result.token);
    } catch (error) {
      this.notice.report(error);
    } finally {
      this.pairButton.disabled = false;
    }
  }
}
