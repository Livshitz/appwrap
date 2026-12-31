import { Application, Connectivity, isAndroid } from '@nativescript/core';
import type { AndroidActivityBundleEventData, AndroidActivityNewIntentEventData, OrientationChangedEventData } from '@nativescript/core';
import { bridge } from './bridge';
import { connectivityStatus } from './handlers-extended';
import { startThermalForwarding } from './thermal';
import { isEnvDeepLink, handleEnvDeepLink } from './env-switcher';
import { DeepLinkGate } from './deeplink-gate';

/** A notification-tap payload as the PWA receives it (`parseApnsPayload` / the FCM intent extras). */
export type PushTapPayload = { data: Record<string, unknown>; title?: string; body?: string };

// Warm links held across a page (re)load, cold ones until the handshake (deeplink-gate.ts).
const links = new DeepLinkGate({ emit: (url) => bridge.emit('deeplink.open', { url }) });
// Notification taps the same: iOS often closed the page in the background, so a tap reaches the app while it reloads.
const taps = new DeepLinkGate<PushTapPayload>({ emit: (payload) => bridge.emit('push.tap', payload), takeBack: 'death' });
// A cold-launch env-switch deep link (`<scheme>://env?url=…`). Buffered like a cold deep link until the
// PWA handshake, so the confirm dialog + WebView reload run when the shell is actually ready (not during
// iOS didFinishLaunching / the Android launch-intent read, when no WebView exists yet).
let pendingEnvDeepLink: string | null = null;
let pendingShortcut: string | null = null;
// True only once the PWA's JS has handshaked — i.e. the WebView is actually
// running our bundle and about to subscribe. Native page-load is too early:
// a deeplink.open emitted then lands in a WebView with no listener and is lost
// (the cold-start-from-notification bug). So we gate delivery on the handshake.
let pwaReady = false;
// True once the WebView finished ANY main-frame load (success or failure). Env-switch deep links are
// shell commands (native confirm + reload), so they only need the WebView attached — gating them on
// pwaReady buffered them forever on a broken env, exactly when the link is the only way out.
let shellReady = false;

/** A pending native-side consumer of an inbound deep link (e.g. the Android OAuth flow waiting for
 * the provider's `callbackScheme://…` redirect). Returns true if it CONSUMED the URL — then it's an
 * internal callback, not an app deep link, and must NOT reach the PWA. Set by handlers-oauth. */
let deepLinkInterceptor: ((url: string) => boolean) | null = null;
export function setDeepLinkInterceptor(fn: ((url: string) => boolean) | null): void {
  deepLinkInterceptor = fn;
}

/** A pending native-side REWRITER of an inbound deep link (e.g. shareTarget on iOS relocating shared
 * files from the App Group container into the app cache and rewriting the link to point at them).
 * Runs before the interceptor; returns the URL to deliver (usually unchanged). Set by
 * handlers-share-target. Distinct from the interceptor: a transform forwards, an interceptor consumes. */
let deepLinkTransformer: ((url: string) => string) | null = null;
export function setDeepLinkTransformer(fn: ((url: string) => string) | null): void {
  deepLinkTransformer = fn;
}

/** Called by the iOS delegate (cold start or while running) and Android intents. */
export function onDeepLink(url: string): void {
  if (deepLinkTransformer) {
    try { url = deepLinkTransformer(url); } catch (e) { console.warn('AppWrap: deep-link transform failed', e); }
  }
  // Give a native consumer (OAuth callback) first refusal — a matched OAuth redirect is internal
  // plumbing, not an app deep link, so it's swallowed here and never forwarded to the PWA.
  if (deepLinkInterceptor?.(url)) return;
  // Env-switch deep link (config-gated): a shared PR-preview link that re-points the shell. CONSUMED
  // here — never forwarded to the PWA (it's a shell command, not an app route). The allowlist + confirm
  // gate lives in handleEnvDeepLink; disabled/absent switcher → isEnvDeepLink is false → normal path.
  if (isEnvDeepLink(url)) {
    if (pwaReady || shellReady) void handleEnvDeepLink(url);
    else pendingEnvDeepLink = url; // cold launch — replay on the first page load (or handshake), whichever is first
    return;
  }
  links.link(url, pwaReady); // not ready / mid-load: held — delivered IN the handshake response, or after the load
}

