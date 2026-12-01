// Installed iOS/iPadOS web apps with a translucent status bar
// (apple-mobile-web-app-status-bar-style = black-translucent) draw the page
// from the very top of the screen, but WebKit sizes the viewport as if the
// status bar were still taking space. The page then ends above the bottom of
// the screen by about the status-bar height and leaves an empty strip there.
//
// We measure that shortfall instead of guessing it: the physical screen
// height (in CSS px, for the current orientation) minus the viewport height.
// It is applied only when it is positive and no bigger than the top safe-area
// inset (+ a few px), so it switches itself off if WebKit fixes the bug, and it
// never kicks in for split-screen / Stage Manager windows, which are much
// smaller than the screen. The result goes to --pwa-gap, used by .app in CSS.

function isStandalone(): boolean {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches
  );
}

let probe: HTMLDivElement | null = null;

/** Top / bottom safe-area insets in CSS px, read from env() through a probe element. */
export function safeAreaInsets(): { top: number; bottom: number } {
  if (!probe) {
    probe = document.createElement("div");
    probe.style.cssText =
      "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
      "padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)";
    document.body.appendChild(probe);
  }
  const cs = getComputedStyle(probe);
  return { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 };
}

export interface ViewportInfo {
  standalone: boolean;
  innerWidth: number;
  innerHeight: number;
  screenHeight: number;
  insetTop: number;
  insetBottom: number;
  gap: number;
}

export function viewportInfo(): ViewportInfo {
  const landscape = window.innerWidth > window.innerHeight;
  // iOS reports screen.width/height for portrait regardless of rotation.
  const screenHeight = landscape
    ? Math.min(screen.width, screen.height)
    : Math.max(screen.width, screen.height);
  const { top, bottom } = safeAreaInsets();
  const standalone = isStandalone();
  const shortfall = screenHeight - window.innerHeight;
  const gap = standalone && shortfall > 0 && shortfall <= top + 4 ? shortfall : 0;
  return {
    standalone,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    screenHeight,
    insetTop: top,
    insetBottom: bottom,
    gap,
  };
}

function apply(): void {
  const { gap } = viewportInfo();
  document.documentElement.style.setProperty("--pwa-gap", `${gap}px`);
}

export function initPwaViewport(): void {
  if (!isStandalone()) return;
  apply();
  window.addEventListener("resize", apply);
  window.addEventListener("orientationchange", () => setTimeout(apply, 300));
}
