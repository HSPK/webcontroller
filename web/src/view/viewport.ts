import { element } from "./dom";

export function bindViewport(): void {
  const app = element("app", HTMLElement);
  const sync = () => {
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    app.style.setProperty("--viewport-height", `${height}px`);
    app.style.setProperty("--viewport-top", `${viewport?.offsetTop || 0}px`);
    app.dataset.compact = String(height < 520);
    app.dataset.tight = String(height < 330);
  };
  window.visualViewport?.addEventListener("resize", sync);
  window.visualViewport?.addEventListener("scroll", sync);
  window.addEventListener("resize", sync);
  sync();
}
