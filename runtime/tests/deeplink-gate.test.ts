import { describe, expect, test } from 'bun:test';
import { DeepLinkGate } from '../app/shell/deeplink-gate';

const rig = () => {
  let t = 0; const out: string[] = []; const timers: (() => void)[] = [];
  const g = new DeepLinkGate({ emit: (u) => out.push(u), now: () => t, schedule: (fn) => void timers.push(fn) });
  return { g, out, tick: (ms: number) => (t += ms), fire: () => timers.splice(0).forEach((f) => f()) };
};

describe('DeepLinkGate', () => {
  test('warm and idle: emitted at once', () => {
    const { g, out } = rig();
    g.link('https://a.com', true);
    expect(out).toEqual(['https://a.com']);
  });
  test('cold: held for the handshake, read once', () => {
    const { g, out } = rig();
    g.link('https://a.com', false);
    expect(out).toEqual([]);
    expect(g.consumePending()).toBe('https://a.com');
    expect(g.consumePending()).toBeNull();
  });
  test('mid-reload (page killed in background): held, then emitted to a page that never handshakes', () => {
    const { g, out, fire } = rig();
    g.loadStarted();
    g.link('https://a.com', true);
    expect(out).toEqual([]);
    g.loadEnded(true); fire();
    expect(out).toEqual(['https://a.com']);
  });
  test('mid-reload, page handshakes: it takes the link, no second emit', () => {
    const { g, out, fire } = rig();
    g.loadStarted(); g.link('https://a.com', true); g.loadEnded(true);
    expect(g.consumePending()).toBe('https://a.com');
    fire();
    expect(out).toEqual([]);
  });
  test('emitted into a dead page, reload starts right after: re-delivered', () => {
    const { g, out, tick, fire } = rig();
    g.link('https://a.com', true); tick(500); g.loadStarted(); g.loadEnded(true); fire();
    expect(out).toEqual(['https://a.com', 'https://a.com']);
  });
  test('a load long after an emit (the user navigating) does not replay it', () => {
    const { g, out, tick, fire } = rig();
    g.link('https://a.com', true); tick(10_000); g.loadStarted(); g.loadEnded(true); fire();
    expect(out).toEqual(['https://a.com']);
  });
  test('a second load before the timer: waits for that one', () => {
    const { g, out, fire } = rig();
    g.loadStarted(); g.link('https://a.com', true); g.loadEnded(true); g.loadStarted(); fire();
    expect(out).toEqual([]);
    g.loadEnded(true); fire();
    expect(out).toEqual(['https://a.com']);
  });
});

describe('notification taps (Para #2290)', () => {
  const tapRig = () => {
    let t = 0; const out: string[] = []; const timers: (() => void)[] = [];
    const g = new DeepLinkGate<{ open: string }>({ takeBack: 'death', emit: (p) => out.push(p.open), now: () => t, schedule: (fn) => void timers.push(fn) });
    return { g, out, tick: (ms: number) => (t += ms), fire: () => timers.splice(0).forEach((f) => f()) };
  };
  test('tapped while the closed page loads again: the new page gets it, once', () => {
    const { g, out, fire } = tapRig();
    g.loadStarted(true); g.loadStarted(); g.link({ open: 'inbox' }, true); expect(out).toEqual([]);
    g.loadEnded(true); fire(); expect(out).toEqual(['inbox']);
  });
  test('handed to a page iOS had already closed: handed to the new one', () => {
    const { g, out, tick, fire } = tapRig();
    g.link({ open: 'inbox' }, true); tick(300); g.loadStarted(true); g.loadStarted(); g.loadEnded(true); fire();
    expect(out).toEqual(['inbox', 'inbox']);
  });
  test('the page answers the tap by loading another page: that one does not get the tap again', () => {
    const { g, out, tick, fire } = tapRig();
    g.link({ open: 'inbox' }, true); tick(300); g.loadStarted(); g.loadEnded(true); fire();
    expect(out).toEqual(['inbox']);
  });
});
