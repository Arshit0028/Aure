import axios from "axios";
import { notify, VERB_MESSAGES } from "../lib/notify.js";

export const baseURL = import.meta.env.VITE_API_BASE_URL || "/api";

/*
 * A request that stalls has to end in an error, not in silence. The timeout here was 12,000,000 ms
 * — two hundred minutes — so a dropped connection or a request the server never answered left the
 * screen on its skeletons for ever: no error, no retry, nothing to tell anyone something was wrong.
 * Forty-five seconds is long enough for a host that has to wake from idle, and short enough that a
 * stall becomes a message a person can act on.
 */
export const REQUEST_TIMEOUT_MS = 45_000;          /* a read, or an ordinary save */
export const WRITE_TIMEOUT_MS = 180_000;          /* a save that does real work behind it */
export const UPLOAD_TIMEOUT_MS = 900_000;         /* a spreadsheet of a few thousand rows */
export const api = axios.create({ baseURL, timeout: REQUEST_TIMEOUT_MS });

/* A write is given longer than a read: posting a month of entries, building a PDF or importing a
   sheet is real work, and it must not be cut off at the time a list is allowed. */
api.interceptors.request.use((config) => {
  if (config.timeout && config.timeout !== REQUEST_TIMEOUT_MS) return config;
  const m = String(config.method || "get").toLowerCase();
  if (!["get", "head"].includes(m)) config.timeout = WRITE_TIMEOUT_MS;
  return config;
});

const store = {
  accessToken: localStorage.getItem("ferp.access") || null,
  refreshToken: localStorage.getItem("ferp.refresh") || null,
};

export function setTokens({ accessToken, refreshToken }) {
  store.accessToken = accessToken || null;
  store.refreshToken = refreshToken || store.refreshToken;
  if (accessToken) localStorage.setItem("ferp.access", accessToken);
  else localStorage.removeItem("ferp.access");
  if (refreshToken) localStorage.setItem("ferp.refresh", refreshToken);
  /* The live channel reconnects with the new token (api/realtime.js). */
  window.dispatchEvent(new CustomEvent("ferp:tokens"));
}

/** Current access token, for the live channel's handshake. */
export const accessToken = () => store.accessToken;

export function clearTokens() {
  store.accessToken = null;
  store.refreshToken = null;
  localStorage.removeItem("ferp.access");
  localStorage.removeItem("ferp.refresh");
  window.dispatchEvent(new CustomEvent("ferp:tokens"));
  /* The next person on this browser starts in their own plants, not this person's pick. */
  setWorkingPlant(null);
}

/*
 * The working plant: one of the plants this person is assigned, picked in the
 * plant switcher. Sent on every request as X-Plant; the server narrows to it
 * and ignores a plant the person is not assigned (it can never widen access).
 */
const PLANT_KEY = "ferp.plant";
const readPlant = () => {
  try {
    return localStorage.getItem(PLANT_KEY) || null;
  } catch {
    return null;
  }
};
export const getWorkingPlant = () => readPlant();
export function setWorkingPlant(id) {
  try {
    if (id) localStorage.setItem(PLANT_KEY, String(id));
    else localStorage.removeItem(PLANT_KEY);
  } catch {
    /* storage blocked: the switcher simply shows all plants */
  }
}

export const hasSession = () => Boolean(store.accessToken);

api.interceptors.request.use((config) => {
  if (store.accessToken)
    config.headers.Authorization = `Bearer ${store.accessToken}`;
  const plant = readPlant();
  if (plant) config.headers["X-Plant"] = plant;
  return config;
});

/* A read that meets a brief blip — a dropped connection, a release switching over (502/503/504),
   a busy moment (429) — is retried quietly up to twice before anyone sees an error. Only reads:
   a save is never sent twice by this. */