/**
 * Hand the cold-start deep link back IN the handshake response (read-once), so the PWA knows the
 * target route BEFORE first paint and routes immediately — no `/home` flash, no fragile event timer.
 * Returns null when the launch wasn't from a link (or it was already consumed / delivered warm).
 */
export function consumePendingDeepLink(): string | null {
  let url = links.consumePending();
  // Re-apply the transformer: an iOS cold-launch link is ingested in didFinishLaunching, BEFORE
  // main-page init registers transformers (e.g. shareTarget's gfile=→file= relocation) — so the
  // buffered URL may still be raw. Transformers are idempotent (guard on their own markers), so a
  // link already transformed at ingress passes through unchanged.
  if (url && deepLinkTransformer) {
    try { url = deepLinkTransformer(url); } catch (e) { console.warn('AppWrap: deep-link transform failed', e); }
  }
  return url;
}

/** A home-screen shortcut was activated (iOS performActionForShortcutItem / cold-start launchOptions;
 * Android the launch intent's `appwrap_shortcut` extra). Buffered until the handshake like deep links
 * (cold-start: a shortcut that launched the app would otherwise land in a WebView with no listener). */
export function onShortcut(id: string): void {
  if (!id) return;
  if (pwaReady) bridge.emit('app.shortcut', { id });
  else pendingShortcut = id;
}

/** iOS: a non-web NSUserActivity handed to the app (e.g. a CallKit Recents tap → INStartCallIntent). A module pack
 * claims it with setUserActivityHandler (returns true if handled). One that arrives before a handler is set (cold
 * launch: continueUserActivity runs before main-page registers module handlers) is kept and replayed on registration. */
let userActivityHandler: ((activity: any) => boolean) | null = null;
let pendingUserActivity: any = null;
export function setUserActivityHandler(fn: ((activity: any) => boolean) | null): void {
  userActivityHandler = fn;
  if (fn && pendingUserActivity) { const a = pendingUserActivity; pendingUserActivity = null; fn(a); }
}
export function onUserActivity(activity: any): boolean {
  if (userActivityHandler) return userActivityHandler(activity);
  pendingUserActivity = activity;
  return true;
}

/** A tray notification was tapped → the app was re-launched (or foregrounded) with the payload.
 * Buffered until the handshake like deep links, because a cold start from a notification fires this
 * before the WebView is running our bundle — emit it raw and the route is lost, the PWA boots at `/`
 * and an authed user lands on the app's home list instead of the conversation.
 *
 * BOTH platforms route through here: Android from the launch intent, iOS from the
 * UNUserNotificationCenter delegate (handlers-push `onRemoteMessage`, tapped=true). iOS used to
 * `bridge.emit` directly and so had no cold-start buffering at all. */
export function onPushTap(payload: PushTapPayload): void {
  taps.link(payload, pwaReady); // not ready / mid-load: held for the page that comes
}

/**
 * The PWA completed app.handshake → its JS is live and registers its lifecycle listeners right after
 * kit.ready() resolves. A cold-start DEEP LINK is delivered IN the handshake response itself (see
 * `consumePendingDeepLink`), so the PWA routes before first paint — it is NOT flushed here. A push tap
 * goes the same way to a kit that asks for it (`consumePendingPushTap`); for an older kit it still flushes
 * as an event, as shortcuts do (after a beat for listener install).
 */
export function onPwaHandshake(): void {
  if (pwaReady) return;
  pwaReady = true;
  const tap = taps.consumePending();
  if (tap) setTimeout(() => taps.link(tap, true), 500);
  if (pendingShortcut) {
    const id = pendingShortcut;
    pendingShortcut = null;
    setTimeout(() => bridge.emit('app.shortcut', { id }), 500);
  }
  flushPendingEnvDeepLink();
}

/** The tap that launched the app, for the handshake response (read-once). As an event it came 0.5 s after the handshake, and on a slow
 *  start, with the page still loading, a second after that load: by then the page may have decided where to go. */
export function consumePendingPushTap(): PushTapPayload | null { return taps.consumePending(); }

