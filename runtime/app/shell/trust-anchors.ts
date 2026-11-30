import { ApplicationSettings } from '@nativescript/core';

/**
 * Per-host private CA anchors, set by the APP via `bridge.trust` (bridge.* is never foreign-allowed nor grantable —
 * bridge-origin.ts — so only the app's own origin can pin). A server-trust challenge for exactly that host is accepted
 * iff the presented chain validates with that CA as the ONLY anchor (the platform's SSL policy still checks the
 * host/IP SAN). Never a fingerprint of a cert found in the presented chain: the CA cert is public, so anyone could
 * append it to their own leaf. Other hosts are untouched.
 */
const KEY = 'appwrap.trustAnchors';
const PEM_RE = /^-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----\s*$/;

/** `host` of a host / host:port / URL / [ipv6]:port, lowercased, port + brackets dropped; '' if not a host. */
export function normalizeTrustHost(input: string | null | undefined): string {
  let s = String(input || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = (s.split(/[/?#]/)[0].split('@').pop() || '');
  const v6 = /^\[([0-9a-f:.]+)\](?::\d+)?$/.exec(s);
  if (v6) return v6[1];
  s = s.replace(/:\d+$/, '');
  return /^[a-z0-9.-]+$/.test(s) && !s.startsWith('.') && !s.endsWith('.') ? s : '';
}

/** Base64 DER body of ONE PEM certificate; '' if `pem` is not exactly one certificate. */
export function pemBody(pem: string | null | undefined): string {
  const m = PEM_RE.exec(String(pem || '').trim() + '\n');
  return m ? m[1].replace(/\s+/g, '') : '';
}

export function trustAnchors(): Record<string, string> {
  try { return JSON.parse(ApplicationSettings.getString(KEY, '{}')) || {}; } catch { return {}; }
}

/** PEM pinned for `host` (any host form), or undefined. */
export function trustAnchorFor(host: string | null | undefined): string | undefined {
  const h = normalizeTrustHost(host);
  return h ? trustAnchors()[h] : undefined;
}

/** Pin `ca` (one PEM certificate) to `host`; `ca: ''` removes. Returns the pinned host list. */
export function setTrustAnchor(host: string, ca: string): string[] {
  const h = normalizeTrustHost(host);
  if (!h) throw Object.assign(new Error(`not a host: ${host}`), { code: 'INVALID' });
  const all = trustAnchors();
  if (!ca) delete all[h];
  else if (pemBody(ca)) all[h] = String(ca).trim();
  else throw Object.assign(new Error('ca must be one PEM certificate (or "" to remove)'), { code: 'INVALID' });
  ApplicationSettings.setString(KEY, JSON.stringify(all));
  return Object.keys(all);
}
