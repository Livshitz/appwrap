import { ApplicationSettings } from '@nativescript/core';

/**
 * Buttons on a REMOTE notification that answer without opening the app (iOS). The app sets them once with
 * `bridge.pushActions` (app origin only, like every bridge.* verb: it holds the replies' addresses and credentials), and the
 * shell keeps them, because a press may start the app in the background with no page to ask:
 *
 *   categories: a push whose `aps.category` is `id` shows its actions. `unlock` = iOS asks for Face ID / the passcode first
 *               on a locked phone (UNNotificationActionOptions.AuthenticationRequired).
 *   replies:    a push names one with its top-level `reply` key. A press POSTs { action, ...the push's own top-level keys }
 *               as JSON to the first of `urls` that answers, natively. A push can only pick a target the app has set.
 *
 * A push may also carry buttons of its own, `actions` (top level): [{ id, title, unlock?, destructive?, open?, text?: { send, hint } }].
 * iOS takes a notification's buttons from a category known before it shows, so an app's notification service extension
 * registers one per push, named OWN_CATEGORY + …; the shell leaves those alone. `text`: a field to type in, POSTed as `text`.
 * `open`: opens the app, as a tap on the notification does.
 *
 *   failed:     the local notification shown when none answered. The server's own { message } is shown the same way.
 */
export interface PushAction { id: string; title: string; unlock?: boolean; destructive?: boolean; }
export interface PushCategory { id: string; actions: PushAction[]; }
export interface PushReply { urls: string[]; headers?: Record<string, string>; }
export interface PushActionsConfig { categories: PushCategory[]; replies: Record<string, PushReply>; failed?: { title: string; body?: string }; }

/** Categories a notification service extension registered for a push's own buttons: never dropped by the shell. */
export const OWN_CATEGORY = 'appwrap.push.';
/** Is this button of the push one that opens the app? */
export const opensApp = (action: string, data: Record<string, unknown>): boolean => Array.isArray(data.actions) && data.actions.some((a) => a?.id === action && !!a.open);

const KEY = 'appwrap.pushActions';
const NONE: PushActionsConfig = { categories: [], replies: {} };

export function pushActions(): PushActionsConfig {
  try { return { ...NONE, ...JSON.parse(ApplicationSettings.getString(KEY, '{}')) }; }
  catch (e) { console.warn('[push] actions unreadable', String(e)); return NONE; }
}

export function setPushActions(cfg: Partial<PushActionsConfig> | null): PushActionsConfig {
  const bad = (m: string): never => { throw Object.assign(new Error(`pushActions: ${m}`), { code: 'INVALID' }); };
  const next: PushActionsConfig = { ...NONE, ...cfg };
  for (const c of next.categories) {
    if (!c.id || !c.actions?.length || c.actions.some((a) => !a.id || !a.title)) bad('a category needs an id and actions with id + title');
  }
  for (const r of Object.values(next.replies)) if (!r.urls?.length || r.urls.some((u) => !/^https?:\/\//.test(u))) bad('a reply needs http(s) urls');
  ApplicationSettings.setString(KEY, JSON.stringify(next));
  return next;
}

export type PostJson = (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; text: string }>;

/** A press → what to tell the user: null = nothing (it went through). Never throws. */
export async function answerPush(cfg: PushActionsConfig, action: string, data: Record<string, unknown>, post: PostJson, text?: string): Promise<{ title: string; body?: string } | null> {
  const failed = cfg.failed ?? { title: 'Not sent', body: 'Open the app to answer.' };
  const reply = cfg.replies[String(data.reply ?? '')];
  if (!reply) { console.warn('[push] action with no reply target'); return failed; }
  const { actions: _, text: __, ...own } = data; // (what was typed is the user's alone, never the push's)
  for (const url of reply.urls) {
    const at = url.replace(/[?#].*$/, '');
    try {
      const r = await post(url, { 'Content-Type': 'application/json', ...reply.headers }, JSON.stringify({ ...own, action, ...(text !== undefined && { text }) }));
      let said: { message?: unknown } = {};
      try { said = JSON.parse(r.text) || {}; } catch { /* no JSON: the status says it */ }
      if (r.status >= 200 && r.status < 300) return said.message ? { title: failed.title, body: String(said.message) } : null;
      console.warn(`[push] action refused by ${at}: HTTP ${r.status}`);
      return failed; // (it answered: another address of the same server would say the same)
    } catch (e: any) { console.warn(`[push] action not sent to ${at}: ${e?.message ?? e}`); }
  }
  return failed;
}
