import { api } from "../../api/client.js";

/**
 * Authenticated file links, app-wide.
 *
 * The API authenticates with a bearer token the app holds in memory. A plain
 * link — <a href="/api/…/pdf"> or window.open("/api/…") — is a browser
 * navigation, which cannot carry that header, so the server answers
 * "UNAUTHORIZED · Sign in to continue" (the quotation PDF download).
 *
 * This intercepts both for same-origin /api/ URLs and fetches the file through
 * the signed-in API client instead, then opens it in a tab or saves it with
 * the server's filename. Every existing download link in the app is fixed
 * without editing each screen, and no token is ever put in a URL.
 *
 * Imported once, for its side effect, at the top of App.jsx.
 */

const API_PREFIX = "/api/";

function asApiUrl(href) {
  try {
    const u = new URL(href, window.location.origin);
    return u.origin === window.location.origin &&
      u.pathname.startsWith(API_PREFIX)
      ? u
      : null;
  } catch {
    return null;
  }
}

function filenameFrom(headers, fallback) {
  const cd = headers?.["content-disposition"] || "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (star) return decodeURIComponent(star[1]);
  return /filename="?([^";]+)"?/i.exec(cd)?.[1] || fallback;
}

async function readError(err) {
  const data = err?.response?.data;
  if (data instanceof Blob) {
    try {
      return (
        JSON.parse(await data.text())?.error?.message ||
        "The file could not be opened."
      );
    } catch {
      /* not JSON */
    }
  }
  return (
    err?.response?.data?.error?.message ||
    err?.message ||
    "The file could not be opened."
  );
}

function notify(message) {
  const el = Object.assign(document.createElement("div"), {
    role: "alert",
    textContent: message,
  });
  Object.assign(el.style, {
    position: "fixed",
    right: "16px",
    bottom: "16px",
    zIndex: 99999,
    maxWidth: "420px",
    padding: "12px 14px",
    background: "#fff1f2",
    color: "#9f1239",
    border: "1px solid #fecdd3",
    borderRadius: "10px",
    font: "13px/1.45 system-ui, sans-serif",
    boxShadow: "0 8px 24px rgba(15,23,42,.12)",
  });
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

/**
 * Fetches an /api/ URL with the user's credentials and delivers it.
 * `win` is a tab opened synchronously during the click, so pop-up blockers
 * allow it; it is pointed at the file once it has arrived.
 */
export async function deliver(url, { download = false, win = null } = {}) {
  const path = url.pathname.replace(/^\/api/, "") + url.search;
  try {
    const res = await api.get(path, { responseType: "blob" });
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
    const href = URL.createObjectURL(blob);
    const name = filenameFrom(
      res.headers,
      url.pathname.split("/").filter(Boolean).slice(-2).join("-"),
    );
    if (download || !win) {
      win?.close();
      const a = Object.assign(document.createElement("a"), {
        href,
        download: name,
      });
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else {
      win.location.href = href;
    }
    setTimeout(() => URL.revokeObjectURL(href), 120_000);
  } catch (err) {
    win?.close();
    notify(await readError(err));
  }
}

let installed = false;
function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  document.addEventListener(
    "click",
    (e) => {
      if (e.defaultPrevented || e.button !== 0) return;
      const a = e.target?.closest?.("a[href]");
      if (!a) return;
      const url = asApiUrl(a.getAttribute("href"));
      if (!url) return;
      e.preventDefault();
      const download =
        a.hasAttribute("download") ||
        /^(1|true)$/i.test(url.searchParams.get("download") || "");
      /* Viewing opens a tab now, during the click, so pop-up blockers allow it. */
      deliver(url, {
        download,
        win: download ? null : window.open("", "_blank"),
      });
    },
    true,
  );

  const nativeOpen = window.open.bind(window);
  window.open = (target, name, features) => {
    const url = target ? asApiUrl(String(target)) : null;
    if (!url) return nativeOpen(target, name, features);
    const download = /^(1|true)$/i.test(url.searchParams.get("download") || "");
    const win = download ? null : nativeOpen("", name || "_blank", features);
    deliver(url, { download, win });
    return win;
  };
}

install();
export default { deliver };
