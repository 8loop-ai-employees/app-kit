/**
 * Keeps an app's light or dark theme 8loop's. Embedded in 8loop, the app follows the theme 8loop's
 * user chose there: it asks the frame's parent with `8loop:theme-request`, and 8loop answers, and
 * tells it again at each change, with `8loop:theme`. A message counts only from the frame's parent
 * at the issuer's origin, which `/auth/config` names, as sign-in's do. In a tab of its own, or until
 * 8loop answers, the app follows the browser's `prefers-color-scheme`, which 8loop's own default
 * follows too.
 *
 * The theme is the `dark` class on `<html>`, which the kit's theme.css keys its dark tokens to, and
 * the root's `color-scheme`, which native controls and scrollbars follow.
 */

export const THEME_TYPE = "8loop:theme";
export const THEME_REQUEST_TYPE = "8loop:theme-request";

const DARK_QUERY = "(prefers-color-scheme: dark)";

/** @typedef {"light" | "dark"} Theme */

/**
 * @param {object} [options]
 * @param {string} [options.issuer]  8loop's issuer; read from configUrl when omitted
 * @param {string} [options.configUrl]
 * @param {(theme: Theme) => void} [options.onChange]  told each theme applied
 * @returns {() => void} stops following
 */
export function followTheme({ issuer, configUrl = "/auth/config", onChange } = {}) {
  const win = globalThis.window;
  const root = globalThis.document?.documentElement;
  if (!win || !root) return () => {};

  let stopped = false;
  /** Set once 8loop has answered: from then on its theme, not the browser's, is the app's. */
  let fromHost = false;

  /** @param {Theme} theme */
  const apply = (theme) => {
    root.classList.toggle("dark", theme === "dark");
    root.style.colorScheme = theme;
    onChange?.(theme);
  };

  const media = typeof win.matchMedia === "function" ? win.matchMedia(DARK_QUERY) : null;
  const onMedia = () => {
    if (!fromHost && !stopped) apply(media?.matches ? "dark" : "light");
  };
  onMedia();
  media?.addEventListener?.("change", onMedia);

  const embedded = win.parent && win.parent !== win;
  /** @type {((event: MessageEvent) => void) | null} */
  let onMessage = null;
  if (embedded) {
    const issuerOrigin = (issuer ? Promise.resolve(issuer) : readIssuer(configUrl)).then(originOf);
    issuerOrigin.then(
      (origin) => {
        if (stopped || !origin) return;
        onMessage = (event) => {
          if (event.source !== win.parent || event.origin !== origin) return;
          const theme = event.data?.type === THEME_TYPE ? event.data.theme : undefined;
          if (theme !== "light" && theme !== "dark") return;
          fromHost = true;
          apply(theme);
        };
        win.addEventListener("message", onMessage);
        win.parent.postMessage({ type: THEME_REQUEST_TYPE }, origin);
      },
      // With no issuer to trust, the browser's preference stands.
      () => {},
    );
  }

  return () => {
    stopped = true;
    media?.removeEventListener?.("change", onMedia);
    if (onMessage) win.removeEventListener("message", onMessage);
  };
}

/** @param {string} configUrl */
async function readIssuer(configUrl) {
  const response = await globalThis.fetch(configUrl);
  if (!response.ok) throw new Error(`${configUrl} answered ${response.status}`);
  return (await response.json()).issuer;
}

/**
 * A URL's origin, or null when it has none a message can be posted to: an opaque one serialises as
 * "null", which postMessage refuses as a target.
 * @param {unknown} url
 */
function originOf(url) {
  try {
    const origin = typeof url === "string" ? new URL(url).origin : null;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}
