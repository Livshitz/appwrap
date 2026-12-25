import { isIOS } from '@nativescript/core';
import { trustAnchorFor } from './trust-anchors';
import { evaluateWithPinnedCa } from './trust-evaluate';
import type { PostJson } from './push-actions';

/**
 * One native POST for a notification's button (push-actions.ts), with the app in the background and maybe no page: a host
 * the app pinned a private CA for (bridge.trust) is accepted on that CA alone, as the WebView does; every other host on the
 * system's roots. iOS only.
 */
const TIMEOUT_SEC = 7; // two addresses fit in what iOS gives a notification response (about 30 s)

let TrustDelegate: any; // any: a runtime-built ObjC subclass, defined lazily (NSObject is an iOS global)
function trustDelegate(): NSURLSessionDelegate {
  if (!TrustDelegate) {
    @NativeClass()
    class PushPostTrustDelegate extends NSObject implements NSURLSessionDelegate {
      static ObjCProtocols = [NSURLSessionDelegate];
      URLSessionDidReceiveChallengeCompletionHandler(
        _session: NSURLSession,
        challenge: NSURLAuthenticationChallenge,
        done: (disposition: NSURLSessionAuthChallengeDisposition, credential: NSURLCredential) => void
      ): void {
        const space = challenge.protectionSpace, trust = space.serverTrust;
        const ca = space.authenticationMethod === NSURLAuthenticationMethodServerTrust && trust ? trustAnchorFor(space.host) : undefined;
        if (!ca) return done(NSURLSessionAuthChallengeDisposition.PerformDefaultHandling, null as any);
        if (evaluateWithPinnedCa(trust, ca)) return done(NSURLSessionAuthChallengeDisposition.UseCredential, NSURLCredential.credentialForTrust(trust));
        done(NSURLSessionAuthChallengeDisposition.CancelAuthenticationChallenge, null as any);
      }
    }
    TrustDelegate = PushPostTrustDelegate;
  }
  return TrustDelegate.new();
}

export const postJson: PostJson = (url, headers, body) => new Promise((resolve, reject) => {
  if (!isIOS) return reject(new Error('iOS only'));
  const conf = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  conf.timeoutIntervalForRequest = TIMEOUT_SEC;
  conf.timeoutIntervalForResource = TIMEOUT_SEC;
  // The main queue: NativeScript's JS runs there, and so do the completion below and the delegate.
  const session = NSURLSession.sessionWithConfigurationDelegateDelegateQueue(conf, trustDelegate(), NSOperationQueue.mainQueue);
  const req = NSMutableURLRequest.requestWithURL(NSURL.URLWithString(url));
  req.HTTPMethod = 'POST';
  for (const [k, v] of Object.entries(headers)) req.setValueForHTTPHeaderField(v, k);
  req.HTTPBody = NSString.stringWithString(body).dataUsingEncoding(NSUTF8StringEncoding);
  session.dataTaskWithRequestCompletionHandler(req, (data, response, error) => {
    session.finishTasksAndInvalidate();
    if (error) return reject(new Error(error.localizedDescription));
    const text = data ? NSString.alloc().initWithDataEncoding(data, NSUTF8StringEncoding) : '';
    resolve({ status: (response as NSHTTPURLResponse).statusCode, text: text ? String(text) : '' });
  }).resume();
});
