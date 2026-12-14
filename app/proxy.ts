import { NextRequest, NextResponse } from 'next/server';

const originOf = (url?: string) => {
  try {
    return new URL(url || '').origin;
  } catch {
    return '';
  }
};

// keycloak-js (check-sso) frames the SSO server and calls its token endpoint.
// Browsers with an "HTTPS-first"/"always upgrade" setting (e.g. Edge) attempt an https:// request for
// http:// origins before falling back, independent of our CSP. Only the local docker-compose stack
// (NEXT_PUBLIC_APP_ENV=local) runs its own keycloak over plain HTTP; every deployed environment
// (development/test/production, see publish-image.yaml) is HTTPS and must keep the strict policy.
// Note: `next build` always inlines process.env.NODE_ENV as 'production', even for local/e2e images, so
// NODE_ENV can't distinguish environments here; NEXT_PUBLIC_APP_ENV is a plain build ARG that isn't forced
// by Next.js.
const isLocal = process.env.NEXT_PUBLIC_APP_ENV === 'local';
const originVariants = (origin: string) => {
  if (!isLocal || !origin.startsWith('http://')) return [origin];
  return [origin, `https://${origin.slice('http://'.length)}`];
};
const ssoOrigin = originOf(process.env.NEXT_PUBLIC_SSO_URL);
const apiOrigin = originOf(process.env.NEXT_PUBLIC_API_URL);
const connectSrc = Array.from(
  new Set(["'self'", ...originVariants(ssoOrigin), ...originVariants(apiOrigin)].filter(Boolean)),
).join(' ');
const frameSrc = ["'self'", ...originVariants(ssoOrigin)].filter(Boolean).join(' ');
const upgradeInsecureRequests = isLocal ? '' : 'upgrade-insecure-requests;';

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  // without 'unsafe-eval', @rjsf/validator-ajv8 will not work correctly and breaks form validation
  const cspHeader = `
    default-src 'self';
    script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval';
    script-src-attr 'none';
    style-src 'self' 'nonce-${nonce}';
    connect-src ${connectSrc};
    frame-src ${frameSrc};
    img-src 'self' blob: data:;
    font-src 'self';
    object-src 'none';
    base-uri 'self';
    form-action 'self';
    frame-ancestors 'none';
    ${upgradeInsecureRequests}
`;
  // Replace newline characters and spaces
  const contentSecurityPolicyHeaderValue = cspHeader.replace(/\s{2,}/g, ' ').trim();

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);

  requestHeaders.set('Content-Security-Policy', contentSecurityPolicyHeaderValue);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
  response.headers.set('Content-Security-Policy', contentSecurityPolicyHeaderValue);
  response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('Permissions-Policy', 'geolocation=(self)');
  response.headers.set('X-Content-Type-Options', 'nosniff');

  return response;
}

export const config = {
  matcher: [{ source: '/((?!api|_next/static|_next/image|favicon.ico).*)' }],
};
