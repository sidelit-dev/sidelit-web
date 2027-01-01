// Child-only SQLite catalog storing per-file usage records, native conversation metadata, and proven parent links (zero prompts).
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Agent, Usage } from '../../shared/contract.ts'
import type { PriceTier, UsageBucket } from '../../shared/local-logs.ts'
import { codexStateFileKey } from './decode.ts'

export const CATALOG_PARSER_VERSION = 3
export const SCHEMA_VERSION = 2
export const CODEX_SCRUB_APP_ID = 2

export interface FileRow {
  fileKey: string
  agent: Agent
  env: string
  filePath: string
  mtimeMs: number
  size: number
  parserVer: number
  rowsWithoutTokens: number
  earliestMs: number | null
  sessionHash: string | null
  forkedFromHash: string | null
}

export interface StoredClaudeRecord {
  dedupHash: string | null
  slot: number
  tsMs: number
  model: string
  tier: PriceTier | null
  usage: Usage
}

export interface StoredCodexEvent {
  eventSig: string
  hasPredecessor: boolean
  slot: number
  tsMs: number
  model: string
  usage: Usage
}

export interface StoredConversation {
  publicId: string
  fileKey: string
  selfKey: string
  agent: Agent
  env: string
  filePath: string
  cwd: string
  branch: string | null
  vendorTitle: string | null
  model: string | null
  effort: string | null
  createdAtMs: number
  updatedAtMs: number
  lastTurnOpen: boolean
  turnsCount: number
  usage: Usage
  parentSelfKey: string | null
  parentVia: 'subagent' | 'shell' | null
  forkedFromSelfKey: string | null
  archived: boolean
  hasSwarm: boolean
}

export interface StoredShellLink {
  parentSelfKey: string
  targetAgent: Agent
  targetSelfKey: string
  toolStartMs: number
  toolEndMs: number
}

export interface StoredMetaTitle {
  selfKey: string
  agent: Agent
  env: string
  title: string | null
  cwd: string | null
  parentSelfKey: string | null
  archived?: boolean
  isInternal?: boolean
}

export interface TranscriptTarget {
  publicId: string
  agent: Agent
  env: string
  filePath: string
  lastTurnOpen: boolean
  updatedAtMs: number
}

