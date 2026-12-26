import { z } from 'zod';
import { assertHttpOnlyUrl } from '../extension/url-policy.mjs';

// SEC-11: HTTP/HTTPS-only URL schema refinement mirroring
// extension/url-policy.mjs assertHttpOnlyUrl (scheme allowlist; javascript:,
// data:, file:, chrome:, credentials, and missing hosts are rejected at the
// schema layer so direct AND nested/schema-validated calls share the rule).
export const httpOnlyUrl = (surface) => z.string().max(4000).refine((value) => {
  try {
    assertHttpOnlyUrl(value, { surface });
    return true;
  } catch {
    return false;
  }
}, { message: `${surface} only allows http and https URLs.` });
