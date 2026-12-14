/**
 * Warm deep-link delivery that survives a page (re)load. A link handed to the app while the WebView is mid-load
 * (iOS killed the WebContent process in the background and the shell reloads it on return; the page hops to
 * another origin) used to be emitted into a page with no listener and lost: the app opened on its last page,
 * not the link. Now: during a load the link is held, and one emitted just before a load starts (the process
 * was already dead, its termination reported only on return) is taken back. After the load the page gets it,
 * either in its handshake response (consumePending) or, for a page that never handshakes, as the event.
 */
export class DeepLinkGate {
  private loading = false;
  private pending: string | null = null;
  private last: { url: string; at: number } | null = null;

  public constructor(public options?: Partial<DeepLinkGateOptions>) {
    this.options = { ...new DeepLinkGateOptions(), ...options };
  }

  /** A link arrived. `ready` = a page handshaked in this process. Emits now, or holds it. */
  link(url: string, ready: boolean): void {
    if (ready && !this.loading) this.emit(url);
    else this.pending = url;
  }

  /** A main-frame load started: hold links; take back one emitted just now (it may have hit a dead page). */
  loadStarted(): void {
    this.loading = true;
    const o = this.options!;
    if (!this.pending && this.last && o.now!() - this.last.at < o.reloadGraceMs!) this.pending = this.last.url;
    this.last = null;
  }

  /** The load ended (finished or failed). A held link goes to the new page: its handshake takes it, else the event. */
  loadEnded(ready: boolean): void {
    this.loading = false;
    if (!this.pending || !ready) return; // (not ready: the cold-start handshake takes it)
    const o = this.options!;
    o.schedule!(() => { if (this.loading) return; const u = this.consumePending(); if (u) this.emit(u); }, o.handshakeWaitMs!);
  }

  /** Read-once: the held link, for the handshake response. */
  consumePending(): string | null {
    const u = this.pending;
    this.pending = null;
    return u;
  }

  private emit(url: string): void {
    this.last = { url, at: this.options!.now!() };
    this.options!.emit!(url);
  }
}

export class DeepLinkGateOptions {
  emit?: (url: string) => void = () => {};
  now?: () => number = () => Date.now();
  schedule?: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms);
  /** A load starting this soon after an emit re-delivers that link. */
  reloadGraceMs? = 3000;
  /** After a load, how long a handshaking page has to take the link before it goes out as the event. */
  handshakeWaitMs? = 1000;
}
