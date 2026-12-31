// Structured error class shared by the local-logs child worker and parent HTTP server (zero node:sqlite import).
import type { LocalLogsErrorCode } from '../../shared/local-logs.ts'

export class LocalLogsError extends Error {
  readonly code: LocalLogsErrorCode

  constructor(code: LocalLogsErrorCode, message: string) {
    super(message)
    this.code = code
  }
}
