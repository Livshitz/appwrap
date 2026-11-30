import { afterAll, describe, expect, mock, test } from 'bun:test';

const store = new Map<string, string>();
mock.module('@nativescript/core', () => ({
  Http: { request: async () => ({ content: null }) },
  isIOS: false, isAndroid: false, WebView: class {},
  ApplicationSettings: { getString: (k: string, d = '') => store.get(k) ?? d, setString: (k: string, v: string) => store.set(k, v), remove: (k: string) => store.delete(k) },
  Dialogs: { confirm: async () => true, action: async () => '', alert: async () => undefined, prompt: async () => ({ result: false, text: '' }) },
  Utils: { dispatchToMainThread: (fn: () => void) => fn() },
  Application: { on: () => {}, suspendEvent: 's', resumeEvent: 'r', orientationChangedEvent: 'o', android: {} },
  Connectivity: { startMonitoring: () => {} },
}));

const { normalizeTrustHost, pemBody, setTrustAnchor, trustAnchorFor, trustAnchors } = await import('../app/shell/trust-anchors');
const { bridgeAllows } = await import('../app/shell/bridge-origin');

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\nAbCd+/==\n-----END CERTIFICATE-----\n';

describe('trust anchors', () => {
  test('host normalisation: case, port, scheme, path, userinfo, ipv6; junk rejected', () => {
    expect(normalizeTrustHost('192.168.1.20:8443')).toBe('192.168.1.20');
    expect(normalizeTrustHost('https://U@Mac.Local:9/x?y')).toBe('mac.local');
    expect(normalizeTrustHost('[fe80::1]:443')).toBe('fe80::1');
    expect(normalizeTrustHost('wss://[::1]/sock')).toBe('::1');
    for (const bad of ['', '*', '*.local', '.local', 'a b', 'a.local.']) expect(normalizeTrustHost(bad)).toBe('');
  });

  test('pemBody: exactly one certificate, whitespace stripped', () => {
    expect(pemBody(PEM)).toBe('MIIBszCCAVmgAwIBAgIUAbCd+/==');
    expect(pemBody(PEM + PEM)).toBe('');
    expect(pemBody('not a cert')).toBe('');
  });

  test('set → lookup by any host form → remove with ca:""', () => {
    expect(setTrustAnchor('https://192.168.1.20:8443', PEM)).toEqual(['192.168.1.20']);
    expect(trustAnchorFor('192.168.1.20')).toBe(PEM.trim());
    expect(trustAnchorFor('192.168.1.20:443')).toBe(PEM.trim());
    expect(trustAnchorFor('192.168.1.21')).toBeUndefined();
    expect(setTrustAnchor('192.168.1.20', '')).toEqual([]);
    expect(trustAnchors()).toEqual({});
  });

  test('invalid host or non-PEM ca throws INVALID and stores nothing', () => {
    expect(() => setTrustAnchor('*', PEM)).toThrow(/not a host/);
    expect(() => setTrustAnchor('a.local', 'garbage')).toThrow(/PEM/);
    expect(trustAnchors()).toEqual({});
  });

  test('bridge.trust is app-origin only: never foreign-allowed (grants strip bridge.* - bridge-origin.test)', () => {
    expect(bridgeAllows('https://evil.example', 'bridge.trust')).toBe(false);
    expect(bridgeAllows('app://localhost', 'bridge.trust')).toBe(true);
  });

  afterAll(() => store.clear());
});
