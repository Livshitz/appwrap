/** Buttons on a remote notification (runtime/app/shell/push-actions.ts): what is sent where, and what the user is told. */
import { describe, expect, mock, test } from 'bun:test';

const store = new Map<string, string>();
mock.module('@nativescript/core', () => ({
  Application: { on: () => {}, suspendEvent: 's', resumeEvent: 'r', orientationChangedEvent: 'o', android: {} },
  Connectivity: { startMonitoring: () => {} },
  ApplicationSettings: { getString: (k: string, d = '') => store.get(k) ?? d, setString: (k: string, v: string) => { store.set(k, v); }, remove: (k: string) => { store.delete(k); } },
  Dialogs: {}, Utils: { dispatchToMainThread: (fn: () => void) => fn() }, Http: { request: async () => ({ content: null }) },
  isAndroid: false, isIOS: false, WebView: class {},
}));
const { answerPush, opensApp, pushActions, setPushActions } = await import('../../../runtime/app/shell/push-actions');

const cfg = {
  categories: [{ id: 'permit', actions: [{ id: 'approve', title: 'Approve', unlock: true }, { id: 'decline', title: 'Decline' }] }],
  replies: { dev1: { urls: ['https://10.0.0.2:7708/a', 'https://mac.ts.net/a'], headers: { authorization: 'Bearer k' } } },
  failed: { title: 'Not sent', body: 'Open Para.' },
};
const push = { reply: 'dev1', permit: 'p1' };
const post = (...answers: Array<{ status: number; text: string } | Error>) => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  return { calls, fn: async (url: string, headers: Record<string, string>, body: string) => { calls.push({ url, headers, body: JSON.parse(body) }); const a = answers.shift()!; if (a instanceof Error) throw a; return a; } };
};

describe('push actions', () => {
  test('kept for a launch with no page; what cannot work is refused when set', () => {
    setPushActions(cfg);
    expect(pushActions()).toEqual(cfg);
    expect(() => setPushActions({ categories: [{ id: 'x', actions: [] }] })).toThrow('category');
    expect(() => setPushActions({ replies: { d: { urls: ['file:///x'] } } })).toThrow('http');
    expect(pushActions()).toEqual(cfg);
    setPushActions(null); expect(pushActions()).toEqual({ categories: [], replies: {} });
  });

  test('a press goes to the first address that answers, with the credentials and the push\'s own keys', async () => {
    const p = post(new Error('no route'), { status: 200, text: '{}' });
    expect(await answerPush(cfg, 'approve', push, p.fn)).toBeNull();
    expect(p.calls.map((c) => c.url)).toEqual(cfg.replies.dev1.urls);
    expect(p.calls[1]).toMatchObject({ headers: { authorization: 'Bearer k' }, body: { permit: 'p1', action: 'approve' } });
  });

  test('never silent: nobody answered, refused, an unknown target, or the server has something to say', async () => {
    expect(await answerPush(cfg, 'approve', push, post(new Error('a'), new Error('b')).fn)).toEqual(cfg.failed);
    const refused = post({ status: 401, text: '' }); expect(await answerPush(cfg, 'approve', push, refused.fn)).toEqual(cfg.failed); expect(refused.calls).toHaveLength(1);
    const none = post(); expect(await answerPush(cfg, 'approve', { ...push, reply: 'https://evil' }, none.fn)).toEqual(cfg.failed); expect(none.calls).toHaveLength(0);
    expect(await answerPush(cfg, 'approve', push, post({ status: 200, text: '{"message":"Too late."}' }).fn)).toEqual({ title: 'Not sent', body: 'Too late.' });
  });

  test('a push\'s own buttons: one opens the app, a typed reply goes along, and a push cannot type for the user', async () => {
    const own = { ...push, actions: [{ id: 'o0', title: 'Yes' }, { id: 'open', title: 'Open', open: true }], text: 'forged' };
    expect([opensApp('open', own), opensApp('o0', own), opensApp('open', push)]).toEqual([true, false, false]);
    const p = post({ status: 200, text: '{}' }, { status: 200, text: '{}' });
    await answerPush(cfg, 'text', own, p.fn, 'both'); await answerPush(cfg, 'o0', own, p.fn);
    expect(p.calls.map((c) => c.body)).toEqual([{ ...push, action: 'text', text: 'both' }, { ...push, action: 'o0' }]);
  });

  test('a push cannot name the action itself', async () => {
    const p = post({ status: 200, text: '{}' });
    await answerPush(cfg, 'decline', { ...push, action: 'approve' }, p.fn);
    expect(p.calls[0]!.body).toMatchObject({ action: 'decline' });
  });
});
