// HTTP security guards: loopback Host and Origin checks, bearer token, response headers, and a bounded JSON reader.
import crypto from 'node:crypto'
import type http from 'node:http'
import { HttpError } from './errors.ts'

const MAX_BODY_BYTES = 256 * 1024

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

/** A new secret for every start. */
export const generateToken = (): string => crypto.randomBytes(32).toString('hex')

/** The bound address as browsers spell it; they leave the default port out. */
const loopbackHosts = (port: number): string[] =>
  ['127.0.0.1', 'localhost'].flatMap((name) => (port === 80 ? [name, `${name}:80`] : [`${name}:${port}`]))

/** Only the loopback address itself is served, which defeats DNS rebinding. */
export const isAllowedHost = (host: string | undefined, port: number): boolean =>
  loopbackHosts(port).includes(host?.toLowerCase() ?? '')

/** Only our own page may change anything. */
export const isAllowedOrigin = (origin: string | undefined, port: number): boolean =>
  loopbackHosts(port).some((host) => `http://${host}` === origin?.toLowerCase())

/** Compares in constant time. Cookies are never used, because they are shared between ports. */
export function hasValidBearer(header: string | undefined, token: string): boolean {
  const provided = Buffer.from(header?.match(/^Bearer\s+(\S+)$/)?.[1] ?? '')
  const expected = Buffer.from(token)
  return expected.length > 0 && provided.length === expected.length && crypto.timingSafeEqual(provided, expected)
}

/** Pages and their assets also carry the CSP when `isPage` is true. */
export function responseHeaders(contentType: string, isPage = false): Record<string, string> {
  return {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin',
    ...(isPage && { 'content-security-policy': CSP, 'x-frame-options': 'DENY' }),
  }
}

/** Accepts only application/json, which other sites cannot send without a CORS preflight. */
export async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes.`)
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object.')
  }
  return body as Record<string, unknown>
}
