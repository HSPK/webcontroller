import { errorMessage } from "../errors";
import { element } from "./dom";

export type Severity = "info" | "warn" | "error";

export class Notice {
  private readonly text = element("notice-text", HTMLElement);
  private readonly container = element("notice", HTMLElement);
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    element("notice-close", HTMLButtonElement).addEventListener("click", () => this.show());
  }

  show(message = "", severity: Severity = "info"): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.container.dataset.severity = severity;
    this.container.setAttribute("role", severity === "info" ? "status" : "alert");
    this.text.textContent = message;
    this.container.hidden = !message;
    if (message && severity === "info") this.timer = setTimeout(() => this.show(), 3000);
  }

  report = (error: unknown): void => {
    this.show(errorMessage(error), "error");
  };
}
