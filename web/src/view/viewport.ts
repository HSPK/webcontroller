import { element } from "./dom";

export function bindViewport(): void {
  const app = element("app", HTMLElement);
  let scheduled = false;
  let lastHeight: number | undefined, lastTop: number | undefined;
  let lastCompact: boolean | undefined, lastTight: boolean | undefined;
  const sync = () => {
    scheduled = false;
    const viewport = window.visualViewport;
    const height = viewport ? viewport.height : window.innerHeight;
    const top = viewport?.offsetTop || 0;
    const compact = height < 520, tight = height < 330;
    if (height !== lastHeight) {
      lastHeight = height;
      app.style.setProperty("--viewport-height", `${height}px`);
    }
    if (top !== lastTop) {
      lastTop = top;
      app.style.setProperty("--viewport-top", `${top}px`);
    }
    if (compact !== lastCompact) {
      lastCompact = compact;
      app.dataset.compact = String(compact);
    }
    if (tight !== lastTight) {
      lastTight = tight;
      app.dataset.tight = String(tight);
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(sync);
  };
  window.visualViewport?.addEventListener("resize", schedule);
  window.visualViewport?.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  sync();
}
