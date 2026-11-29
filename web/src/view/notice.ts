import { errorMessage } from "../errors";
import { element } from "./dom";

export class Notice {
  private readonly text = element("notice-text", HTMLElement);
  private readonly container = element("notice", HTMLElement);

  constructor() {
    element("notice-close", HTMLButtonElement).addEventListener("click", () => this.show());
  }

  show(message = ""): void {
    this.text.textContent = message;
    this.container.hidden = !message;
  }

  report = (error: unknown): void => {
    this.show(errorMessage(error));
  };
}
