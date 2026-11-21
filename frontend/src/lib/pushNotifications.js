import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { post, del } from '../api/client.js';

/**
 * Phone notifications, app side.
 *
 * The web app never calls any of this: `Capacitor.isNativePlatform()` is false
 * in a browser, every function below returns early, and the bell keeps being
 * live over the socket exactly as it was. Inside the APK the same build also
 * registers a device with the backend and listens for what Firebase sends it.
 *
 * Three things are deliberate:
 *
 *   The token is registered after sign-in, not at launch. Before sign-in there
 *   is nobody to register it against, and a token filed under the wrong person
 *   is worse than no token: a shared phone would keep buzzing for whoever used
 *   it last.
 *
 *   Nothing here throws. A phone that refuses the permission, an old Android
 *   without Play Services, a backend that 500s — all of it ends in a console
 *   line. Not being able to buzz is never a reason to stop someone working.
 *
 *   A notification is suppressed while the app is open. The bell is already
 *   live over the socket, so a system notification on top is the same news
 *   twice, and the second one trains people to ignore the first.
 */

/*
 * Replaced at build time by vite.config.js with whether
 * android/app/google-services.json exists. It has to be decided then, not now:
 * Capacitor's bridge does not turn a throwing plugin method into a rejected
 * promise. Bridge.callPluginMethod catches the exception, logs "Serious error
 * executing plugin" and rethrows it as a RuntimeException on the task thread,
 * which takes the app down. FirebaseMessaging.getInstance() throws exactly that
 * when Firebase was never configured — so a try/catch around register() here
 * would catch nothing and the app would die on sign-in. The only safe move is
 * not to call it.
 */
const configured = typeof __PUSH_CONFIGURED__ !== 'undefined' && __PUSH_CONFIGURED__ === true;

const isNative = () => Capacitor.isNativePlatform?.() === true;

/** Native, and built against a real Firebase project. Both, or nothing happens. */
const canPush = () => isNative() && configured;

let currentToken = null;
let listenersBound = false;
let onOpen = null; /* set by start(); called with the link to open */

/** The token this device last registered, if any. */
export const deviceToken = () => currentToken;

async function registerToken(token) {
  currentToken = token;
  try {
    await post('/notifications/devices', {
      token,
      platform: Capacitor.getPlatform?.() || 'android',
      appId: 'com.nemr.erp.sales',
    }, { silent: true });
  } catch (err) {
    console.warn('[push] could not register this phone with the server', err);
  }
}

function bindListeners() {
  if (listenersBound) return;
  listenersBound = true;

  PushNotifications.addListener('registration', (t) => { registerToken(t?.value); });

  PushNotifications.addListener('registrationError', (err) => {
    /* Usually a device with no Play Services, or a google-services.json that
       does not match the application id. Neither is recoverable here. */
    console.warn('[push] this phone could not register with Firebase', err);
  });

  /* Arrived while the app is open: the socket already updated the bell. */
  PushNotifications.addListener('pushNotificationReceived', () => {});

  /* The person tapped the notification. */
  PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    const link = action?.notification?.data?.link;
    if (link && onOpen) onOpen(String(link));
  });
}

/**
 * Ask for the permission, register, and start listening. Safe to call more than
 * once. `openLink` is handed the in-app path a tapped notification points at.
 */
export async function start({ openLink } = {}) {
  if (!isNative()) return { ok: false, reason: 'web' };
  if (!configured) return { ok: false, reason: 'no-firebase-config' };
  onOpen = openLink || onOpen;
  try {
    let status = await PushNotifications.checkPermissions();
    /* Android 13 and later ask at runtime; before that it is granted already. */
    if (status.receive === 'prompt' || status.receive === 'prompt-with-rationale') {
      status = await PushNotifications.requestPermissions();
    }
    if (status.receive !== 'granted') return { ok: false, reason: 'denied' };
    bindListeners();
    await PushNotifications.register();
    return { ok: true };
  } catch (err) {
    console.warn('[push] could not start', err);
    return { ok: false, reason: 'error' };
  }
}

/** Drop this phone's registration — called on sign-out. */
export async function stop() {
  if (!canPush() || !currentToken) return;
  try {
    /* del() takes no config, so the token goes in the query string. */
    await del(`/notifications/devices?token=${encodeURIComponent(currentToken)}`);
  } catch { /* signing out matters more than tidying up */ }
  currentToken = null;
}

/** The app's own on/off switch. Android's per-app setting sits on top of this. */
export async function setEnabled(enabled) {
  if (!canPush()) return false;
  try {
    await post('/notifications/devices/enabled', { enabled, token: currentToken || undefined }, { silent: true });
    return enabled;
  } catch (err) {
    console.warn('[push] could not change the setting', err);
    return !enabled;
  }
}

/** Whether this build can buzz a phone at all — hides the switch everywhere else. */
export const supported = () => canPush();

export default { start, stop, setEnabled, supported, deviceToken };
