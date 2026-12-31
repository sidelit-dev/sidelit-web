// Deterministic non-reversible ownerKey digest shared across sidelit transport, sessions, and DTO projection.
import crypto from 'node:crypto'

export function identityDigest(raw: string): string {
  return crypto.hash('sha256', `sidelit-owner-v1:${raw}`).slice(0, 16)
}