const TRANSIENT = new Set([429, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function retryDelay(error, attempt) {
  const h = error.response?.headers || {};
  const after = Number(h["retry-after"] ?? h["ratelimit-reset"]);
  if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 5000);
  return (attempt === 1 ? 400 : 1200) + Math.random() * 250;
}

/** Refreshes once on a 401, then replays the original request. */
let refreshing = null;
api.interceptors.response.use(
  (res) => res,
  async (error) => {
    const original = error.config || {};
    const status = error.response?.status;

    const read = ["get", "head"].includes(
      String(original.method || "get").toLowerCase(),
    );
    /* A read that timed out is retried once like any other blip — the first attempt may simply
       have met a host still waking up. A cancelled request is never retried. */
    const timedOut = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";
    const blip = error.response
      ? TRANSIENT.has(status)
      : !axios.isCancel(error) && Boolean(original.url);
    if (read && timedOut && (original._attempt || 0) < 1) {
      original._attempt = (original._attempt || 0) + 1;
      return api(original);
    }
    if (read && blip && (original._attempt || 0) < 2) {
      original._attempt = (original._attempt || 0) + 1;
      await sleep(retryDelay(error, original._attempt));
      return api(original);
    }

    if (
      status === 401 &&
      store.refreshToken &&
      !original._retried &&
      !original.url?.includes("/auth/refresh")
    ) {
      original._retried = true;
      try {
        refreshing =
          refreshing ||
          axios.post(`${baseURL}/auth/refresh`, {
            refreshToken: store.refreshToken,
          });
        const { data } = await refreshing;
        refreshing = null;
        setTokens(data.data);
        original.headers = {
          ...original.headers,
          Authorization: `Bearer ${data.data.accessToken}`,
        };
        return api(original);
      } catch {
        refreshing = null;
        clearTokens();
        notify.warn(
          "Signed out",
          "Your session expired. Sign in again to continue.",
        );
        window.dispatchEvent(new CustomEvent("ferp:signed-out"));
      }
    }

    /* A PDF / file request asks for a Blob, so its JSON error arrives as a Blob
       too — read it, or the toast says only "Request failed with status code
       500" and the server's actual reason is lost. */
    let body = error.response?.data;
    if (
      typeof Blob !== "undefined" &&
      body instanceof Blob &&
      /json/i.test(body.type || "")
    ) {
      try {
        body = JSON.parse(await body.text());
      } catch {
        /* keep the blob */
      }
    }
    const payload = body?.error;
    const err = Object.assign(
      new Error(payload?.message || error.message || "Request failed"),
      {
        code: payload?.code,
        details: payload?.details,
        requestId: payload?.requestId,
        status,
      },
    );

    /* Global error notifications. The 401 handled by the refresh flow above
       never reaches here on success; a failed refresh dispatches
       ferp:signed-out, which gets its own message below. Callers that show
       errors themselves can opt out with { silent: true }. */
    if (!axios.isCancel(error) && !original.silent && status !== 401) {
      notify.error(
        status >= 500 ? "The server had a problem" : err.message,
        status >= 500
          ? `${err.message}${err.requestId ? ` (reference ${err.requestId})` : ""}`
          : undefined,
      );
    }

    return Promise.reject(err);
  },
);

/** Unwraps the {data, meta, error} envelope.
 *
 *  Mutations raise a success toast automatically. Control it per call:
 *    post(url, body, { notify: 'Work order released' })  — custom message
 *    post(url, body, { silent: true })                   — no toast at all
 */
export async function request(method, url, body, config = {}) {
  const { notify: notifyMsg, silent, ...axiosConfig } = config;
  const res = await api.request({
    method,
    url,
    data: body,
    silent,
    ...axiosConfig,
  });

  const verb = String(method).toLowerCase();
  if (!silent && VERB_MESSAGES[verb]) {
    notify.success(
      typeof notifyMsg === "string" ? notifyMsg : VERB_MESSAGES[verb],
    );
  }

  return { data: res.data?.data, meta: res.data?.meta };
}

/* `config.silent` suppresses the error toast (used by background refreshes). */
export const get = (url, params, config = {}) =>
  request("get", url, undefined, {
    params,
    ...(config.silent ? { silent: true } : {}),
  });
export const post = (url, body, config) => request("post", url, body, config);
export const patch = (url, body) => request("patch", url, body);
export const put = (url, body, config) => request("put", url, body, config);
export const del = (url) => request("delete", url);

export async function upload(url, formData, onProgress) {
  const res = await api.post(url, formData, {
    headers: { "Content-Type": "multipart/form-data" },
    timeout: UPLOAD_TIMEOUT_MS,
    onUploadProgress: (e) =>
      onProgress?.(e.total ? Math.round((e.loaded / e.total) * 100) : 0),
  });
  notify.success("File uploaded");
  return { data: res.data?.data, meta: res.data?.meta };
}

/**
 * The payload of an axios response from this API.
 *
 * The API answers `{ data, meta, error }`. A plain `r.data.data ?? r.data`
 * falls back to the whole envelope when the payload is legitimately `null`
 * ("no shipment yet") — the envelope is truthy, so the screen showed a phantom
 * record (the "Dispatched · Invalid Date" card). This keeps `null` as `null`.
 */
export const unwrap = (r) => {
  const body = r?.data;
  if (
    body &&
    typeof body === "object" &&
    !(body instanceof Blob) &&
    "data" in body &&
    "error" in body
  )
    return body.data;
  return body;
};
