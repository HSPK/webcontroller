import { errorMessage } from "./errors";
import { MAX_TEXT_BYTES, textBytes } from "./protocol";
import { IntentionalCloseError } from "./transport";
import type { Controller } from "./transport";
import { buttons, element, setDisabled, setText } from "./view/dom";
import type { Notice } from "./view/notice";

interface Options {
  held: () => boolean;
  releasePointers: () => void;
  changed: () => void;
}

export class TextInput {
  private composing = false;
  private submitting = false;
  private waiting = false;
  private feedback = "";
  private lastText = "";
  private lastBytes = 0;
  private renderedBytes = -1;
  private lastMessage?: string;
  private lastFeedbackHidden?: boolean;
  private lastOverLimit?: boolean;
  private lastSendDisabled?: boolean;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly text = element("text", HTMLTextAreaElement);
  private readonly count = element("text-count", HTMLElement);
  private readonly result = element("input-result", HTMLElement);
  private readonly surface = element("input-surface", HTMLElement);
  private readonly feedbackContainer = element("input-feedback", HTMLElement);
  private readonly feedbackText = element("input-feedback-text", HTMLElement);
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
    for (const button of buttons(".action-dock button, .send-actions button, #release, #notice-close")) {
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
    const message = this.submitting
      ? this.waiting ? "正在发送… · 请稍候再使用指针" : "正在发送…"
      : this.feedback;
    if (message !== this.lastMessage) {
      this.lastMessage = message;
      setText(this.feedbackText, message);
      setText(this.result, message);
      this.feedbackText.title = message;
    }
    const hidden = !message;
    if (hidden !== this.lastFeedbackHidden) {
      this.lastFeedbackHidden = hidden;
      this.feedbackContainer.hidden = hidden;
      this.surface.dataset.feedback = String(!hidden);
    }
  }

  private bytesFor(text: string): number {
    if (text !== this.lastText) {
      this.lastBytes = textBytes(text);
      this.lastText = text;
    }
    return this.lastBytes;
  }

  refresh(): void {
    const bytes = this.bytesFor(this.text.value);
    if (bytes !== this.renderedBytes) {
      this.renderedBytes = bytes;
      setText(this.count, `${bytes} / ${MAX_TEXT_BYTES} B`);
    }
    const overLimit = bytes > MAX_TEXT_BYTES;
    if (overLimit !== this.lastOverLimit) {
      this.lastOverLimit = overLimit;
      this.count.hidden = !overLimit;
      this.text.classList.toggle("over-limit", overLimit);
    }
    const disabled = !this.controller.ready || this.busy || this.options.held() || bytes === 0 || overLimit;
    if (disabled !== this.lastSendDisabled) {
      this.lastSendDisabled = disabled;
      setDisabled(this.send, disabled);
      setDisabled(this.enter, disabled);
    }
    this.renderFeedback();
  }

  private async submit(withEnter: boolean): Promise<void> {
    if (this.busy || !this.controller.ready || this.options.held()) return;
    const text = this.text.value;
    if (!text || this.bytesFor(text) > MAX_TEXT_BYTES) return;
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
      this.setResult(textSent ? "文本已发送，回车未确认" : "发送未确认");
      if (textSent) {
        this.notice.report(new Error(`文本已发送，回车未确认：${errorMessage(error)}`));
      } else if (this.controller.ready) {
        this.notice.report(new Error(errorMessage(error)));
      }
    } finally {
      this.submitting = false;
      this.waiting = false;
      this.options.changed();
    }
  }
}
