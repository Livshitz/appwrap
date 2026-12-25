import { appwrapNativeLog } from './native-log';
import { pemBody } from './trust-anchors';

// Security.framework C functions (signatures as in @nativescript/types-ios objc!Security.d.ts). Declared here rather
// than referencing that whole file: it re-types globals and breaks inference elsewhere (handlers-parity TS7011).
declare function SecCertificateCreateWithData(allocator: any, data: NSData): any;
declare function SecTrustSetAnchorCertificates(trust: any, anchorCertificates: NSArray<any> | any[]): number;
declare function SecTrustSetAnchorCertificatesOnly(trust: any, anchorCertificatesOnly: boolean): number;
declare function SecTrustEvaluateWithError(trust: any, error: interop.Pointer | interop.Reference<NSError>): boolean;

/**
 * Does `trust` validate with `pem` as its ONLY anchor? System roots are ignored for this evaluation; the trust's own
 * SSL policy (set by the loader for the challenged host) still checks the host/IP SAN, validity and signatures. iOS only.
 */
export function evaluateWithPinnedCa(trust: any, pem: string): boolean {
  try {
    const der = NSData.alloc().initWithBase64EncodedStringOptions(pemBody(pem), NSDataBase64DecodingOptions.IgnoreUnknownCharacters);
    const ca = der && SecCertificateCreateWithData(null, der);
    return !!ca && SecTrustSetAnchorCertificates(trust, NSArray.arrayWithObject(ca)) === 0
      && SecTrustSetAnchorCertificatesOnly(trust, true) === 0 && SecTrustEvaluateWithError(trust, null);
  } catch (e) {
    appwrapNativeLog(`[native:trust] evaluate threw: ${e}`);
    return false;
  }
}
