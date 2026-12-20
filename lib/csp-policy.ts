/**
 * Content-Security-Policy for document responses.
 *
 * Production drops 'unsafe-eval' (Next.js production builds do not need it).
 * 'unsafe-inline' remains until nonce-based scripts are in place; see spike #431.
 */
export function buildContentSecurityPolicy(environment: string): string {
  const isDev = environment === "development"
  const scriptSrc = ["'self'", "'unsafe-inline'"]
  if (isDev) scriptSrc.push("'unsafe-eval'")

  return [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https://*.stellar.org https://soroban-testnet.stellar.org wss:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ")
}
