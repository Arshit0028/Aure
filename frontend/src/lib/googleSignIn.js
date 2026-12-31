import { Capacitor } from "@capacitor/core";
import { get, post } from "../api/client.js";
import { googleAuthorizationDestination } from "./trustedDestinations.js";

/**
 * Sign in with Google (work account) and connect Gmail for sending — rounds 119, 121.
 * Both work only for an address an administrator has verified (Setup › Mail › Google addresses).
 *
 * The browser makes a random value for each sign-in and keeps it in this tab only (sessionStorage).
 * The server keeps just its hash, and the one-time ticket Google's answer produces is exchanged only
 * together with that value — so a sign-in link sent by someone else cannot put this browser into
 * their account. Google's answer comes back in the address's #fragment, which never reaches a server log.
 *
 * Google refuses sign-in inside an app's embedded web view, so the phone app keeps password sign-in.
 */

const KEY = "ferp.google.client";
let config = null;

export const inNativeApp = () => Capacitor.isNativePlatform?.() === true;

export async function googleConfig({ force = false } = {}) {
  if (inNativeApp()) return { enabled: false, passwordLogin: true };
  if (force) config = null;
  if (!config) {
    config = get("/auth/google/config", undefined, { silent: true })
      .then((r) => r.data || { enabled: false, passwordLogin: true })
      .catch(() => { config = null; return { enabled: false, failed: true }; });
  }
  return config;
}

const randomValue = () => {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function startGoogleSignIn(hint) {
  const client = randomValue();
  sessionStorage.setItem(KEY, client);
  const { data } = await post("/auth/google/start", { client, origin: window.location.origin, hint: hint && hint.includes("@") ? hint : undefined }, { silent: true });
  window.location.assign(googleAuthorizationDestination(data.url));
}

/** The value this tab made for the sign-in in progress — read once. */
export function takeClient() {
  const c = sessionStorage.getItem(KEY);
  sessionStorage.removeItem(KEY);
  return c;
}

/** Send the signed-in person to Google to allow sending from their Gmail, then back to `returnTo`. */
export async function connectGmail(returnTo = window.location.pathname) {
  const { data } = await post("/auth/google/connect", { origin: window.location.origin, return: returnTo }, { silent: true });
  window.location.assign(googleAuthorizationDestination(data.url));
}

/** A value from the address's #fragment, removed from the address bar once read. */
export function takeFromHash(name) {
  const h = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const v = h.get(name);
  if (v !== null) {
    h.delete(name);
    const rest = h.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`);
  }
  return v;
}

export const GOOGLE_MESSAGES = {
  EXPIRED: "The Google sign-in took too long or was already used. Try again.",
  DENIED: "Google sign-in was cancelled.",
  WRONG_DOMAIN: "Use your verified work Google Workspace account (not a personal Gmail).",
  NOT_VERIFIED: "Google has not verified this email address yet.",
  NO_ACCOUNT: "There is no ERP account for that email. Ask your administrator to create your account and verify your email in Setup › Mail.",
  INACTIVE: "Your ERP account is not active. Ask your administrator.",
  MISMATCH: "That Google account is not the one on your ERP login. Choose your own work account.",
  NOT_APPROVED: "Your Google email has not been verified by the administrator yet. Your sign-in request has been logged — try again once an administrator verifies your email in Setup › Mail.",
  FAILED: "Google sign-in did not complete. Try again.",
  NO_SEND: "Google is connected, but sending was not allowed. Connect again and tick “Send email on your behalf”.",
  CONNECTED: "Gmail connected — mail you send from the ERP now leaves from your own Gmail.",
};

export default { googleConfig, startGoogleSignIn, takeClient, connectGmail, takeFromHash, inNativeApp, GOOGLE_MESSAGES };