/** iOS: a main-frame load started / ended (the WKWebView navigation delegate) — links wait for the new page. */
export function onMainFrameLoadStarted(died = false): void { links.loadStarted(died); taps.loadStarted(died); }
export function onMainFrameLoadEnded(): void { links.loadEnded(pwaReady); taps.loadEnded(pwaReady); }

/** The WebView finished a main-frame load — success OR failure (a broken env never handshakes). */
export function onShellLoaded(): void {
  shellReady = true;
  flushPendingEnvDeepLink();
}

function flushPendingEnvDeepLink(): void {
  if (!pendingEnvDeepLink) return;
  const link = pendingEnvDeepLink;
  pendingEnvDeepLink = null;
  // Small beat so the WebView is fully attached before the confirm/reload.
  setTimeout(() => void handleEnvDeepLink(link), 500);
}

/** Wire lifecycle + connectivity event forwarding (the PWA subscribes to these). */
export function startEventForwarding(): void {
  Application.on(Application.suspendEvent, () => bridge.emit('app.pause'));
  Application.on(Application.resumeEvent, () => bridge.emit('app.resume'));
  Application.on(Application.orientationChangedEvent, (args: OrientationChangedEventData) =>
    bridge.emit('screen.orientation.change', args?.newValue === 'landscape' ? 'landscape' : 'portrait')
  );

  Connectivity.startMonitoring(() => bridge.emit('network.change', connectivityStatus()));
  startThermalForwarding();

  if (isAndroid) wireAndroidDeepLinks();
}

/** Intents: launch intent (cold start) + onNewIntent (warm, singleTask). Carries both VIEW deep links
 * and FCM notification-tap extras. */
function wireAndroidDeepLinks(): void {
  const emitFromIntent = (intent: android.content.Intent | null | undefined) => {
    try {
      const data = intent?.getData?.();
      if (data) onDeepLink(String(data.toString()));
      const tap = readFcmTapExtras(intent);
      if (tap) onPushTap(tap);
      const shortcutId = intent?.getStringExtra?.('appwrap_shortcut');
      if (shortcutId) {
        onShortcut(String(shortcutId));
        intent.removeExtra?.('appwrap_shortcut'); // consume — don't re-fire on the next relayout read
      }
    } catch (e) {
      console.warn('AppWrap: intent read failed', e);
    }
  };

  Application.android.on(Application.android.activityNewIntentEvent, (args: AndroidActivityNewIntentEventData) =>
    emitFromIntent(args.intent)
  );
  const first = Application.android.startActivity;
  emitFromIntent(first?.getIntent?.());
  // A NEW activity in this live process (the task cleared: a static app shortcut, a widget, a CLEAR_TASK
  // intent) brings a new WebView that handshakes again — its intent is a launch intent, not onNewIntent,
  // so it is buffered for that handshake like a cold start (else the link is never read).
  Application.android.on(Application.android.activityCreatedEvent, (args: AndroidActivityBundleEventData) => {
    if (args.activity === first) return;
    pwaReady = false;
    shellReady = false;
    emitFromIntent(args.activity?.getIntent?.());
  });
}

/** A tapped FCM notification re-launches the activity with the message's data payload as string
 * extras, alongside FCM's own `google.*`/`gcm.*`/`from`/`collapse_key` bookkeeping keys. Detect via
 * those markers; return the app's data keys only. Null when this isn't an FCM-originated intent. */
function readFcmTapExtras(intent: android.content.Intent | null | undefined): { data: Record<string, string> } | null {
  try {
    const extras = intent?.getExtras?.();
    if (!extras || (!extras.containsKey('google.message_id') && !extras.containsKey('from'))) return null;
    const data: Record<string, string> = {};
    const it = extras.keySet().iterator();
    while (it.hasNext()) {
      const k = String(it.next());
      if (k.startsWith('google.') || k.startsWith('gcm.') || k === 'from' || k === 'collapse_key') continue;
      const v = extras.get(k);
      if (v != null) data[k] = String(v);
    }
    return { data };
  } catch (e) {
    console.warn('AppWrap: FCM extras read failed', e);
    return null;
  }
}
