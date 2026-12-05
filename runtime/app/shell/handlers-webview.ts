import { Color, Utils, isIOS, isAndroid, Application, AndroidApplication, knownFolders, path as nsPath, File } from '@nativescript/core';
import { bridge } from './bridge';
import { createUiDelegate } from './ios-ui-delegate';
import { handleWebPermissionRequest } from './android-helpers';
import { SHELL_CONFIG } from './config';

const err = (code: string, message: string) => Object.assign(new Error(message), { code });

/** WKWebView properties whose change is a navigation-state change (KVO-observable). */
const KVO_KEYS = ['URL', 'title', 'canGoBack', 'canGoForward', 'loading'];

/**
 * In-app WebView OVERLAY (iOS) — a second, full WKWebView layered over the app's own WebView, below
 * `top` CSS px and above `bottom` CSS px (so the page keeps its own top bar / bottom dock visible). Unlike `browser.open`
 * (SFSafariViewController: modal, its own chrome, isolated cookies), this is chrome-less, page-driven
 * and shares the PERSISTENT default data store (cookies/logins survive relaunch).
 *
 *   webview.open  {url, top?, bottom?}          — show (or, if open, navigate + show / re-inset)
 *   webview.nav   {op:'back'|'forward'|'reload'|'go', url?}
 *   webview.hide / webview.show {top?,bottom?,contentTop?,collapse?}  — keep state, reveal/cover the page beneath (show re-insets)
 *   webview.close                               — tear down; emits `webview.closed`
 *   webview.cookies {cookies: Cookie[]}         — write cookies into the overlay's (persistent) jar; resolves {set}
 *                                                 once all are stored (Bare Remote's opt-in "sign in like the Mac")
 *   webview.snapshot {width?, quality?}         — what the overlay shows now as a JPEG ~`width` px wide (default 360,
 *                                                 quality 0.6); resolves {jpeg: base64, width, height}. Must run while
 *                                                 it is still shown (take it before hide/close).
 *   webview.eval {js, world?}                   — run `js` (an ASYNC function body: may `await`, `return`s the result) in the
 *                                                 overlay's page; resolves {result} (the returned value, JSON round-tripped).
 *                                                 `world` = a named isolated JS world (iOS; Android has one world). The
 *                                                 hub's own (trusted) origin only — never in bridge-origin's FOREIGN_ALLOWED.
 *   webview.fab {show, bottom?, right?, size?, color?, symbol?, text?, label?}
 *                                               — a round floating button over the app AND the overlay (an "assistant"
 *                                                 button that stays tappable while a page is shown): `bottom`/`right` = CSS px
 *                                                 from the app WebView's bottom-right, `size` (52), `color` #rrggbb, `symbol` an
 *                                                 SF Symbol (iOS, default 'sparkles'), `text` its glyph on Android ('✦'),
 *                                                 `label` = accessibility, `radius` (default round), symbol/text '' = a
 *                                                 plain shape. show:false hides it. Taps emit `webview.fab`.
 *   webview.float {on, hit?: [{x,y,w,h}]}      — the app's WebView draws OVER the overlay (transparent wherever its own page
 *                                                 is), e.g. chat bubbles floating over a shown page without resizing it.
 *                                                 Touches inside `hit` (app CSS px) go to the app; everywhere else to the
 *                                                 overlay. Call again to move the rects; on:false restores. iOS + Android (there
 *                                                 the app's root goes over the overlay; its backdrop colour moves beneath).
 * Events: `webview.state` {url,title,canGoBack,canGoForward,loading} on every navigation change; `webview.scroll`
 * {y,user,dragging} (Android with `collapse` px: also `bar`, the overlay slid up that far under a collapsing bar, by the drag itself); `webview.edgeSwipe` {dir} (iOS: an edge swipe WebKit has no stack for); `webview.fab` on a tap.
 *
 * Swipe back/forward on, target=_blank/window.open loads in place (shared ios-ui-delegate), keyboard +
 * safe areas left to the page (contentInsetAdjustment never: edge to edge, env(safe-area-inset-*) set).
 * Android: an android.webkit.WebView added to the activity's content frame, margins derived from the app
 * WebView's box (re-applied when it re-lays out), cookies via the process-wide CookieManager (persistent),
 * getUserMedia via the shared permission handler, _blank in place (no multiple-window support).
 */
/** A cookie as data (Bare's desktop `remote.cookies` shape); `expires` = unix seconds, absent = session cookie. */
type Cookie = { name: string; value: string; domain: string; path?: string; secure?: boolean; httpOnly?: boolean; expires?: number | null; sameSite?: string | null };
const cookieList = (p: { cookies?: Cookie[] } | null): Cookie[] => {
  const l = p?.cookies;
  if (!Array.isArray(l)) throw err('NATIVE_ERROR', 'webview.cookies: cookies[] required');
  return l.filter((c) => c && c.name && c.domain);
};

