import { errorMessage } from "./errors";
import { MAX_TEXT_BYTES, textBytes } from "./protocol";
import { IntentionalCloseError } from "./transport";
import type { Controller } from "./transport";
import { buttons, element, setDisabled, setText } from "./view/dom";
import type { Notice } from "./view/notice";

interface Options {
  held: () => boolean;
  heldLabels: () => string[];
  releasePointers: () => void;
  changed: () => void;
}

export class TextInput {
  private composing = false;
  private submitting = false;
  private waiting = false;
  private holding = false;
  private feedback = "";
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly text = element("text", HTMLTextAreaElement);
  private readonly count = element("text-count", HTMLElement);
  private readonly result = element("input-result", HTMLElement);
  private readonly surface = element("input-surface", HTMLElement);
  private readonly feedbackContainer = element("input-feedback", HTMLElement);
  private readonly feedbackText = element("input-feedback-text", HTMLElement);
  private readonly release = element("input-release", HTMLButtonElement);
  private readonly send = element("send-text", HTMLButtonElement);
  private readonly enter = element("send-enter", HTMLButtonElement);

  constructor(private readonly controller: Controller, private readonly notice: Notice, private readonly options: Options) {
    this.text.addEventListener("compositionstart", () => {
      options.releasePointers();
      this.composing = true;
      options.changed();
    });
    this.text.addEventListener("compositionend", () => { this.composing = false; options.changed(); });
    this.text.addEventListener("input", () => {
      if (!this.submitting) this.clearFeedback();
      options.changed();
    });
    this.send.addEventListener("click", () => this.submit(false));
    this.enter.addEventListener("click", () => this.submit(true));
    for (const button of buttons(".action-dock button, .send-actions button, #release, #input-release, #notice-close")) {
      const preserveFocus = (event: Event) => { if (document.activeElement === this.text) event.preventDefault(); };
      button.addEventListener("pointerdown", preserveFocus);
      button.addEventListener("mousedown", preserveFocus);
    }
  }

  get busy(): boolean { return this.composing || this.submitting; }
  get sending(): boolean { return this.submitting; }
  setResult(message: string): void {
    this.clearFeedback();
    this.feedback = message;
    this.feedbackTimer = setTimeout(() => {
      this.clearFeedback();
      this.renderFeedback();
    }, 3000);
    this.renderFeedback();
  }

  pointerWaiting(): void {
    if (!this.submitting) return;
    this.waiting = true;
    this.setResult("正在发送… · 请稍候再使用指针");
  }

  private clearFeedback(): void {
    this.feedback = "";
    if (this.feedbackTimer !== null) clearTimeout(this.feedbackTimer);
    this.feedbackTimer = null;
  }

  private renderFeedback(): void {
    const held = this.options.heldLabels();
    if (this.holding && held.length === 0) this.clearFeedback();
    this.holding = held.length > 0;
    const message = this.submitting
      ? this.waiting ? "正在发送… · 请稍候再使用指针" : "正在发送…"
      : held.length ? `已按住 ${held.join(" + ")} · 暂不可发送文本` : this.feedback;
    setText(this.feedbackText, message);
    setText(this.result, message);
    this.feedbackText.title = message;
    this.feedbackContainer.hidden = !message;
    this.surface.dataset.feedback = String(!this.feedbackContainer.hidden);
    this.feedbackContainer.dataset.held = String(held.length > 0 && !this.submitting);
    this.release.hidden = held.length === 0 || this.submitting;
  }

  refresh(): void {
    const bytes = textBytes(this.text.value);
    setText(this.count, `${bytes} / ${MAX_TEXT_BYTES} B`);
    this.count.hidden = bytes <= MAX_TEXT_BYTES;
    this.text.classList.toggle("over-limit", bytes > MAX_TEXT_BYTES);
    const disabled = !this.controller.ready || this.busy || this.options.held() || bytes === 0 || bytes > MAX_TEXT_BYTES;
    setDisabled(this.send, disabled);
    setDisabled(this.enter, disabled);
    this.renderFeedback();
  }

  private async submit(withEnter: boolean): Promise<void> {
    if (this.busy || !this.controller.ready || this.options.held()) return;
    const text = this.text.value;
    if (!text || textBytes(text) > MAX_TEXT_BYTES) return;
    this.text.focus({ preventScroll: true });
    this.submitting = true;
    this.waiting = false;
    this.notice.show();
    this.setResult("正在发送…");
    this.options.changed();
    let textSent = false;
    try {
      await this.controller.send("text", text);
      textSent = true;
      if (this.text.value === text) this.text.value = "";
      if (withEnter) await this.controller.send("chord", [40]);
      this.setResult(withEnter ? "已发送文本并回车" : "已发送文本");
    } catch (error) {
      if (error instanceof IntentionalCloseError) {
        this.clearFeedback();
        return;
      }
      this.setResult(textSent ? "文本已发送，回车结果不确定" : "发送未确认，请检查电脑");
      this.notice.report(new Error(textSent ? `文本已发送，回车失败或结果不确定；未自动重试。${errorMessage(error)}` : errorMessage(error)));
    } finally {
      this.submitting = false;
      this.waiting = false;
      this.options.changed();
    }
  }
}