function assertNotSymlink(target: string): void {
  try {
    if (fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing to open catalog through symlink: ${path.basename(target)}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE files (
      file_key TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      env TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      parser_ver INTEGER NOT NULL,
      rows_without_tokens INTEGER NOT NULL DEFAULT 0,
      earliest_ms INTEGER,
      session_hash TEXT,
      forked_from_hash TEXT
    );
    CREATE TABLE claude_records (
      file_key TEXT NOT NULL,
      dedup_hash TEXT,
      slot INTEGER NOT NULL,
      ts_ms INTEGER NOT NULL,
      model TEXT NOT NULL,
      tier TEXT,
      input_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      cache_write_1h_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL
    );
    CREATE INDEX idx_claude_records_file ON claude_records(file_key);

    CREATE TABLE codex_events (
      file_key TEXT NOT NULL,
      event_sig TEXT NOT NULL,
      has_predecessor INTEGER NOT NULL,
      slot INTEGER NOT NULL,
      ts_ms INTEGER NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL
    );
    CREATE INDEX idx_codex_events_file ON codex_events(file_key);

    CREATE TABLE agy_buckets (
      file_key TEXT NOT NULL,
      slot INTEGER NOT NULL,
      model TEXT NOT NULL,
      env TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      requests INTEGER NOT NULL
    );
    CREATE INDEX idx_agy_buckets_file ON agy_buckets(file_key);

    CREATE TABLE conversations (
      public_id TEXT PRIMARY KEY,
      file_key TEXT NOT NULL,
      self_key TEXT NOT NULL,
      agent TEXT NOT NULL,
      env TEXT NOT NULL,
      file_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      branch TEXT,
      vendor_title TEXT,
      model TEXT,
      effort TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      last_turn_open INTEGER NOT NULL DEFAULT 0,
      turns_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      parent_self_key TEXT,
      parent_via TEXT,
      forked_from_self_key TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      has_swarm INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_conversations_file ON conversations(file_key);
    CREATE INDEX idx_conversations_self ON conversations(self_key);
    CREATE INDEX idx_conversations_updated ON conversations(updated_at_ms DESC);

    CREATE TABLE shell_links (
      file_key TEXT NOT NULL,
      parent_self_key TEXT NOT NULL,
      target_agent TEXT NOT NULL,
      target_self_key TEXT NOT NULL,
      tool_start_ms INTEGER NOT NULL,
      tool_end_ms INTEGER NOT NULL
    );
    CREATE INDEX idx_shell_links_file ON shell_links(file_key);
    CREATE INDEX idx_shell_links_target ON shell_links(target_self_key);

    CREATE TABLE meta_titles (
      file_key TEXT NOT NULL,
      self_key TEXT NOT NULL,
      agent TEXT NOT NULL,
      env TEXT NOT NULL,
      title TEXT,
      cwd TEXT,
      parent_self_key TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      is_internal INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_meta_titles_file ON meta_titles(file_key);
    CREATE INDEX idx_meta_titles_self ON meta_titles(self_key);

    PRAGMA user_version = ${SCHEMA_VERSION};
    PRAGMA application_id = ${CODEX_SCRUB_APP_ID};
  `)
}

function resetDatabase(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS files;
    DROP TABLE IF EXISTS claude_records;
    DROP TABLE IF EXISTS codex_events;
    DROP TABLE IF EXISTS agy_buckets;
    DROP TABLE IF EXISTS conversations;
    DROP TABLE IF EXISTS shell_links;
    DROP TABLE IF EXISTS meta_titles;
  `)
  createSchema(db)
}

/** Opens (or creates) the private SQLite catalog, refusing symlinks and enforcing 0o600 permissions. */
export function openCatalogDb(catalogPath: string | null): CatalogDb {
  const isMemory = catalogPath === null
  let db: DatabaseSync
  if (isMemory) {
    db = new DatabaseSync(':memory:')
  } else {
    const dir = path.dirname(catalogPath)
    assertNotSymlink(dir)
    assertNotSymlink(catalogPath)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(catalogPath)
    try {
      fs.chmodSync(catalogPath, 0o600)
    } catch {
      // Ignore chmod on Windows filesystems.
    }
    db.exec(
      'PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;',
    )
  }

  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const currentVersion = versionRow?.user_version ?? 0
  if (currentVersion !== SCHEMA_VERSION) {
    resetDatabase(db)
  } else {
    const codexSqliteRows = db
      .prepare(
        "SELECT rowid, file_key, length(cast(file_key as blob)) AS byte_len, env, file_path FROM files WHERE agent = 'codex' AND lower(file_path) LIKE '%.sqlite'",
      )
      .all() as Array<{ rowid: number; file_key: string; byte_len: number; env: string; file_path: string }>
    const legacyRowIds = codexSqliteRows
      .filter((r) => r.byte_len !== 24 || r.file_key !== codexStateFileKey(r.env, r.file_path))
      .map((r) => r.rowid)
    const orphanRow = db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM meta_titles WHERE agent = 'codex' AND file_key NOT IN (SELECT file_key FROM files WHERE agent = 'codex')) AS has_orphan",
      )
      .get() as { has_orphan?: number } | undefined
    const hasOrphanMeta = (orphanRow?.has_orphan ?? 0) !== 0
    const appRow = db.prepare('PRAGMA application_id').get() as { application_id?: number } | undefined
    let appId = appRow?.application_id ?? 0
    if (legacyRowIds.length > 0 || hasOrphanMeta || appId < 1) {
      let inTx = false
      try {
        db.exec('BEGIN IMMEDIATE')
        inTx = true
        const delFile = db.prepare('DELETE FROM files WHERE rowid = ?')
        for (const rowid of legacyRowIds) {
          delFile.run(rowid)
        }
        db.exec(
          "DELETE FROM meta_titles WHERE agent = 'codex' AND file_key NOT IN (SELECT file_key FROM files WHERE agent = 'codex')",
        )
        db.exec('COMMIT')
        inTx = false
        db.exec('PRAGMA application_id = 1')
        appId = 1
      } catch {
        if (inTx) {
          try {
            db.exec('ROLLBACK')
          } catch {
            // Ignore rollback errors after contention.
          }
        }
      }
    }
    if (appId === 1) {
      if (isMemory) {
        db.exec('PRAGMA application_id = 2')
      } else {
        try {
          db.exec('VACUUM')
          const ckpt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
            | { busy?: number; log?: number }
            | undefined
          if ((ckpt?.busy ?? 0) === 0 && (ckpt?.log ?? 0) <= 0) {
            db.exec('PRAGMA application_id = 2')
          }
        } catch {
          // Retry VACUUM on next uncontended open without failing the scan.
        }
      }
    }
  }

  const deleteFileChildren = (fileKey: string): void => {
    db.prepare('DELETE FROM claude_records WHERE file_key = ?').run(fileKey)
    db.prepare('DELETE FROM codex_events WHERE file_key = ?').run(fileKey)
    db.prepare('DELETE FROM agy_buckets WHERE file_key = ?').run(fileKey)
    db.prepare('DELETE FROM conversations WHERE file_key = ?').run(fileKey)
    db.prepare('DELETE FROM shell_links WHERE file_key = ?').run(fileKey)
    db.prepare('DELETE FROM meta_titles WHERE file_key = ?').run(fileKey)
  }

  const upsertFileStmt = db.prepare(`
    INSERT OR REPLACE INTO files (
      file_key, agent, env, file_path, mtime_ms, size, parser_ver,
      rows_without_tokens, earliest_ms, session_hash, forked_from_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertClaudeStmt = db.prepare(`
    INSERT INTO claude_records (
      file_key, dedup_hash, slot, ts_ms, model, tier,
      input_tokens, cached_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertCodexStmt = db.prepare(`
    INSERT INTO codex_events (
      file_key, event_sig, has_predecessor, slot, ts_ms, model,
      input_tokens, cached_tokens, cache_write_tokens, output_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertAgyStmt = db.prepare(`
    INSERT INTO agy_buckets (
      file_key, slot, model, env, input_tokens, cached_tokens, output_tokens, requests
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertConvStmt = db.prepare(`
    INSERT OR REPLACE INTO conversations (
      public_id, file_key, self_key, agent, env, file_path, cwd, branch, vendor_title, model, effort,
      created_at_ms, updated_at_ms, last_turn_open, turns_count,
      input_tokens, cached_tokens, cache_write_tokens, cache_write_1h_tokens, output_tokens,
      parent_self_key, parent_via, forked_from_self_key, archived, has_swarm
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertShellStmt = db.prepare(`
    INSERT INTO shell_links (
      file_key, parent_self_key, target_agent, target_self_key, tool_start_ms, tool_end_ms
    ) VALUES (?, ?, ?, ?, ?, ?)
  `)
  const insertMetaStmt = db.prepare(`
    INSERT INTO meta_titles (file_key, self_key, agent, env, title, cwd, parent_self_key, archived, is_internal)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const writeConversation = (conv: StoredConversation | null): void => {
    if (!conv) return
    insertConvStmt.run(
      conv.publicId,
      conv.fileKey,
      conv.selfKey,
      conv.agent,
      conv.env,
      conv.filePath,
      conv.cwd,
      conv.branch,
      conv.vendorTitle,
      conv.model,
      conv.effort,
      conv.createdAtMs,
      conv.updatedAtMs,
      conv.lastTurnOpen ? 1 : 0,
      conv.turnsCount,
      conv.usage.inputTokens,
      conv.usage.cachedInputTokens ?? 0,
      conv.usage.cacheWriteInputTokens ?? 0,
      conv.usage.cacheWrite1hInputTokens ?? 0,
      conv.usage.outputTokens,
      conv.parentSelfKey,
      conv.parentVia,
      conv.forkedFromSelfKey,
      conv.archived ? 1 : 0,
      conv.hasSwarm ? 1 : 0,
    )
  }

  const writeShellLinks = (fileKey: string, links: StoredShellLink[]): void => {
    for (const link of links) {
      insertShellStmt.run(
        fileKey,
        link.parentSelfKey,
        link.targetAgent,
        link.targetSelfKey,
        link.toolStartMs,
        link.toolEndMs,
      )
    }
  }

  const upsertFileRow = (file: FileRow): void => {
    deleteFileChildren(file.fileKey)
    upsertFileStmt.run(
      file.fileKey,
      file.agent,
      file.env,
      file.filePath,
      file.mtimeMs,
      file.size,
      file.parserVer,
      file.rowsWithoutTokens,
      file.earliestMs,
      file.sessionHash,
      file.forkedFromHash,
    )
  }

  return {
    begin(): void {
      db.exec('BEGIN')
    },
    commit(): void {
      db.exec('COMMIT')
    },

    loadFiles(): Map<string, FileRow> {
      const rows = db.prepare('SELECT * FROM files').all() as Array<Record<string, unknown>>
      const map = new Map<string, FileRow>()
      for (const r of rows) {
        const fileKey = String(r.file_key)
        map.set(fileKey, {
          fileKey,
          agent: r.agent as Agent,
          env: String(r.env),
          filePath: String(r.file_path),
          mtimeMs: Number(r.mtime_ms),
          size: Number(r.size),
          parserVer: Number(r.parser_ver),
          rowsWithoutTokens: Number(r.rows_without_tokens ?? 0),
          earliestMs: typeof r.earliest_ms === 'number' ? r.earliest_ms : null,
          sessionHash: typeof r.session_hash === 'string' ? r.session_hash : null,
          forkedFromHash: typeof r.forked_from_hash === 'string' ? r.forked_from_hash : null,
        })
      }
      return map
    },

    saveClaudeFile(
      file: FileRow,
      records: StoredClaudeRecord[],
      conv: StoredConversation | null,
      shellLinks: StoredShellLink[],
    ): void {
      upsertFileRow(file)
      for (const rec of records) {
        insertClaudeStmt.run(
          file.fileKey,
          rec.dedupHash,
          rec.slot,
          rec.tsMs,
          rec.model,
          rec.tier,
          rec.usage.inputTokens,
          rec.usage.cachedInputTokens ?? 0,
          rec.usage.cacheWriteInputTokens ?? 0,
          rec.usage.cacheWrite1hInputTokens ?? 0,
          rec.usage.outputTokens,
        )
      }
      writeConversation(conv)
      writeShellLinks(file.fileKey, shellLinks)
    },

    saveCodexFile(
      file: FileRow,
      events: StoredCodexEvent[],
      conv: StoredConversation | null,
      shellLinks: StoredShellLink[],
    ): void {
      upsertFileRow(file)
      for (const ev of events) {
        insertCodexStmt.run(
          file.fileKey,
          ev.eventSig,
          ev.hasPredecessor ? 1 : 0,
          ev.slot,
          ev.tsMs,
          ev.model,
          ev.usage.inputTokens,
          ev.usage.cachedInputTokens ?? 0,
          ev.usage.cacheWriteInputTokens ?? 0,
          ev.usage.outputTokens,
        )
      }
      writeConversation(conv)
      writeShellLinks(file.fileKey, shellLinks)
    },

    saveAgyFile(
      file: FileRow,
      buckets: UsageBucket[],
      conv: StoredConversation | null,
      shellLinks: StoredShellLink[],
    ): void {
      upsertFileRow(file)
      for (const b of buckets) {
        insertAgyStmt.run(
          file.fileKey,
          b.slot,
          b.model,
          b.env ?? '',
          b.usage.inputTokens,
          b.usage.cachedInputTokens ?? 0,
          b.usage.outputTokens,
          b.requests,
        )
      }
      writeConversation(conv)
      writeShellLinks(file.fileKey, shellLinks)
    },

    saveMetaTitlesFile(file: FileRow, items: StoredMetaTitle[]): void {
      upsertFileRow(file)
      for (const item of items) {
        insertMetaStmt.run(
          file.fileKey,
          item.selfKey,
          item.agent,
          item.env,
          item.title,
          item.cwd,
          item.parentSelfKey,
          item.archived ? 1 : 0,
          item.isInternal ? 1 : 0,
        )
      }
    },

    pruneMissingFiles(seenKeys: Set<string>): void {
      const existing = db.prepare('SELECT file_key FROM files').all() as Array<{ file_key: string }>
      const delFile = db.prepare('DELETE FROM files WHERE file_key = ?')
      for (const { file_key } of existing) {
        if (!seenKeys.has(file_key)) {
          deleteFileChildren(file_key)
          delFile.run(file_key)
        }
      }
    },

    readClaudeRecords(
      allowedFileKeys: Set<string>,
    ): Array<{ fileKey: string; record: StoredClaudeRecord; env: string }> {
      const rows = db
        .prepare(`
          SELECT r.*, f.env FROM claude_records r
          JOIN files f ON f.file_key = r.file_key
        `)
        .all() as Array<Record<string, unknown>>
      const out: Array<{ fileKey: string; record: StoredClaudeRecord; env: string }> = []
      for (const r of rows) {
        const fk = String(r.file_key)
        if (!allowedFileKeys.has(fk)) continue
        const cw = Number(r.cache_write_tokens ?? 0)
        const cw1h = Number(r.cache_write_1h_tokens ?? 0)
        out.push({
          fileKey: fk,
          env: String(r.env ?? ''),
          record: {
            dedupHash: typeof r.dedup_hash === 'string' ? r.dedup_hash : null,
            slot: Number(r.slot),
            tsMs: Number(r.ts_ms),
            model: String(r.model),
            tier: r.tier === 'high' ? 'high' : null,
            usage: {
              inputTokens: Number(r.input_tokens),
              outputTokens: Number(r.output_tokens),
              cachedInputTokens: Number(r.cached_tokens ?? 0),
              ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
              ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
            },
          },
        })
      }
      return out
    },

    readCodexEvents(allowedFileKeys: Set<string>): Map<string, StoredCodexEvent[]> {
      const rows = db.prepare('SELECT * FROM codex_events').all() as Array<Record<string, unknown>>
      const byFile = new Map<string, StoredCodexEvent[]>()
      for (const r of rows) {
        const fk = String(r.file_key)
        if (!allowedFileKeys.has(fk)) continue
        const cw = Number(r.cache_write_tokens ?? 0)
        const ev: StoredCodexEvent = {
          eventSig: String(r.event_sig),
          hasPredecessor: Number(r.has_predecessor) === 1,
          slot: Number(r.slot),
          tsMs: Number(r.ts_ms),
          model: String(r.model),
          usage: {
            inputTokens: Number(r.input_tokens),
            outputTokens: Number(r.output_tokens),
            cachedInputTokens: Number(r.cached_tokens ?? 0),
            ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
          },
        }
        const list = byFile.get(fk)
        if (list) list.push(ev)
        else byFile.set(fk, [ev])
      }
      return byFile
    },

    readAgyBuckets(allowedFileKeys: Set<string>): Array<UsageBucket & { fileKey: string }> {
      const rows = db.prepare('SELECT * FROM agy_buckets').all() as Array<Record<string, unknown>>
      const out: Array<UsageBucket & { fileKey: string }> = []
      for (const r of rows) {
        const fk = String(r.file_key)
        if (!allowedFileKeys.has(fk)) continue
        const env = String(r.env ?? '')
        out.push({
          fileKey: fk,
          slot: Number(r.slot),
          agent: 'agy',
          model: String(r.model),
          ...(env ? { env } : {}),
          usage: {
            inputTokens: Number(r.input_tokens),
            outputTokens: Number(r.output_tokens),
            cachedInputTokens: Number(r.cached_tokens ?? 0),
          },
          requests: Number(r.requests),
        })
      }
      return out
    },

    readConversations(allowedFileKeys: Set<string>): StoredConversation[] {
      const rows = db.prepare('SELECT * FROM conversations ORDER BY updated_at_ms DESC').all() as Array<
        Record<string, unknown>
      >
      const out: StoredConversation[] = []
      for (const r of rows) {
        const fk = String(r.file_key)
        if (!allowedFileKeys.has(fk)) continue
        const cw = Number(r.cache_write_tokens ?? 0)
        const cw1h = Number(r.cache_write_1h_tokens ?? 0)
        out.push({
          publicId: String(r.public_id),
          fileKey: fk,
          selfKey: String(r.self_key),
          agent: r.agent as Agent,
          env: String(r.env ?? ''),
          filePath: String(r.file_path),
          cwd: String(r.cwd ?? ''),
          branch: typeof r.branch === 'string' ? r.branch : null,
          vendorTitle: typeof r.vendor_title === 'string' ? r.vendor_title : null,
          model: typeof r.model === 'string' ? r.model : null,
          effort: typeof r.effort === 'string' ? r.effort : null,
          createdAtMs: Number(r.created_at_ms),
          updatedAtMs: Number(r.updated_at_ms),
          lastTurnOpen: Number(r.last_turn_open) === 1,
          turnsCount: Number(r.turns_count ?? 0),
          usage: {
            inputTokens: Number(r.input_tokens ?? 0),
            outputTokens: Number(r.output_tokens ?? 0),
            cachedInputTokens: Number(r.cached_tokens ?? 0),
            ...(cw > 0 ? { cacheWriteInputTokens: cw } : {}),
            ...(cw1h > 0 ? { cacheWrite1hInputTokens: cw1h } : {}),
          },
          parentSelfKey: typeof r.parent_self_key === 'string' ? r.parent_self_key : null,
          parentVia: r.parent_via === 'subagent' || r.parent_via === 'shell' ? r.parent_via : null,
          forkedFromSelfKey: typeof r.forked_from_self_key === 'string' ? r.forked_from_self_key : null,
          archived: Number(r.archived ?? 0) === 1,
          hasSwarm: Number(r.has_swarm ?? 0) === 1,
        })
      }
      return out
    },

    readShellLinks(allowedFileKeys: Set<string>): StoredShellLink[] {
      const rows = db.prepare('SELECT * FROM shell_links').all() as Array<Record<string, unknown>>
      const out: StoredShellLink[] = []
      for (const r of rows) {
        if (!allowedFileKeys.has(String(r.file_key))) continue
        out.push({
          parentSelfKey: String(r.parent_self_key),
          targetAgent: r.target_agent as Agent,
          targetSelfKey: String(r.target_self_key),
          toolStartMs: Number(r.tool_start_ms),
          toolEndMs: Number(r.tool_end_ms),
        })
      }
      return out
    },

    readMetaTitles(allowedFileKeys: Set<string>): StoredMetaTitle[] {
      const rows = db.prepare('SELECT * FROM meta_titles').all() as Array<Record<string, unknown>>
      const out: StoredMetaTitle[] = []
      for (const r of rows) {
        if (!allowedFileKeys.has(String(r.file_key))) continue
        out.push({
          selfKey: String(r.self_key),
          agent: r.agent as Agent,
          env: String(r.env ?? ''),
          title: typeof r.title === 'string' ? r.title : null,
          cwd: typeof r.cwd === 'string' ? r.cwd : null,
          parentSelfKey: typeof r.parent_self_key === 'string' ? r.parent_self_key : null,
          archived: Number(r.archived ?? 0) === 1,
          isInternal: Number(r.is_internal ?? 0) === 1,
        })
      }
      return out
    },

    lookupTranscriptTarget(publicId: string): TranscriptTarget | null {
      const row = db
        .prepare(
          'SELECT public_id, agent, env, file_path, last_turn_open, updated_at_ms FROM conversations WHERE public_id = ?',
        )
        .get(publicId) as Record<string, unknown> | undefined
      if (!row) return null
      return {
        publicId: String(row.public_id),
        agent: row.agent as Agent,
        env: String(row.env ?? ''),
        filePath: String(row.file_path),
        lastTurnOpen: Number(row.last_turn_open ?? 0) === 1,
        updatedAtMs: Number(row.updated_at_ms ?? 0),
      }
    },

    close(): void {
      try {
        db.close()
      } catch {
        // Ignore close errors.
      }
    },
  }
}

/** Opens the private SQLite catalog read-only to resolve one `publicId` without acquiring write locks or running migrations. */
export function lookupCatalogTranscriptTarget(catalogPath: string | null, publicId: string): TranscriptTarget | null {
  if (!catalogPath) return null
  assertNotSymlink(path.dirname(catalogPath))
  assertNotSymlink(catalogPath)
  if (!fs.existsSync(catalogPath)) return null
  const db = new DatabaseSync(catalogPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 3000')
    const row = db
      .prepare(
        'SELECT public_id, agent, env, file_path, last_turn_open, updated_at_ms FROM conversations WHERE public_id = ?',
      )
      .get(publicId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      publicId: String(row.public_id),
      agent: row.agent as Agent,
      env: String(row.env ?? ''),
      filePath: String(row.file_path),
      lastTurnOpen: Number(row.last_turn_open ?? 0) === 1,
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    }
  } finally {
    try {
      db.close()
    } catch {
      // Ignore close errors.
    }
  }
}

export type CatalogDb = {
  begin(): void
  commit(): void
  loadFiles(): Map<string, FileRow>
  saveClaudeFile(
    file: FileRow,
    records: StoredClaudeRecord[],
    conv: StoredConversation | null,
    shellLinks: StoredShellLink[],
  ): void
  saveCodexFile(
    file: FileRow,
    events: StoredCodexEvent[],
    conv: StoredConversation | null,
    shellLinks: StoredShellLink[],
  ): void
  saveAgyFile(
    file: FileRow,
    buckets: UsageBucket[],
    conv: StoredConversation | null,
    shellLinks: StoredShellLink[],
  ): void
  saveMetaTitlesFile(file: FileRow, items: StoredMetaTitle[]): void
  pruneMissingFiles(seenKeys: Set<string>): void
  readClaudeRecords(allowedFileKeys: Set<string>): Array<{ fileKey: string; record: StoredClaudeRecord; env: string }>
  readCodexEvents(allowedFileKeys: Set<string>): Map<string, StoredCodexEvent[]>
  readAgyBuckets(allowedFileKeys: Set<string>): Array<UsageBucket & { fileKey: string }>
  readConversations(allowedFileKeys: Set<string>): StoredConversation[]
  readShellLinks(allowedFileKeys: Set<string>): StoredShellLink[]
  readMetaTitles(allowedFileKeys: Set<string>): StoredMetaTitle[]
  lookupTranscriptTarget(publicId: string): TranscriptTarget | null
  close(): void
}
