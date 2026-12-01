// Screen and safe-area numbers for Settings > Appearance > Display info.
//
// Background: an installed iOS/iPadOS web app with a translucent status bar
// (apple-mobile-web-app-status-bar-style = black-translucent) is drawn from the
// very top of the screen while its viewport stays shorter than the screen by
// the status-bar height (measured: iPad mini 32px, iPhone 62px), which left an
// empty strip at the bottom. Content cannot be painted into that strip, so the
// app now uses an opaque status bar instead (index.html). "shortfall" shows the
// difference, so the effect can be checked on a device.

function isStandalone(): boolean {
  return (
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches
  );
}

let probe: HTMLDivElement | null = null;

/** Top / bottom safe-area insets in CSS px, read from env() through a probe element. */
function safeAreaInsets(): { top: number; bottom: number } {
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
  /** Screen height minus viewport height (0 when the app fills the screen). */
  shortfall: number;
}

export function viewportInfo(): ViewportInfo {
  const landscape = window.innerWidth > window.innerHeight;
  // iOS reports screen.width/height for portrait regardless of rotation.
  const screenHeight = landscape
    ? Math.min(screen.width, screen.height)
    : Math.max(screen.width, screen.height);
  const { top, bottom } = safeAreaInsets();
  return {
    standalone: isStandalone(),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    screenHeight,
    insetTop: top,
    insetBottom: bottom,
    shortfall: Math.max(0, screenHeight - window.innerHeight),
  };
}