/** webview.eval: the page side wraps the body so any value crosses as JSON (undefined → null). */
const evalBody = (js: string) => `const __v = await (async () => { ${js}\n })(); return JSON.stringify(__v === undefined ? null : __v);`;
const evalJs = (p?: { js?: string } | null) => {
  const js = String(p?.js ?? '');
  if (!js) throw err('NATIVE_ERROR', 'webview.eval: empty js');
  return js;
};
/** webview.fab params (sizes in CSS px). */
type Fab = { show?: boolean; bottom?: number; right?: number; size?: number; radius?: number; color?: string; symbol?: string; text?: string; label?: string };
const fabOpts = (p?: Fab | null) => ({
  show: !!p?.show, bottom: Math.max(0, Number(p?.bottom) || 16), right: Math.max(0, Number(p?.right) || 16),
  size: Math.min(96, Math.max(32, Number(p?.size) || 52)), rgb: /^#?([0-9a-f]{6})$/i.exec(String(p?.color ?? '').trim())?.[1] ?? '2f6b4c',
  symbol: p?.symbol === '' ? '' : String(p?.symbol || 'sparkles'), text: p?.text === '' ? '' : String(p?.text || '✦'),
  radius: p?.radius === undefined ? null : Math.max(0, Number(p.radius) || 0), label: String(p?.label || 'Assistant'),
});
/** webview.float hit rects (app CSS px); junk entries dropped. */
const floatRects = (l: unknown) => (Array.isArray(l) ? l : []).map((r: any) => ({ x: +r?.x, y: +r?.y, w: +r?.w, h: +r?.h }))
  .filter((r) => [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0);
const parsed = (s: unknown) => { try { return JSON.parse(String(s)); } catch { return s ?? null; } };
const EVAL_TIMEOUT = 30000;

/** webview.snapshot params → target pixel width (clamped) + JPEG quality 0..1. */
const snapOpts = (p?: { width?: number; quality?: number } | null) => ({
  width: Math.round(Math.min(1024, Math.max(64, Number(p?.width) || 360))),
  quality: Math.min(1, Math.max(0.1, Number(p?.quality) || 0.6)),
});

/** webview.float is on: the app WebView must stay see-through (keyboard.ts's backdrop paint skips it). */
export let appFloating = false;
/** Android: while floating, the app's backdrop colour (ui.setBackgroundColor) is painted UNDER the overlay — the NS root
 *  above it must stay clear. Returns false when not floating (the caller paints the root as usual). */
export let paintFloatBackdrop: (color: string) => boolean = () => false;

/**
 * Hooks for module packs on the overlay (e.g. a content blocker) — generic, no policy here:
 *   onCreated(cb)      cb(view) for each new overlay BEFORE its first load (+ at once for a live one); returns unsubscribe.
 *                      iOS: the WKWebView (attach WKContentRuleLists to its configuration.userContentController).
 *   current()          the live overlay view, or null.
 *   setRequestFilter   Android: fn(req) → true = answer the sub-resource request with an empty response; null = none.
 *                      The intercepting client is installed only while a filter is set (shouldInterceptRequest runs
 *                      on the JS thread, a hop per request); retired ones are parked (an in-flight call can't hit a
 *                      collected peer). `page` = the overlay's main document URL.
 */
export type WebViewRequest = { url: string; page: string; mainFrame: boolean; accept: string };
const createdHooks = new Set<(view: any) => void>();
let overlayView: any = null;
let requestFilter: ((r: WebViewRequest) => boolean) | null = null;
let onFilterChange = () => {};
export const webviewHooks = {
  onCreated(cb: (view: any) => void): () => void {
    createdHooks.add(cb);
    if (overlayView) cb(overlayView);
    return () => createdHooks.delete(cb);
  },
  current: (): any => overlayView,
  setRequestFilter(fn: ((r: WebViewRequest) => boolean) | null): void { requestFilter = fn; Utils.dispatchToMainThread(() => onFilterChange()); },
};
const created = (view: any) => {
  overlayView = view;
  for (const cb of createdHooks) { try { cb(view); } catch (e) { console.warn('[webview] onCreated hook failed', e); } }
};

export function registerWebViewHandlers(): void {
  if (isIOS) registerIos();
  else if (isAndroid) registerAndroid();
}



function registerIos(): void {
  // Strong refs — WKWebView holds its delegates weakly and KVO observers aren't retained.
  let wv: WKWebView | null = null;
  let observer: NSObject | null = null;
  let uiDelegate: WKUIDelegate | null = null;
  let topConstraint: NSLayoutConstraint | null = null;
  let bottomConstraint: NSLayoutConstraint | null = null;
  let EdgeTarget: any = null, edgeTarget: any = null, edgeBack: UIScreenEdgePanGestureRecognizer | null = null, edgeFwd: UIScreenEdgePanGestureRecognizer | null = null;
  let emitQueued = false;
  let ObserverClass: any; // KVO sink, built once (ObjC class names are global)
  let fab: UIButton | null = null;
  let fabTarget: any = null, FabTargetClass: any; // its tap target (an exposedMethods NSObject, built once)
  let fabBottom: NSLayoutConstraint | null = null, fabRight: NSLayoutConstraint | null = null, fabW: NSLayoutConstraint | null = null, fabH: NSLayoutConstraint | null = null;
  // webview.float: the app WebView renders above the overlay (layer zPosition — draw order only) while the overlay stays
  // first in hit-testing (subview order): it sits in a pass-through wrapper that declines the touches inside `floatHit`
  // (app CSS px), which fall to the app. (A wrapper, not a WKWebView subclass: its super hitTest recursed in NativeScript.)
  let floating = false, floatHit: { x: number; y: number; w: number; h: number }[] = [], hostBg: UIColor | null = null, hostOpaque = true;
  let wrap: UIView | null = null, WrapClass: any;
  const appHit = (view: UIView, pt: CGPoint) => {
    const host = bridge.getWebView()?.ios as UIView | undefined;
    if (!floating || !host) return false;
    const p = view.convertPointToView(pt, host);
    return floatHit.some((r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
  };
  /** The button stays above the overlay (which comes to the front on open/show). */
  const fabFront = () => { if (fab && !fab.hidden) fab.superview?.bringSubviewToFront(fab); };

  const state = () => ({
    url: wv?.URL?.absoluteString ?? '',
    title: wv?.title ?? '',
    canGoBack: !!wv?.canGoBack,
    canGoForward: !!wv?.canGoForward,
    loading: !!wv?.loading,
  });

  // Several KVO keys flip together on one navigation — coalesce into one event per runloop turn.
  const emitState = () => {
    if (emitQueued) return;
    emitQueued = true;
    setTimeout(() => { emitQueued = false; if (wv) bridge.emit('webview.state', state()); }, 0);
  };

  const load = (url: string) => {
    const nsUrl = NSURL.URLWithString(url);
    if (!nsUrl) throw err('NATIVE_ERROR', `webview: invalid url ${url}`);
    wv!.loadRequest(NSURLRequest.requestWithURL(nsUrl));
  };

  const create = (top: number, bottom: number) => {
    const host = bridge.getWebView()?.ios as WKWebView | undefined;
    const container = host?.superview ?? Utils.ios.getRootViewController()?.view;
    if (!container) throw err('NATIVE_ERROR', 'webview.open: no host view');

    const config = WKWebViewConfiguration.new();
    config.websiteDataStore = WKWebsiteDataStore.defaultDataStore();
    config.allowsInlineMediaPlayback = true;
    const view = WKWebView.alloc().initWithFrameConfiguration(CGRectZero, config);
    view.allowsBackForwardNavigationGestures = true;
    // Edge to edge: the page runs under the home indicator (as the app WebView does) — the automatic inset left
    // the strip painted in the shell's colour. Pages still get env(safe-area-inset-*) from the view's safe area.
    view.scrollView.contentInsetAdjustmentBehavior = 2; // .never
    uiDelegate = createUiDelegate();
    view.UIDelegate = uiDelegate;
    if (host?.backgroundColor) { view.backgroundColor = host.backgroundColor; view.opaque = false; }
    if ((view as any).inspectable !== undefined) (view as any).inspectable = true; // iOS 16.4+ Safari inspector

    view.translatesAutoresizingMaskIntoConstraints = false;
    WrapClass ??= (UIView as any).extend({
      hitTestWithEvent(pt: CGPoint, ev: _UIEvent) {
        if (!wv || appHit(this, pt)) return null;
        return wv.hitTestWithEvent(this.convertPointToView(pt, wv), ev);
      },
    }, { name: 'AppwrapOverlayWrap' });
    wrap = WrapClass.alloc().initWithFrame(CGRectZero);
    wrap!.translatesAutoresizingMaskIntoConstraints = false;
    container.addSubview(wrap!);
    wrap!.addSubview(view);
    // Anchor to the app WebView's box so `top`/`bottom` are in the page's own CSS px (== points).
    const ref: any = host ?? container;
    topConstraint = view.topAnchor.constraintEqualToAnchorConstant(ref.topAnchor, top);
    bottomConstraint = view.bottomAnchor.constraintEqualToAnchorConstant(ref.bottomAnchor, -bottom);
    NSLayoutConstraint.activateConstraints([
      topConstraint,
      bottomConstraint,
      view.leadingAnchor.constraintEqualToAnchor(ref.leadingAnchor),
      view.trailingAnchor.constraintEqualToAnchor(ref.trailingAnchor),
      wrap!.topAnchor.constraintEqualToAnchor(ref.topAnchor), wrap!.bottomAnchor.constraintEqualToAnchor(ref.bottomAnchor),
      wrap!.leadingAnchor.constraintEqualToAnchor(ref.leadingAnchor), wrap!.trailingAnchor.constraintEqualToAnchor(ref.trailingAnchor),
    ] as any);

    ObserverClass ??= (NSObject as any).extend(
      {
        observeValueForKeyPathOfObjectChangeContext(keyPath: string) {
          if (keyPath === 'contentOffset') return emitScroll();
          // Shell-coloured + non-opaque only to avoid a white flash before the first load; after it, WebKit
          // must paint the page's own canvas, or a page with no background shows the (dark) shell through.
          if (wv && !wv.opaque && !wv.loading && wv.URL) wv.opaque = true;
          if (wv && !wv.loading) saveHistory();
          // WebKit's own swipe walks its stack; with none to go back to, ours (the app's restored history) takes the edge.
          if (edgeBack && edgeFwd && wv) { edgeBack.enabled = !wv.canGoBack; edgeFwd.enabled = !wv.canGoForward; wv.allowsBackForwardNavigationGestures = wv.canGoBack || wv.canGoForward; }
          emitState();
        },
      },
      { name: 'AppwrapWebViewOverlayObserver' }
    );
    observer = ObserverClass.new();
    for (const k of KVO_KEYS) view.addObserverForKeyPathOptionsContext(observer!, k, NSKeyValueObservingOptions.New, null);
    view.scrollView.addObserverForKeyPathOptionsContext(observer!, 'contentOffset', NSKeyValueObservingOptions.New, null);
    // An edge swipe WebKit has no stack for (e.g. a history the app restored after a relaunch) → `webview.edgeSwipe`
    // {dir}: the left edge = back, the right = forward. (No-arg exposed selectors, as banner.ts: a typed recognizer
    // param crashed the app on the swipe.)
    const swiped = (g: UIScreenEdgePanGestureRecognizer | null, dir: 'back' | 'forward') => {
      if (!g || !wv || g.state !== 3 /* Ended */) return;
      const t = g.translationInView(wv).x, v = g.velocityInView(wv).x, k = dir === 'back' ? 1 : -1;
      if (k * t > 80 || k * v > 500) bridge.emit('webview.edgeSwipe', { dir });
    };
    EdgeTarget ??= (NSObject as any).extend(
      { edgeBack() { swiped(edgeBack, 'back'); }, edgeFwd() { swiped(edgeFwd, 'forward'); } },
      { exposedMethods: { edgeBack: { returns: interop.types.void }, edgeFwd: { returns: interop.types.void } } }
    );
    edgeTarget = EdgeTarget.alloc().init();
    const edge = (sel: string, edges: number) => {
      const g = UIScreenEdgePanGestureRecognizer.alloc().initWithTargetAction(edgeTarget, sel);
      g.edges = edges; g.enabled = false; // (until a state says WebKit has no stack that way)
      view.addGestureRecognizer(g);
      return g;
    };
    edgeBack = edge('edgeBack', 2 /* UIRectEdgeLeft */); edgeFwd = edge('edgeFwd', 8 /* UIRectEdgeRight */);
    wv = view;
    created(view);
  };

  const destroy = () => {
    if (!wv) return;
    overlayView = null;
    try { writeHistory(); } catch (e) { console.warn('[webview] history not saved on close', e); }
    for (const k of KVO_KEYS) { try { wv.removeObserverForKeyPath(observer!, k); } catch { /* not observed */ } }
    try { wv.scrollView.removeObserverForKeyPath(observer!, 'contentOffset'); } catch { /* not observed */ }
    wv.stopLoading();
    wv.removeFromSuperview(); wrap?.removeFromSuperview(); wrap = null;
    wv = null; observer = null; uiDelegate = null; edgeBack = null; edgeFwd = null; edgeTarget = null; historyKey = ''; topConstraint = null; bottomConstraint = null;
    bridge.emit('webview.closed', {});
  };

  const onMain = <T>(fn: () => T): Promise<T> =>
    new Promise((resolve, reject) => Utils.dispatchToMainThread(() => {
      try { resolve(fn()); } catch (e) { reject(e); }
    }));

  /** `historyKey` (open): the page's real back-forward list (WKWebView.interactionState, iOS 15+) is kept in a file per key
   *  and restored when that key opens again — after a relaunch or a switch between the app's tabs, WebKit's own edge
   *  swipe (its stacked-page slide) still walks it. The list's page snapshots aren't kept: those slides show a blank page. */
  let historyKey = '', historyT: any = 0;
  const historyFile = (key: string) => nsPath.join(knownFolders.documents().path, 'webview-history', key.replace(/[^\w.-]/g, '_') + '.bin');
  const writeHistory = () => {
    clearTimeout(historyT);
    const st = wv && historyKey && (wv as any).interactionState as NSData | undefined;
    if (!st) return;
    const f = historyFile(historyKey);
    File.fromPath(f); // (creates the folder)
    if (!st.writeToFileAtomically(f, true)) console.warn(`[webview] history not saved for ${historyKey}`);
  };
  const saveHistory = () => { clearTimeout(historyT); historyT = setTimeout(writeHistory, 400); };
  /** Point the overlay at `key`'s list (restored from its file, if any); true = restored (the page loads from it). */
  const restoreHistory = (key: string): boolean => {
    if (key === historyKey) return false;
    writeHistory(); historyKey = key;
    if (!key || !wv || !('interactionState' in wv)) return false;
    const f = historyFile(key);
    const data = File.exists(f) ? NSData.dataWithContentsOfFile(f) : null;
    if (!data) return false;
    try { (wv as any).interactionState = data; return true; } catch (e) { console.warn(`[webview] history restore failed for ${key}`, e); return false; }
  };
  bridge.register('webview.forget', ({ key }: { key: string }) => onMain(() => {
    if (key === historyKey) historyKey = '';
    const f = historyFile(String(key ?? ''));
    if (File.exists(f)) File.fromPath(f).removeSync();
    return { ok: true };
  }));

  const inset = (v?: number) => Math.max(0, Number(v) || 0);
  /** Re-apply insets on a live overlay; an omitted side keeps its current value. `contentTop`: the page's content (and
   *  its fixed elements) start this far below the overlay's top — the area above scrolls under e.g. a collapsing bar. */
  const setInsets = (top?: number, bottom?: number, contentTop?: number) => {
    if (top !== undefined && topConstraint) topConstraint.constant = inset(top);
    if (bottom !== undefined && bottomConstraint) bottomConstraint.constant = -inset(bottom);
    if (contentTop !== undefined && wv) {
      const sc = wv.scrollView, c = sc.contentInset, t = inset(contentTop);
      if (c.top === t) return;
      const atTop = sc.contentOffset.y <= -c.top + 1;
      sc.contentInset = { top: t, left: c.left, bottom: c.bottom, right: c.right };
      sc.scrollIndicatorInsets = { top: t, left: 0, bottom: 0, right: 0 };
      if (atTop) sc.contentOffset = { x: sc.contentOffset.x, y: -t }; // (a page at its top stays flush under the bar)
    }
  };
  /** `webview.scroll` {y, user}: the page's scroll position (0 = its top) at most once per frame; `user` while a finger
   *  drags it or it coasts from a flick (false for a load's or a script's scroll). */
  let scrollQueued = false;
  const emitScroll = () => {
    if (scrollQueued || !wv) return;
    scrollQueued = true;
    setTimeout(() => {
      scrollQueued = false;
      if (!wv) return;
      const sc = wv.scrollView;
      bridge.emit('webview.scroll', { y: Math.round(sc.contentOffset.y + sc.contentInset.top), user: !!(sc.dragging || sc.decelerating || sc.tracking), dragging: !!sc.dragging });
    }, 0);
  };

  bridge.register('webview.open', ({ url, top, bottom, contentTop, historyKey: key }: { url: string; top?: number; bottom?: number; contentTop?: number; historyKey?: string }) => {
    const target = String(url ?? '');
    if (!target) throw err('NATIVE_ERROR', 'webview.open: empty url');
    return onMain(() => {
      // (the overlay already shows this key's page — the app page reloaded around it, e.g. back from another page): keep
      // it live, no reload (a reload loses the page's state: a half-done sign-in)
      const live = !!wv && key !== undefined && String(key) === historyKey;
      if (!wv) create(inset(top), inset(bottom));
      setInsets(top, bottom, contentTop);
      wv!.hidden = false;
      wrap?.superview?.bringSubviewToFront(wrap);
      fabFront();
      // (a restored list loads its current page; another url goes on top of it, keeping it to go back to)
      const restored = key !== undefined && restoreHistory(String(key));
      if (!live && (!restored || wv!.backForwardList.currentItem?.URL?.absoluteString !== target)) load(target);
      return state();
    });
  });

  bridge.register('webview.nav', ({ op, url }: { op: string; url?: string }) =>
    onMain(() => {
      if (!wv) throw err('NATIVE_ERROR', 'webview.nav: not open');
      if (op === 'back') { if (wv.canGoBack) wv.goBack(); }
      else if (op === 'forward') { if (wv.canGoForward) wv.goForward(); }
      else if (op === 'reload') wv.reload();
      else if (op === 'go') load(String(url ?? ''));
      else throw err('NATIVE_ERROR', `webview.nav: unknown op ${op}`);
      return state();
    })
  );

  bridge.register('webview.hide', () => onMain(() => { if (wv) wv.hidden = true; return { open: !!wv }; }));
  bridge.register('webview.show', (p?: { top?: number; bottom?: number; contentTop?: number } | null) => onMain(() => {
    if (wv) { setInsets(p?.top, p?.bottom, p?.contentTop); wv.hidden = false; wrap?.superview?.bringSubviewToFront(wrap); fabFront(); }
    return { open: !!wv };
  }));
  bridge.register('webview.close', () => onMain(() => { destroy(); }));

  bridge.register('webview.fab', (p?: Fab | null) => {
    const o = fabOpts(p);
    return onMain(() => {
      if (!fab) {
        if (!o.show) return { shown: false };
        const host = bridge.getWebView()?.ios as WKWebView | undefined;
        const container = host?.superview ?? Utils.ios.getRootViewController()?.view;
        if (!container) throw err('NATIVE_ERROR', 'webview.fab: no host view');
        FabTargetClass ??= (NSObject as any).extend({ tap() { bridge.emit('webview.fab', {}); } }, { name: 'AppwrapFabTarget', exposedMethods: { tap: { returns: interop.types.void } } });
        fabTarget = FabTargetClass.new();
        const b = UIButton.buttonWithType(UIButtonType.System);
        b.translatesAutoresizingMaskIntoConstraints = false;
        b.addTargetActionForControlEvents(fabTarget, 'tap', UIControlEvents.TouchUpInside);
        b.layer.shadowColor = UIColor.blackColor.CGColor; b.layer.shadowOpacity = 0.28; b.layer.shadowRadius = 9; b.layer.shadowOffset = CGSizeMake(0, 5);
        container.addSubview(b);
        const ref: any = host ?? container;
        fabBottom = b.bottomAnchor.constraintEqualToAnchorConstant(ref.bottomAnchor, -o.bottom);
        fabRight = b.trailingAnchor.constraintEqualToAnchorConstant(ref.trailingAnchor, -o.right);
        fabW = b.widthAnchor.constraintEqualToConstant(o.size); fabH = b.heightAnchor.constraintEqualToConstant(o.size);
        NSLayoutConstraint.activateConstraints([fabBottom, fabRight, fabW, fabH] as any);
        fab = b;
      }
      const n = parseInt(o.rgb, 16);
      fab.backgroundColor = UIColor.colorWithRedGreenBlueAlpha(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1);
      // the glyph in black or white, whichever reads on the colour
      const light = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) > 150;
      fab.tintColor = light ? UIColor.colorWithRedGreenBlueAlpha(0.06, 0.15, 0.1, 1) : UIColor.whiteColor;
      fab.setImageForState(o.symbol ? UIImage.systemImageNamedWithConfiguration(o.symbol, UIImageSymbolConfiguration.configurationWithPointSizeWeight(o.size * 0.42, UIImageSymbolWeight.Semibold)) : null, UIControlState.Normal);
      fab.layer.cornerRadius = o.radius ?? o.size / 2;
      fab.accessibilityLabel = o.label;
      if (fabBottom) fabBottom.constant = -o.bottom;
      if (fabRight) fabRight.constant = -o.right;
      if (fabW) fabW.constant = o.size;
      if (fabH) fabH.constant = o.size; // (a later call may resize it)
      fab.hidden = !o.show;
      fabFront();
      return { shown: o.show };
    });
  });

  bridge.register('webview.float', (p?: { on?: boolean; hit?: unknown } | null) => onMain(() => {
    const host = bridge.getWebView()?.ios as WKWebView | undefined;
    if (!host) throw err('NATIVE_ERROR', 'webview.float: no host view');
    floatHit = floatRects(p?.hit);
    const on = !!p?.on;
    if (on !== floating) {
      floating = appFloating = on;
      if (on) { hostBg = host.backgroundColor; hostOpaque = host.opaque; host.opaque = false; host.backgroundColor = UIColor.clearColor; host.scrollView.backgroundColor = UIColor.clearColor; }
      else { host.opaque = hostOpaque; host.backgroundColor = hostBg; host.scrollView.backgroundColor = hostBg; }
      host.layer.zPosition = on ? 1 : 0;
      if (fab) fab.layer.zPosition = on ? 2 : 0;
    }
    return { floating };
  }));

  bridge.register('webview.snapshot', (p?: { width?: number; quality?: number } | null) => {
    const o = snapOpts(p);
    return onMain(() => new Promise<{ jpeg: string; width: number; height: number }>((resolve, reject) => {
      if (!wv || wv.hidden) return reject(err('NATIVE_ERROR', 'webview.snapshot: not shown'));
      const cfg = WKSnapshotConfiguration.new();
      cfg.snapshotWidth = o.width / (UIScreen.mainScreen.scale || 1) as any; // points; the image comes at screen scale
      wv.takeSnapshotWithConfigurationCompletionHandler(cfg, (img: UIImage, e: NSError) => {
        const data = img && UIImageJPEGRepresentation(img, o.quality);
        if (!data) return reject(err('NATIVE_ERROR', `webview.snapshot: ${e?.localizedDescription || 'no image'}`));
        resolve({ jpeg: data.base64EncodedStringWithOptions(0 as any), width: Math.round(img.size.width * img.scale), height: Math.round(img.size.height * img.scale) });
      });
    }));
  });

  bridge.register('webview.eval', (p?: { js?: string; world?: string } | null) => {
    const js = evalJs(p);
    return onMain(() => new Promise<{ result: unknown }>((resolve, reject) => {
      if (!wv) return reject(err('NATIVE_ERROR', 'webview.eval: not open'));
      const world = p?.world ? WKContentWorld.worldWithName(String(p.world)) : WKContentWorld.pageWorld;
      wv.callAsyncJavaScriptArgumentsInFrameInContentWorldCompletionHandler(evalBody(js), null, null, world, (v: any, e: NSError) => {
        if (e) return reject(err('NATIVE_ERROR', `webview.eval: ${e.userInfo?.objectForKey('WKJavaScriptExceptionMessage') || e.localizedDescription}`));
        resolve({ result: parsed(v) });
      });
    }));
  });

  bridge.register('webview.cookies', (p: { cookies?: Cookie[] } | null) => {
    const list = cookieList(p);
    return onMain(() => new Promise<{ set: number }>((resolve) => {
      const jar = WKWebsiteDataStore.defaultDataStore().httpCookieStore;
      let left = list.length, set = 0;
      const done = () => { if (--left <= 0) resolve({ set }); };
      if (!left) return resolve({ set });
      for (const c of list) {
        const props = NSMutableDictionary.new<string, any>();
        props.setObjectForKey(c.name, NSHTTPCookieName);
        props.setObjectForKey(c.value ?? '', NSHTTPCookieValue);
        props.setObjectForKey(c.domain, NSHTTPCookieDomain);
        props.setObjectForKey(c.path || '/', NSHTTPCookiePath);
        if (c.secure) props.setObjectForKey('TRUE', NSHTTPCookieSecure);
        if (c.httpOnly) props.setObjectForKey('TRUE', 'HttpOnly'); // no public constant; the key CFNetwork reads
        if (c.expires) props.setObjectForKey(NSDate.dateWithTimeIntervalSince1970(c.expires), NSHTTPCookieExpires);
        if (c.sameSite === 'lax') props.setObjectForKey(NSHTTPCookieSameSiteLax, NSHTTPCookieSameSitePolicy);
        else if (c.sameSite === 'strict') props.setObjectForKey(NSHTTPCookieSameSiteStrict, NSHTTPCookieSameSitePolicy);
        const cookie = NSHTTPCookie.cookieWithProperties(props);
        if (!cookie) { console.warn(`[webview] cookie skipped (invalid): ${c.name} @ ${c.domain}`); done(); continue; }
        jar.setCookieCompletionHandler(cookie, () => { set++; done(); });
      }
    }));
  });
}

function registerAndroid(): void {
  let wv: any = null; // android.webkit.WebView
  let insets = { top: 0, bottom: 0, contentTop: 0, collapse: 0 };
  let layoutListener: any = null;
  let host: any = null;
  let emitQueued = false;
  // NS caches extend() proxies by shape — build each client class ONCE; route to the single live overlay.
  let ViewClient: any, FilterClient: any, ChromeClient: any;
  let pageUrl = ''; // the overlay's main document (a request filter's `page`)
  const retired = new Set<any>(); // swapped-out filter clients (see webviewHooks)
  const intercept = (req: any): any => {
    const f = requestFilter;
    if (!f || !(req instanceof android.webkit.WebResourceRequest)) return null;
    const url = String(req.getUrl().toString()), mainFrame = !!req.isForMainFrame();
    if (mainFrame) pageUrl = url;
    if (!f({ url, page: pageUrl, mainFrame, accept: String(req.getRequestHeaders()?.get('Accept') ?? '') })) return null;
    return new android.webkit.WebResourceResponse('text/plain', 'utf-8', new java.io.ByteArrayInputStream(Array.create('byte', 0)));
  };
  /** The view's client: the intercepting one only while a request filter is set. */
  const setClient = (view: any) => {
    const filtering = !!requestFilter, cur = view._appwrapClients[0];
    if (cur && !!view._appwrapFiltering === filtering) return;
    const next = filtering ? new FilterClient() : new ViewClient();
    view.setWebViewClient(next);
    if (cur && view._appwrapFiltering) retired.add(cur);
    view._appwrapClients[0] = next;
    view._appwrapFiltering = filtering;
  };
  onFilterChange = () => { if (wv) setClient(wv); };

  const state = () => ({
    url: wv?.getUrl() ?? '',
    title: wv?.getTitle() ?? '',
    canGoBack: !!wv?.canGoBack(),
    canGoForward: !!wv?.canGoForward(),
    loading: !!wv && wv.getProgress() < 100,
  });
  const emitState = () => {
    if (emitQueued) return;
    emitQueued = true;
    setTimeout(() => { emitQueued = false; if (wv) bridge.emit('webview.state', state()); }, 0);
  };

  const activity = () => Application.android.foregroundActivity ?? Application.android.startActivity;
  const density = () => Utils.android.getApplicationContext().getResources().getDisplayMetrics().density || 1;
  const content = (): any => activity()?.findViewById(android.R.id.content); // FrameLayout
  /** An int[2] out-param for getLocationInWindow (a JS array is marshalled as a COPY: it would stay [0,0]). */
  const xy = (): any => Array.create('int', 2);

  /** Place the overlay over the app WebView's box, `top`/`bottom` CSS px inside it. */
  const layout = () => {
    const frame = content();
    if (!wv || !frame) return;
    const d = density();
    const fl = xy(), hl = xy();
    frame.getLocationInWindow(fl);
    let boxTop = 0, boxBottom = 0;
    if (host) {
      host.getLocationInWindow(hl);
      boxTop = hl[1] - fl[1];
      boxBottom = frame.getHeight() - (boxTop + host.getHeight());
    }
    const lp = new android.widget.FrameLayout.LayoutParams(-1, -1);
    lp.topMargin = Math.max(0, Math.round(boxTop + (insets.top + insets.contentTop) * d)); // (no content inset on Android: contentTop moves the view)
    // (while the bar slides, the view moves up by `bar` and is that much taller, so its bottom stays put)
    lp.bottomMargin = Math.round(boxBottom + insets.bottom * d - (touching || bar > 0 ? insets.collapse * d : 0));
    wv.setLayoutParams(lp);
    wv.setTranslationY(-bar * d);
  };

  /** `webview.scroll` {y, user, dragging} at most once per frame (iOS parity); with `collapse` set, also `bar`: how far
   *  (CSS px, 0..collapse) the overlay slid up under the app's collapsing bar, `settled` once it is easing to rest.
   *  The bar takes the drag first (Chrome-style): the view moves with the finger, so the page scrolls only once the
   *  bar is fully in or out — the overlay moves in the same frame as the touch, no bridge round-trip. */
  let bar = 0, touching = false, coasting = false, settled = false, scrollQueued = false;
  let downX = 0, downY = 0, lastY = 0, barDir = 0, vertical = false, coastT: any = 0;
  const emitScroll = () => {
    if (scrollQueued || !wv) return;
    scrollQueued = true;
    setTimeout(() => {
      scrollQueued = false;
      if (!wv) return;
      const p: any = { y: Math.round(wv.getScrollY() / density()), user: touching || coasting, dragging: touching };
      if (insets.collapse) { p.bar = bar; if (settled) p.settled = true; }
      settled = false;
      bridge.emit('webview.scroll', p);
    }, 0);
  };
  /** A flick's coast counts as the user's until the page stops moving. */
  const coast = () => { coasting = true; clearTimeout(coastT); coastT = setTimeout(() => { coasting = false; }, 150); };
  /** Ease the bar to `to` (0 = shown, `collapse` = slid away). */
  const settleBar = (to: number) => {
    if (!wv) return;
    wv.animate().cancel();
    if (to === bar && Math.abs(wv.getTranslationY() + bar * density()) < 1) { if (!touching) layout(); return; }
    bar = to; settled = true;
    wv.animate().translationY(-bar * density()).setDuration(300).setInterpolator(new android.view.animation.PathInterpolator(0.2, 0.8, 0.2, 1))
      .withEndAction(new java.lang.Runnable({ run() { if (!touching) layout(); } }));
    emitScroll();
  };
  const BarTouch = new android.view.View.OnTouchListener({
    onTouch(_v: any, ev: any) {
      const M = android.view.MotionEvent, act = ev.getActionMasked(), d = density();
      if (act === M.ACTION_DOWN) {
        touching = true; vertical = false; barDir = 0; coasting = false;
        downX = ev.getRawX(); downY = lastY = ev.getRawY();
        if (insets.collapse) { wv.animate().cancel(); bar = Math.min(insets.collapse, Math.max(0, -wv.getTranslationY() / d)); layout(); }
      } else if (act === M.ACTION_MOVE && touching) {
        const y = ev.getRawY(), dy = (lastY - y) / d; // > 0: the finger went up (the page scrolls down)
        if (!vertical && Math.abs(y - downY) > android.view.ViewConfiguration.get(wv.getContext()).getScaledTouchSlop()) vertical = Math.abs(y - downY) > Math.abs(ev.getRawX() - downX);
        lastY = y;
        if (insets.collapse && vertical && ev.getPointerCount() === 1) {
          const next = Math.min(insets.collapse, Math.max(0, bar + dy)), used = next - bar;
          if (used) { bar = next; barDir = used; wv.setTranslationY(-bar * d); ev.offsetLocation(0, used * d); emitScroll(); } // (re-based: the page sees only the rest)
        }
      } else if (act === M.ACTION_UP || act === M.ACTION_CANCEL) {
        touching = false; coast();
        const H = insets.collapse;
        if (H) settleBar(bar > 0 && (barDir > 0 ? bar > H * 0.3 : bar > H * 0.7) ? H : 0);
        emitScroll();
      }
      return false;
    },
  });

  const load = (url: string) => {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) throw err('NATIVE_ERROR', `webview: invalid url ${url}`);
    wv.loadUrl(url);
  };

  const create = () => {
    const frame = content();
    if (!frame) throw err('NATIVE_ERROR', 'webview.open: no host view');
    host = bridge.getWebView()?.android ?? null;
    // (no spread in an .extend literal: Android's binding generator drops the file's remaining bindings on one)
    ViewClient ??= (android.webkit.WebViewClient as any).extend({
      onPageStarted(_v: any, url: string) { if (url) pageUrl = String(url); emitState(); settleBar(0); },
      onPageFinished() { emitState(); },
      doUpdateVisitedHistory() { emitState(); saveHistory(); },
      onRenderProcessGone() { return renderGone(); },
    });
    FilterClient ??= (android.webkit.WebViewClient as any).extend({
      onPageStarted(_v: any, url: string) { if (url) pageUrl = String(url); emitState(); settleBar(0); },
      onPageFinished() { emitState(); },
      doUpdateVisitedHistory() { emitState(); saveHistory(); },
      onRenderProcessGone() { return renderGone(); },
      shouldInterceptRequest(_v: any, req: any) { try { return intercept(req); } catch (e) { console.warn('[webview] request filter failed', e); return null; } },
    });
    ChromeClient ??= (android.webkit.WebChromeClient as any).extend({
      onReceivedTitle() { emitState(); },
      onProgressChanged() { emitState(); },
      onPermissionRequest(request: any) { handleWebPermissionRequest(request); },
    });
    const view = new android.webkit.WebView(activity());
    const st = view.getSettings();
    st.setJavaScriptEnabled(true);
    st.setDomStorageEnabled(true);
    st.setMediaPlaybackRequiresUserGesture(false);
    st.setSupportMultipleWindows(false); // target=_blank / window.open load in place
    android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);
    const chrome = new ChromeClient();
    view.setWebChromeClient(chrome);
    (view as any)._appwrapClients = [null, chrome]; // keep JS peers alive (NS GC doesn't see the native hold)
    setClient(view);
    view.setOnTouchListener(BarTouch);
    view.setOnScrollChangeListener(new android.view.View.OnScrollChangeListener({ onScrollChange() { if (coasting) coast(); emitScroll(); } }));
    const bg = host?.getBackground?.();
    if (bg instanceof android.graphics.drawable.ColorDrawable) view.setBackgroundColor(bg.getColor());
    if (SHELL_CONFIG.debug) android.webkit.WebView.setWebContentsDebuggingEnabled(true); // remote DevTools only in debug builds, never store builds
    wv = view;
    created(view);
    frame.addView(view);
    order();
    layout();
    if (host) {
      layoutListener = new android.view.View.OnLayoutChangeListener({ onLayoutChange() { layout(); } });
      host.addOnLayoutChangeListener(layoutListener);
    }
  };

  /** `quiet`: swap the view (a history restore needs a fresh one) — no history save, no `webview.closed`. */
  const destroy = (quiet = false) => {
    if (!wv) return;
    overlayView = null;
    if (!quiet) { try { writeHistory(); } catch (e) { console.warn('[webview] history not saved on close', e); } historyKey = ''; }
    if ((wv as any)._appwrapFiltering) retired.add((wv as any)._appwrapClients[0]);
    if (host && layoutListener) host.removeOnLayoutChangeListener(layoutListener);
    wv.stopLoading();
    wv.getParent()?.removeView(wv);
    wv.destroy();
    wv = null; host = null; layoutListener = null; bar = 0; touching = coasting = false;
    android.webkit.CookieManager.getInstance().flush();
    if (!quiet) bridge.emit('webview.closed', {});
  };

  // The app's WebViews share ONE renderer: when it dies, EVERY view must handle it or Chromium kills the
  // whole app. Drop this view (the page sees webview.closed and can reopen); the shell recreates the hub.
  const renderGone = (): boolean => {
    console.error('[webview] renderer gone — closing the native tab view');
    try { destroy(); } catch (e) { console.error('[webview] teardown after renderer loss failed', e); wv = null; }
    return true;
  };
  // An Activity recreated in a live process (Back at the root, renderer recovery) orphans this view on the
  // dead window; close it so the reloaded page opens a fresh one instead of driving a detached view.
  Application.android.on(AndroidApplication.activityDestroyedEvent, (e: any) => {
    if (wv && wv.getContext() === e.activity) { try { destroy(); } catch (err) { console.error('[webview] teardown on activity destroy failed', err); wv = null; } }
  });

  const onMain = <T>(fn: () => T): Promise<T> =>
    new Promise((resolve, reject) => Utils.dispatchToMainThread(() => {
      try { resolve(fn()); } catch (e) { reject(e); }
    }));

  /** `historyKey` (open): the page's back-forward list (WebView.saveState, a Bundle) is kept in a file per key and
   *  restored when that key opens again — after a relaunch or a switch between the app's tabs (iOS parity). */
  let historyKey = '', historyT: any = 0;
  const historyFile = (key: string) => nsPath.join(knownFolders.documents().path, 'webview-history', key.replace(/[^\w.-]/g, '_') + '.bundle');
  const writeHistory = () => {
    clearTimeout(historyT);
    if (!wv || !historyKey) return;
    const b = new android.os.Bundle();
    if (!wv.saveState(b)) return; // (nothing to keep yet)
    const p = android.os.Parcel.obtain();
    try {
      p.writeBundle(b);
      const f = historyFile(historyKey);
      File.fromPath(f); // (creates the folder)
      const tmp = new java.io.File(f + '.tmp'), out = new java.io.FileOutputStream(tmp);
      try { out.write(p.marshall()); } finally { out.close(); }
      if (!tmp.renameTo(new java.io.File(f))) console.warn(`[webview] history not saved for ${historyKey}`);
    } finally { p.recycle(); }
  };
  const saveHistory = () => { clearTimeout(historyT); historyT = setTimeout(() => { try { writeHistory(); } catch (e) { console.warn('[webview] history not saved', e); } }, 400); };
  const readHistory = (key: string): any => {
    const f = new java.io.File(historyFile(key));
    if (!f.exists()) return null;
    const p = android.os.Parcel.obtain();
    try {
      const bytes = Array.create('byte', f.length()), inp = new java.io.FileInputStream(f);
      try { for (let n = 0; n < bytes.length;) { const r = inp.read(bytes, n, bytes.length - n); if (r < 0) break; n += r; } } finally { inp.close(); }
      p.unmarshall(bytes, 0, bytes.length);
      p.setDataPosition(0);
      return p.readBundle(android.webkit.WebView.class.getClassLoader());
    } finally { p.recycle(); }
  };
  /** Point the overlay at `key`'s list (restored from its file, if any, into a fresh view); true = restored. */
  const restoreHistory = (key: string): boolean => {
    if (key === historyKey) return false;
    writeHistory(); historyKey = key;
    if (!key || !wv) return false;
    try {
      const b = readHistory(key);
      if (!b) return false;
      if (wv.copyBackForwardList().getSize() > 0) { destroy(true); create(); }
      return !!wv.restoreState(b);
    } catch (e) { console.warn(`[webview] history restore failed for ${key}`, e); return false; }
  };
  bridge.register('webview.forget', ({ key }: { key: string }) => onMain(() => {
    if (key === historyKey) historyKey = '';
    const f = new java.io.File(historyFile(String(key ?? '')));
    if (f.exists()) f.delete();
    return { ok: true };
  }));
  const inset = (v?: number) => Math.max(0, Number(v) || 0);
  const setInsets = (top?: number, bottom?: number, contentTop?: number, collapse?: number) => {
    if (top !== undefined) insets.top = inset(top);
    if (contentTop !== undefined) insets.contentTop = inset(contentTop);
    if (bottom !== undefined) insets.bottom = inset(bottom);
    if (collapse !== undefined && inset(collapse) !== insets.collapse) { insets.collapse = inset(collapse); settleBar(0); }
    layout();
  };
  let fab: any = null, fabO = fabOpts(null);
  /** Place the button at the app WebView's bottom-right (`bottom`/`right` CSS px inside it), above the overlay. */
  const fabLayout = () => {
    const frame = content();
    if (!fab || !frame) return;
    const d = density(), px = Math.round(fabO.size * d), fl = xy(), hl = xy();
    const h = host ?? bridge.getWebView()?.android;
    let boxBottom = 0, boxRight = 0;
    if (h) { frame.getLocationInWindow(fl); h.getLocationInWindow(hl); boxBottom = frame.getHeight() - (hl[1] - fl[1] + h.getHeight()); boxRight = frame.getWidth() - (hl[0] - fl[0] + h.getWidth()); }
    const lp = new android.widget.FrameLayout.LayoutParams(px, px, android.view.Gravity.BOTTOM | android.view.Gravity.END);
    lp.bottomMargin = Math.max(0, Math.round(boxBottom + fabO.bottom * d));
    lp.rightMargin = Math.max(0, Math.round(boxRight + fabO.right * d));
    fab.setLayoutParams(lp);
    if (fab.getVisibility() === android.view.View.VISIBLE) fab.bringToFront();
  };
  const reveal = () => { wv.setVisibility(android.view.View.VISIBLE); order(); if (fab?.getVisibility() === android.view.View.VISIBLE) fab.bringToFront(); };

  // webview.float: the overlay sits UNDER the NS root (the content frame's child holding the app WebView), whose chain
  // up from the app WebView is made see-through (the backdrop colour moves to the content frame, below the overlay).
  // A touch's target is decided at ACTION_DOWN by the hit rects (app CSS px) and the whole gesture goes to it: the app
  // WebView's touch listener forwards the others to the overlay (re-based to its coordinates).
  let floating = false, floatHit: { x: number; y: number; w: number; h: number }[] = [], toPage = false;
  let cleared: [any, any][] = [], frameBg: any = null, floatHost: any = null, rootColor = '';
  const appView = () => host ?? bridge.getWebView()?.android ?? null;
  const rootChild = (frame: any, v: any) => { while (v && v.getParent() !== frame) v = v.getParent(); return v; };
  /** The overlay's place in the content frame: under the app's root while floating, else on top. */
  const order = () => {
    const frame = content(), rc = floating && frame && rootChild(frame, appView());
    if (!wv || !frame) return;
    if (!rc) return wv.bringToFront();
    if (frame.indexOfChild(wv) < frame.indexOfChild(rc)) return;
    frame.removeView(wv); frame.addView(wv, frame.indexOfChild(rc)); layout();
  };
  const forward = (ev: any) => {
    if (!wv || !floatHost) return;
    const a = xy(), b = xy(), e = android.view.MotionEvent.obtain(ev);
    floatHost.getLocationInWindow(a); wv.getLocationInWindow(b);
    e.offsetLocation(a[0] - b[0], a[1] - b[1]);
    wv.dispatchTouchEvent(e); e.recycle();
  };
  const TouchRouter = new android.view.View.OnTouchListener({
    onTouch(_v: any, ev: any) {
      const act = ev.getActionMasked();
      if (act === android.view.MotionEvent.ACTION_DOWN) {
        const d = density(), x = ev.getX() / d, y = ev.getY() / d;
        toPage = floating && !!wv && wv.getVisibility() === android.view.View.VISIBLE && !floatHit.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
      }
      const page = toPage;
      if (page) forward(ev);
      if (act === android.view.MotionEvent.ACTION_UP || act === android.view.MotionEvent.ACTION_CANCEL) toPage = false;
      return page;
    },
  });
  const setFloat = (on: boolean) => {
    const frame = content(), h = appView();
    if (on === floating) return;
    if (on && (!frame || !h)) throw err('NATIVE_ERROR', 'webview.float: no host view');
    floating = appFloating = on;
    if (on) {
      floatHost = h; frameBg = frame.getBackground(); cleared = [];
      let color: number | null = null;
      for (let v = h; v && v !== frame; v = v.getParent()) {
        const bg = v.getBackground?.();
        if (color === null && v !== h && bg instanceof android.graphics.drawable.ColorDrawable) color = bg.getColor();
        cleared.push([v, bg]);
        if (v === h) v.setBackgroundColor(android.graphics.Color.TRANSPARENT); else v.setBackground(null);
      }
      if (color !== null) frame.setBackgroundColor(color);
      h.setOnTouchListener(TouchRouter);
    } else {
      floatHost?.setOnTouchListener(null);
      if (android.os.Build.VERSION.SDK_INT >= 29) floatHost?.setSystemGestureExclusionRects(new java.util.ArrayList());
      for (const [v, bg] of cleared) v.setBackground(bg);
      cleared = []; frame?.setBackground(frameBg); frameBg = null; floatHost = null; toPage = false;
      if (rootColor) { const root = Application.getRootView(); if (root) root.backgroundColor = new Color(rootColor); rootColor = ''; }
    }
    order();
  };
  paintFloatBackdrop = (color: string) => {
    if (!floating) return false;
    rootColor = color;
    content()?.setBackgroundColor(new Color(color).android);
    return true;
  };

  bridge.register('webview.open', ({ url, top, bottom, contentTop, collapse, historyKey: key }: { url: string; top?: number; bottom?: number; contentTop?: number; collapse?: number; historyKey?: string }) => {
    const target = String(url ?? '');
    if (!target) throw err('NATIVE_ERROR', 'webview.open: empty url');
    return onMain(() => {
      const live = !!wv && key !== undefined && String(key) === historyKey; // (as on iOS: this key's page is up — keep it, no reload)
      if (!wv) { insets = { top: inset(top), bottom: inset(bottom), contentTop: inset(contentTop), collapse: inset(collapse) }; create(); }
      else setInsets(top, bottom, contentTop, collapse);
      // (a restored list loads its current page; another url goes on top of it, keeping it to go back to)
      const restored = key !== undefined && restoreHistory(String(key));
      reveal();
      if (!live && (!restored || wv.getUrl() !== target)) load(target);
      return state();
    });
  });

  bridge.register('webview.nav', ({ op, url }: { op: string; url?: string }) =>
    onMain(() => {
      if (!wv) throw err('NATIVE_ERROR', 'webview.nav: not open');
      if (op === 'back') { if (wv.canGoBack()) wv.goBack(); }
      else if (op === 'forward') { if (wv.canGoForward()) wv.goForward(); }
      else if (op === 'reload') wv.reload();
      else if (op === 'go') load(String(url ?? ''));
      else throw err('NATIVE_ERROR', `webview.nav: unknown op ${op}`);
      return state();
    })
  );

  bridge.register('webview.hide', () => onMain(() => { wv?.setVisibility(android.view.View.GONE); return { open: !!wv }; }));
  bridge.register('webview.show', (p?: { top?: number; bottom?: number; contentTop?: number; collapse?: number } | null) => onMain(() => {
    if (wv) { setInsets(p?.top, p?.bottom, p?.contentTop, p?.collapse); reveal(); }
    return { open: !!wv };
  }));
  bridge.register('webview.close', () => onMain(() => { destroy(); }));

  bridge.register('webview.fab', (p?: Fab | null) => {
    fabO = fabOpts(p);
    return onMain(() => {
      const frame = content();
      if (!fab) {
        if (!fabO.show) return { shown: false };
        if (!frame) throw err('NATIVE_ERROR', 'webview.fab: no host view');
        fab = new android.widget.TextView(activity());
        fab.setGravity(android.view.Gravity.CENTER);
        fab.setElevation(8 * density());
        fab.setOnClickListener(new android.view.View.OnClickListener({ onClick() { bridge.emit('webview.fab', {}); } }));
        frame.addView(fab);
      }
      const n = parseInt(fabO.rgb, 16), light = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) > 150;
      const bg = new android.graphics.drawable.GradientDrawable();
      if (fabO.radius === null) bg.setShape(android.graphics.drawable.GradientDrawable.OVAL);
      else bg.setCornerRadius(fabO.radius * density());
      bg.setColor(android.graphics.Color.rgb((n >> 16) & 255, (n >> 8) & 255, n & 255));
      fab.setBackground(bg);
      fab.setText(fabO.text);
      fab.setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, fabO.size * 0.42);
      fab.setTextColor(light ? android.graphics.Color.rgb(16, 38, 26) : android.graphics.Color.WHITE);
      fab.setContentDescription(fabO.label);
      fab.setVisibility(fabO.show ? android.view.View.VISIBLE : android.view.View.GONE);
      fabLayout();
      return { shown: fabO.show };
    });
  });

  bridge.register('webview.snapshot', (p?: { width?: number; quality?: number } | null) => {
    const o = snapOpts(p);
    return onMain(() => {
      if (!wv || wv.getVisibility() !== android.view.View.VISIBLE || !wv.getWidth() || !wv.getHeight()) throw err('NATIVE_ERROR', 'webview.snapshot: not shown');
      const s = o.width / wv.getWidth(), h = Math.max(1, Math.round(wv.getHeight() * s));
      const bmp = android.graphics.Bitmap.createBitmap(o.width, h, android.graphics.Bitmap.Config.ARGB_8888);
      const c = new android.graphics.Canvas(bmp);
      c.scale(s, s);
      c.translate(-wv.getScrollX(), -wv.getScrollY()); // draw() paints from the content origin
      wv.draw(c);
      const out = new java.io.ByteArrayOutputStream();
      bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, Math.round(o.quality * 100), out);
      bmp.recycle();
      return { jpeg: android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP), width: o.width, height: h };
    });
  });

  // evaluateJavascript can't await: start the async body under an id, then poll its slot until it settles.
  let evalSeq = 0;
  bridge.register('webview.eval', (p?: { js?: string } | null) => {
    const js = evalJs(p), id = ++evalSeq, slot = `(window.__awEval||(window.__awEval={}))`;
    const start = `(function(){var s=${slot};(async()=>{ ${evalBody(js)}\n })().then(function(v){s[${id}]={v:v}},function(e){s[${id}]={e:String(e&&e.message||e)}});return 1})()`;
    const poll = `(function(){var s=window.__awEval,r=s&&s[${id}];if(r)delete s[${id}];return r?JSON.stringify(r):''})()`;
    const run = (code: string) => onMain(() => new Promise<string>((resolve, reject) => {
      if (!wv) return reject(err('NATIVE_ERROR', 'webview.eval: not open'));
      wv.evaluateJavascript(code, new android.webkit.ValueCallback({ onReceiveValue: (v: string) => resolve(parsed(v) as string) }));
    }));
    const end = Date.now() + EVAL_TIMEOUT;
    // Each native call races the deadline: a torn-down overlay never answers its callback.
    const timed = (code: string) => Promise.race([run(code), new Promise<string>((_, rej) => setTimeout(() => rej(err('NATIVE_ERROR', 'webview.eval: timed out (or the page navigated)')), Math.max(0, end - Date.now())))]);
    return (async () => {
      // The start script answers 1 once it runs; anything else = it didn't parse (a syntax error never settles a slot).
      if (String(await timed(start)) !== '1') throw err('NATIVE_ERROR', 'webview.eval: syntax error');
      for (; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
        const r = await timed(poll);
        if (!r) continue;
        const o = JSON.parse(r);
        if ('e' in o) throw err('NATIVE_ERROR', `webview.eval: ${o.e}`);
        return { result: parsed(o.v) };
      }
      throw err('NATIVE_ERROR', 'webview.eval: timed out (or the page navigated)');
    })();
  });

  /** Android's back gesture takes a drag from the screen's side edges: exclude the hit boxes on an edge (e.g. a button
   *  tucked against it), not the full-width ones (a top bar keeps Back; the system caps the exclusion per edge). */
  const excludeEdges = () => {
    const h = floatHost;
    if (!h || android.os.Build.VERSION.SDK_INT < 29) return;
    const d = density(), w = h.getWidth() / d, list = new java.util.ArrayList();
    if (floating) for (const r of floatHit) if (r.w < w / 2 && (r.x <= 1 || r.x + r.w >= w - 1)) list.add(new android.graphics.Rect(Math.round(r.x * d), Math.round(r.y * d), Math.round((r.x + r.w) * d), Math.round((r.y + r.h) * d)));
    h.setSystemGestureExclusionRects(list);
  };
  bridge.register('webview.float', (p?: { on?: boolean; hit?: unknown } | null) => onMain(() => {
    floatHit = floatRects(p?.hit);
    setFloat(p?.on !== false);
    excludeEdges();
    return { floating };
  }));

  bridge.register('webview.cookies', (p: { cookies?: Cookie[] } | null) => {
    const list = cookieList(p);
    return onMain(() => new Promise<{ set: number }>((resolve) => {
      const cm = android.webkit.CookieManager.getInstance();
      let left = list.length, set = 0;
      const done = () => { if (--left <= 0) { cm.flush(); resolve({ set }); } };
      if (!left) return resolve({ set });
      for (const c of list) {
        const path = c.path || '/', host = c.domain.replace(/^\./, '');
        const attrs = [`${c.name}=${c.value ?? ''}`, ...(c.domain.startsWith('.') ? [`Domain=${c.domain}`] : []), `Path=${path}`,
          ...(c.secure ? ['Secure'] : []), ...(c.httpOnly ? ['HttpOnly'] : []),
          ...(c.expires ? [`Expires=${new Date(c.expires * 1000).toUTCString()}`] : []),
          ...(c.sameSite ? [`SameSite=${c.sameSite}`] : [])];
        cm.setCookie(`${c.secure ? 'https' : 'http'}://${host}${path}`, attrs.join('; '),
          new android.webkit.ValueCallback<java.lang.Boolean>({ onReceiveValue: (ok) => { if (ok) set++; done(); } }));
      }
    }));
  });
}
