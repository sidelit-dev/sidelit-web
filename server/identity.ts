// Shared session ID validation, non-reversible ownerKey digest, and public native session ID helpers.
import crypto from 'node:crypto'
import type { Agent } from '../shared/contract.ts'

export const SESSION_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i

export function identityDigest(raw: string): string {
  return crypto.hash('sha256', `sidelit-owner-v1:${raw}`).slice(0, 16)
}

/** Safe public native session ID (`nat-<16-hex>`) matching SESSION_ID_RE. */
export function publicIdOf(agent: Agent, env: string, selfKey: string): string {
  return `nat-${crypto.hash('sha256', `${agent}\0${env}\0${selfKey}`).slice(0, 16)}`
}
