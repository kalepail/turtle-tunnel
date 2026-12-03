import { SIM_VERSION, normalizeSeedLabel } from '../../src/game-core.ts';
import {
  MAX_REPLAY_TICKS,
  MAX_WIRE_BODY_BYTES,
  computeProofDigest,
  computeRequestDigest,
  decodeReplayFromWireDetailed,
  isValidRunId,
  verifyReplayRun,
  type ReplayEncoding,
  type ReplayEndKind,
} from '../../src/replay.ts';
import { isVerifiedRankedSeed } from '../../src/verified-seeds.ts';

interface Env {
  LEADERBOARD_DB?: D1Database;
  LEADERBOARD?: KVNamespace;
  REQUIRE_VERIFIED_ONLY?: string;
  ALLOW_LEGACY_WRITES?: string;
}

interface ScoreEntry {
  name: string;
  score: number;
  depth: number;
  seed: string;
  ts?: number;
  verified?: boolean;
  rid?: string;
}

type ReceiptDisposition =
  | 'ranked_at_commit'
  | 'verified_unranked'
  | 'duplicate_of_verified'
  | 'below_cutoff';

interface ReceiptRow {
  run_id: string;
  request_digest: string;
  proof_digest: string | null;
  canonical_run_id: string;
  disposition: ReceiptDisposition;
  score: number;
  depth: number;
  name: string;
  rank: number | null;
  board_revision: number;
  created_at: number;
}

interface RunRow {
  run_id: string;
  name: string;
  score: number;
  depth: number;
  seed: string;
  status: string;
  played_at: number;
  created_at: number;
}

const KV_KEY = 'top_scores_v2';
const VERIFIER_BUILD = 'v2-sim2-20261202c';
const MAX_ENTRIES = 10;
const MAX_LEGACY_DEPTH = 3780;
const MAX_LEGACY_ZERO_DEPTH_SCORE = 25000;

// Bounded server observability & anti-cheat audit safeguards (protects D1 quota/bills)
const OFFLINE_DELAY_THRESHOLD_MS = 60_000;
const AUDIT_MAX_AGE_MS = 30 * 86_400_000;
const AUDIT_MAX_REPLAY_SAMPLES = 50;
const AUDIT_MAX_REPLAY_B64_CHARS = 65_536;
const AUDIT_DETAIL_MAX_CHARS = 320;
const AUDIT_CRASH_DETAIL_MAX_CHARS = 600;
const AUDIT_PRUNE_EVERY = 25;
const AUDIT_WINDOW_MS = 3_600_000; // 1-hour isolate write budget
const AUDIT_DEDUP_MS = 60_000;
const AUDIT_DEDUP_MAX_KEYS = 64;

type AuditCategory = 'crash' | 'anticheat' | 'offline' | 'protocol';

const AUDIT_HOURLY_LIMIT: Record<AuditCategory, number> = {
  crash: 30,
  anticheat: 60,
  offline: 30,
  protocol: 15,
};

const AUDIT_CATEGORY_ROW_CAP: Record<AuditCategory, number> = {
  crash: 200,
  anticheat: 500,
  offline: 200,
  protocol: 100,
};

interface AuditEventInput {
  category: AuditCategory;
  event: string;
  httpStatus: number;
  runId?: string | null;
  client?: string | null;
  seed?: string | null;
  simV?: number | null;
  ticks?: number | null;
  enc?: string | null;
  claimedScore?: number | null;
  claimedDepth?: number | null;
  claimedEnd?: string | null;
  serverScore?: number | null;
  serverDepth?: number | null;
  serverEnd?: string | null;
  offlineDelayMs?: number | null;
  detail?: string | null;
  replayB64?: string | null;
}

let auditWindowStart = 0;
const auditWindowCounts: Record<AuditCategory, number> = {
  crash: 0,
  anticheat: 0,
  offline: 0,
  protocol: 0,
};
const auditDedupMap = new Map<string, number>();

function truncateText(raw: string, maxLen: number): string {
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 3)}...`;
}

function safeScalar(v: unknown): string | number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return truncateText(v.replace(/[\r\n\t]+/g, ' '), 32);
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  return `<${Array.isArray(v) ? 'array' : typeof v}>`;
}

function formatErrorDetail(err: unknown): { detail: string; crashDetail: string } {
  if (err instanceof Error) {
    const base = `${err.name}: ${err.message}`;
    const frames = err.stack
      ? err.stack
          .split('\n')
          .slice(1, 5)
          .map((l) => l.trim())
          .filter(Boolean)
          .join(' | ')
      : '';
    const combined = frames ? `${base} @ ${frames}` : base;
    return {
      detail: truncateText(base, AUDIT_DETAIL_MAX_CHARS),
      crashDetail: truncateText(combined, AUDIT_CRASH_DETAIL_MAX_CHARS),
    };
  }
  const str = String(err);
  return {
    detail: truncateText(str, AUDIT_DETAIL_MAX_CHARS),
    crashDetail: truncateText(str, AUDIT_CRASH_DETAIL_MAX_CHARS),
  };
}

function emitLog(level: 'log' | 'warn' | 'error', payload: Record<string, unknown>): void {
  const line = JSON.stringify({
    ts: Date.now(),
    verifier: VERIFIER_BUILD,
    ...payload,
  });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

function allowAuditDbWrite(category: AuditCategory, event: string, runId?: string | null): boolean {
  const now = Date.now();
  if (now - auditWindowStart >= AUDIT_WINDOW_MS) {
    auditWindowStart = now;
    auditWindowCounts.crash = 0;
    auditWindowCounts.anticheat = 0;
    auditWindowCounts.offline = 0;
    auditWindowCounts.protocol = 0;
  }

  // Deduplicate rapid identical (event, runId) writes within 60s
  if (runId) {
    const dedupKey = `${event}:${runId}`;
    const prev = auditDedupMap.get(dedupKey);
    if (prev !== undefined && now - prev < AUDIT_DEDUP_MS) {
      return false;
    }
    if (auditDedupMap.size >= AUDIT_DEDUP_MAX_KEYS) {
      for (const [k, ts] of auditDedupMap) {
        if (now - ts >= AUDIT_DEDUP_MS || auditDedupMap.size >= AUDIT_DEDUP_MAX_KEYS) {
          auditDedupMap.delete(k);
          if (auditDedupMap.size < AUDIT_DEDUP_MAX_KEYS) break;
        }
      }
    }
    auditDedupMap.set(dedupKey, now);
  }

  if (auditWindowCounts[category] >= AUDIT_HOURLY_LIMIT[category]) {
    return false;
  }
  auditWindowCounts[category]++;
  return true;
}

function recordAuditEvent(
  db: D1Database | undefined,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  entry: AuditEventInput,
): void {
  const level: 'log' | 'warn' | 'error' =
    entry.category === 'crash'
      ? 'error'
      : entry.category === 'offline'
        ? 'log'
        : 'warn';

  const maxDetailLen =
    entry.category === 'crash' ? AUDIT_CRASH_DETAIL_MAX_CHARS : AUDIT_DETAIL_MAX_CHARS;
  const detail = entry.detail ? truncateText(entry.detail, maxDetailLen) : null;
  const replaySample =
    entry.replayB64 && entry.replayB64.length <= AUDIT_MAX_REPLAY_B64_CHARS
      ? entry.replayB64
      : null;
  const canWriteDb = Boolean(db) && allowAuditDbWrite(entry.category, entry.event, entry.runId);

  emitLog(level, {
    category: entry.category,
    event: entry.event,
    status: entry.httpStatus,
    runId: entry.runId ?? undefined,
    client: entry.client ?? undefined,
    seed: entry.seed ?? undefined,
    simV: entry.simV ?? undefined,
    ticks: entry.ticks ?? undefined,
    enc: entry.enc ?? undefined,
    claimedScore: entry.claimedScore ?? undefined,
    claimedDepth: entry.claimedDepth ?? undefined,
    claimedEnd: entry.claimedEnd ?? undefined,
    serverScore: entry.serverScore ?? undefined,
    serverDepth: entry.serverDepth ?? undefined,
    serverEnd: entry.serverEnd ?? undefined,
    offlineDelayMs: entry.offlineDelayMs ?? undefined,
    detail: detail ?? undefined,
    persisted: canWriteDb,
    replaySampleCandidate: Boolean(replaySample),
  });

  if (!db || !canWriteDb) return;

  const now = Date.now();
  const writePromise = (async () => {
    const res = await db
      .prepare(
        `INSERT INTO audit_events (
           created_at, category, event, http_status, verifier,
           run_id, client, seed, sim_v, ticks, enc,
           claimed_score, claimed_depth, claimed_end,
           server_score, server_depth, server_end,
           offline_delay_ms, detail, replay_b64
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        now,
        entry.category,
        entry.event,
        entry.httpStatus,
        VERIFIER_BUILD,
        entry.runId ?? null,
        entry.client ?? null,
        entry.seed ?? null,
        entry.simV ?? null,
        entry.ticks ?? null,
        entry.enc ?? null,
        entry.claimedScore ?? null,
        entry.claimedDepth ?? null,
        entry.claimedEnd ?? null,
        entry.serverScore ?? null,
        entry.serverDepth ?? null,
        entry.serverEnd ?? null,
        entry.offlineDelayMs ?? null,
        detail,
        replaySample,
      )
      .run();

    // Cross-isolate deterministic pruning using DB-assigned monotonic rowid
    const lastRowId = Number(res.meta?.last_row_id ?? 0);
    if (lastRowId > 0 && lastRowId % AUDIT_PRUNE_EVERY === 0) {
      await db.batch([
        db.prepare('DELETE FROM audit_events WHERE created_at < ?').bind(now - AUDIT_MAX_AGE_MS),
        db
          .prepare(
            `DELETE FROM audit_events
             WHERE category = 'crash'
               AND id <= (SELECT id FROM audit_events WHERE category = 'crash' ORDER BY id DESC LIMIT 1 OFFSET ?)`
          )
          .bind(AUDIT_CATEGORY_ROW_CAP.crash),
        db
          .prepare(
            `DELETE FROM audit_events
             WHERE category = 'anticheat'
               AND id <= (SELECT id FROM audit_events WHERE category = 'anticheat' ORDER BY id DESC LIMIT 1 OFFSET ?)`
          )
          .bind(AUDIT_CATEGORY_ROW_CAP.anticheat),
        db
          .prepare(
            `DELETE FROM audit_events
             WHERE category = 'offline'
               AND id <= (SELECT id FROM audit_events WHERE category = 'offline' ORDER BY id DESC LIMIT 1 OFFSET ?)`
          )
          .bind(AUDIT_CATEGORY_ROW_CAP.offline),
        db
          .prepare(
            `DELETE FROM audit_events
             WHERE category = 'protocol'
               AND id <= (SELECT id FROM audit_events WHERE category = 'protocol' ORDER BY id DESC LIMIT 1 OFFSET ?)`
          )
          .bind(AUDIT_CATEGORY_ROW_CAP.protocol),
        db
          .prepare(
            `UPDATE audit_events
             SET replay_b64 = NULL
             WHERE replay_b64 IS NOT NULL
               AND id <= (
                 SELECT id FROM audit_events
                 WHERE replay_b64 IS NOT NULL
                 ORDER BY id DESC
                 LIMIT 1 OFFSET ?
               )`
          )
          .bind(AUDIT_MAX_REPLAY_SAMPLES),
      ]);
    }
  })().catch((err) => {
    const f = formatErrorDetail(err);
    emitLog('error', { category: 'crash', event: 'audit_write_failed', detail: f.crashDetail });
  });

  if (waitUntil) {
    waitUntil(writePromise);
  }
}

const DEFAULT_SCORES: ScoreEntry[] = [
  { name: 'TER', score: 4200, depth: 820, seed: 'TERRAPIN-01', verified: false },
  { name: 'SHL', score: 2600, depth: 540, seed: 'TERRAPIN-01', verified: false },
  { name: 'ARC', score: 1500, depth: 340, seed: 'TERRAPIN-01', verified: false },
  { name: 'CRT', score: 850, depth: 210, seed: 'TERRAPIN-01', verified: false },
  { name: 'BOT', score: 400, depth: 110, seed: 'TERRAPIN-01', verified: false },
];

const CORS_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-TT-Verifier',
  'X-TT-Verifier': VERIFIER_BUILD,
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function visibleStatusClause(verifiedOnly: boolean): string {
  return verifiedOnly ? `status = 'verified'` : `status IN ('verified', 'legacy')`;
}

const FALLBACK_INITIALS = 'AAA';

// Conservative 3-character explicit profanity, vulgarity, slur, and self-harm blocklist.
const BLOCKED_INITIALS = new Set<string>([
  'ANL', 'ASS', 'AZZ',
  'BCH', 'BJM',
  'CNT', 'COK', 'CUM',
  'DCK', 'DIK', 'DYK',
  'FAG', 'FAP', 'FCK', 'FGT', 'FKN', 'FUC', 'FUK', 'FUQ', 'FUX',
  'JIZ', 'JZZ',
  'KIK', 'KKK', 'KNT', 'KOK', 'KUM', 'KYS',
  'NAZ', 'NGR', 'NIG',
  'PIS', 'PNS',
  'SEX', 'SHT', 'SLT',
  'TIT',
  'VAG',
  'WHR',
]);

const LEET_MAP: Record<string, string> = {
  '0': 'O',
  '1': 'I',
  '2': 'Z',
  '3': 'E',
  '4': 'A',
  '5': 'S',
  '6': 'G',
  '7': 'T',
  '8': 'B',
  '9': 'G',
};

function normalizeLeet(initials: string): string {
  let out = '';
  for (let i = 0; i < initials.length; i++) {
    const ch = initials[i];
    out += LEET_MAP[ch] ?? ch;
  }
  return out;
}

function isBlockedInitials(initials: string): boolean {
  return BLOCKED_INITIALS.has(initials) || BLOCKED_INITIALS.has(normalizeLeet(initials));
}

function cleanInitialsCharset(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 3);
  return cleaned || FALLBACK_INITIALS;
}

function sanitizeDisplayInitials(raw: unknown): string {
  const initials = cleanInitialsCharset(raw);
  return isBlockedInitials(initials) ? FALLBACK_INITIALS : initials;
}

function cleanClientTag(raw: unknown): string {
  const cleaned = String(raw ?? 'unknown')
    .replace(/[^A-Za-z0-9._:/-]/g, '')
    .slice(0, 32);
  return cleaned || 'unknown';
}

function formatRunRow(row: RunRow): ScoreEntry {
  const entry: ScoreEntry = {
    name: sanitizeDisplayInitials(row.name),
    score: row.score,
    depth: row.depth,
    seed: normalizeSeedLabel(row.seed),
    verified: row.status === 'verified',
    rid: row.run_id.slice(0, 8),
  };
  if (row.played_at > 0) entry.ts = row.played_at;
  else if (row.created_at > 0) entry.ts = row.created_at;
  return entry;
}

function formatReceiptAck(r: ReceiptRow) {
  return {
    runId: r.run_id,
    requestDigest: r.request_digest,
    proofDigest: r.proof_digest,
    canonicalRunId: r.canonical_run_id,
    disposition: r.disposition,
    score: r.score,
    depth: r.depth,
    name: r.name,
    rank: r.rank,
    boardRevision: r.board_revision,
  };
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const cl = request.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) return null;
  }
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(combined);
}

let schemaReadyPromise: Promise<void> | null = null;

async function ensureSchemaAndMigrateKv(env: Env): Promise<void> {
  const db = env.LEADERBOARD_DB;
  if (!db) return;

  if (!schemaReadyPromise) {
    let kvReadFailed = false;
    schemaReadyPromise = (async () => {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS board_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          revision INTEGER NOT NULL DEFAULT 1,
          kv_migrated INTEGER NOT NULL DEFAULT 0
        )`),
        db.prepare(`INSERT OR IGNORE INTO board_meta (id, revision, kv_migrated) VALUES (1, 1, 0)`),
        db.prepare(`CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY,
          proof_digest TEXT UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('verified', 'legacy', 'hidden')),
          name TEXT NOT NULL,
          score INTEGER NOT NULL,
          depth INTEGER NOT NULL,
          seed TEXT NOT NULL,
          sim_v INTEGER NOT NULL,
          ticks INTEGER NOT NULL,
          end_kind TEXT NOT NULL,
          client TEXT NOT NULL,
          played_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_runs_rank ON runs (status, score DESC, depth DESC, created_at ASC)`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_runs_visible_rank ON runs (score DESC, depth DESC, created_at ASC) WHERE status IN ('verified', 'legacy')`),
        db.prepare(`CREATE TABLE IF NOT EXISTS receipts (
          run_id TEXT PRIMARY KEY,
          request_digest TEXT NOT NULL,
          proof_digest TEXT,
          canonical_run_id TEXT NOT NULL,
          disposition TEXT NOT NULL CHECK (disposition IN ('ranked_at_commit', 'verified_unranked', 'duplicate_of_verified', 'below_cutoff')),
          score INTEGER NOT NULL,
          depth INTEGER NOT NULL,
          name TEXT NOT NULL,
          rank INTEGER,
          board_revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS replays (
          run_id TEXT PRIMARY KEY,
          enc TEXT NOT NULL,
          inputs_b64 TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        // Keep synchronized with migrations/0002_audit_events.sql (no secondary indexes by design)
        db.prepare(`CREATE TABLE IF NOT EXISTS audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          category TEXT NOT NULL CHECK (category IN ('crash', 'anticheat', 'offline', 'protocol')),
          event TEXT NOT NULL,
          http_status INTEGER NOT NULL,
          verifier TEXT NOT NULL,
          run_id TEXT,
          client TEXT,
          seed TEXT,
          sim_v INTEGER,
          ticks INTEGER,
          enc TEXT,
          claimed_score INTEGER,
          claimed_depth INTEGER,
          claimed_end TEXT,
          server_score INTEGER,
          server_depth INTEGER,
          server_end TEXT,
          offline_delay_ms INTEGER,
          detail TEXT,
          replay_b64 TEXT
        )`),
      ]);

      // One-time legacy import from KV if bound; never mark migrated on transient KV read error
      const meta = await db
        .prepare('SELECT kv_migrated FROM board_meta WHERE id = 1')
        .first<{ kv_migrated: number }>();

      if (meta && meta.kv_migrated === 0) {
        const stmts: D1PreparedStatement[] = [];
        let kvReadOk = true;
        if (env.LEADERBOARD) {
          try {
            const raw = await env.LEADERBOARD.get(KV_KEY, 'json');
            if (Array.isArray(raw)) {
              const now = Date.now();
              for (let i = 0; i < Math.min(raw.length, MAX_ENTRIES); i++) {
                const item = raw[i] as Record<string, unknown> | null;
                if (!item || typeof item !== 'object') continue;
                const s = Math.floor(Number(item.score));
                const d = Math.max(0, Math.min(MAX_LEGACY_DEPTH, Math.floor(Number(item.depth) || 0)));
                if (!Number.isFinite(s) || s < 1 || s > 5_000_000) continue;
                const ts = typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0
                  ? Math.floor(item.ts)
                  : now - (MAX_ENTRIES - i) * 1000;
                const legacyId = `legacy_kv_${String(i).padStart(2, '0')}_${s}_${d}`;
                stmts.push(
                  db.prepare(
                    `INSERT OR IGNORE INTO runs
                     (run_id, proof_digest, status, name, score, depth, seed, sim_v, ticks, end_kind, client, played_at, created_at)
                     VALUES (?, NULL, 'legacy', ?, ?, ?, ?, 1, 0, 'LEGACY', 'kv-import', ?, ?)`
                  ).bind(
                    legacyId,
                    sanitizeDisplayInitials(item.name),
                    s,
                    d,
                    normalizeSeedLabel(typeof item.seed === 'string' ? item.seed : 'TERRAPIN-01'),
                    ts,
                    ts
                  )
                );
              }
            }
          } catch (err) {
            kvReadOk = false;
            kvReadFailed = true;
            const f = formatErrorDetail(err);
            emitLog('error', {
              category: 'crash',
              event: 'kv_import_failed',
              detail: f.crashDetail,
            });
          }
        }
        if (kvReadOk) {
          stmts.push(db.prepare('UPDATE board_meta SET kv_migrated = 1 WHERE id = 1'));
          await db.batch(stmts);
        }
      }
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });

    await schemaReadyPromise;
    if (kvReadFailed) {
      schemaReadyPromise = null;
    }
    return;
  }

  await schemaReadyPromise;
}

async function queryTopBoard(
  db: D1Database,
  verifiedOnly: boolean,
): Promise<{ scores: ScoreEntry[]; boardRevision: number }> {
  const statusClause = visibleStatusClause(verifiedOnly);
  const [rowsRes, metaRes] = await db.batch([
    db.prepare(
      `SELECT run_id, name, score, depth, seed, status, played_at, created_at
       FROM runs
       WHERE ${statusClause}
       ORDER BY score DESC, depth DESC, created_at ASC
       LIMIT ?`
    ).bind(MAX_ENTRIES),
    db.prepare('SELECT revision FROM board_meta WHERE id = 1'),
  ]);

  const rows = ((rowsRes.results ?? []) as unknown as RunRow[]).map(formatRunRow);
  const metaRows = (metaRes.results ?? []) as unknown as Array<{ revision: number }>;
  const boardRevision = metaRows[0]?.revision ?? 1;

  return {
    scores: rows.length > 0 ? rows : DEFAULT_SCORES.map((s) => ({ ...s })),
    boardRevision,
  };
}

export const onRequestOptions: PagesFunction<Env> = async () => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
};

export const onRequestGet: PagesFunction<Env> = async ({ env, waitUntil }) => {
  if (!env.LEADERBOARD_DB) {
    return json(
      {
        proto: 2,
        scores: DEFAULT_SCORES,
        global: false,
        variant: 'v3',
        boardRevision: 0,
        error: 'leaderboard_unconfigured',
      },
      503,
    );
  }

  try {
    await ensureSchemaAndMigrateKv(env);
    const verifiedOnly = env.REQUIRE_VERIFIED_ONLY === 'true';
    const { scores, boardRevision } = await queryTopBoard(env.LEADERBOARD_DB, verifiedOnly);
    return json({
      proto: 2,
      scores,
      global: true,
      variant: 'v3',
      boardRevision,
    });
  } catch (err) {
    const f = formatErrorDetail(err);
    recordAuditEvent(env.LEADERBOARD_DB, waitUntil, {
      category: 'crash',
      event: 'read_failed',
      httpStatus: 500,
      detail: f.crashDetail,
    });
    return json(
      {
        proto: 2,
        scores: DEFAULT_SCORES,
        global: false,
        variant: 'v3',
        boardRevision: 0,
        error: 'read_failed',
      },
      500,
    );
  }
};

export const onRequestPost: PagesFunction<Env> = async ({ request, env, waitUntil }) => {
  if (!env.LEADERBOARD_DB) {
    return json({ error: 'leaderboard_unconfigured' }, 503);
  }

  const db = env.LEADERBOARD_DB;

  try {
  const rawText = await readBoundedText(request, MAX_WIRE_BODY_BYTES);
  if (rawText === null) {
    emitLog('warn', {
      category: 'protocol',
      event: 'payload_too_large',
      status: 413,
      contentLength: request.headers.get('content-length') ?? undefined,
    });
    return json({ proto: 2, error: 'payload_too_large' }, 413);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      emitLog('warn', { category: 'protocol', event: 'invalid_json', status: 400, detail: 'non_object_root' });
      return json({ proto: 2, error: 'invalid_json' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    emitLog('warn', {
      category: 'protocol',
      event: 'invalid_json',
      status: 400,
      bodyLen: rawText.length,
    });
    return json({ proto: 2, error: 'invalid_json' }, 400);
  }

  try {
    await ensureSchemaAndMigrateKv(env);
  } catch (err) {
    const f = formatErrorDetail(err);
    recordAuditEvent(db, waitUntil, {
      category: 'crash',
      event: 'storage_init_failed',
      httpStatus: 500,
      detail: f.crashDetail,
    });
    return json({ proto: 2, error: 'storage_init_failed' }, 500);
  }

  const verifiedOnly = env.REQUIRE_VERIFIED_ONLY === 'true';
  const allowLegacyWrites = env.ALLOW_LEGACY_WRITES === 'true' && !verifiedOnly;
  const statusClause = visibleStatusClause(verifiedOnly);

  // =========================================================================
  // LEGACY PROTOCOL PATH (no `v` field — default-off for writes, keeps old clients readable)
  // =========================================================================
  if (body.v === undefined || body.v === null) {
    if (!allowLegacyWrites) {
      emitLog('warn', {
        category: 'protocol',
        event: 'legacy_write_blocked',
        status: 201,
        claimedScore: Number.isFinite(Number(body.score)) ? Math.floor(Number(body.score)) : undefined,
        claimedDepth: Number.isFinite(Number(body.depth)) ? Math.floor(Number(body.depth)) : undefined,
      });
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json({ scores, global: true, variant: 'v3', accepted: false, boardRevision }, 201);
    }

    const displayName = sanitizeDisplayInitials(body.name);
    const rawScore = Number(body.score);
    const rawDepth = body.depth === undefined || body.depth === null || body.depth === ''
      ? 0
      : Number(body.depth);
    const score = Math.floor(rawScore);
    const depth = Math.floor(rawDepth);
    const seed = normalizeSeedLabel(typeof body.seed === 'string' ? body.seed : 'TERRAPIN-01');

    if (!isVerifiedRankedSeed(seed)) {
      return json({ error: 'seed_not_ranked' }, 400);
    }
    if (!Number.isFinite(rawDepth) || depth < 0 || depth > MAX_LEGACY_DEPTH) {
      return json({ error: 'invalid_depth' }, 400);
    }
    const minPlausibleScore = Math.max(1, Math.floor(depth * 1.647) - 5);
    const maxPlausibleScore = depth === 0
      ? MAX_LEGACY_ZERO_DEPTH_SCORE
      : Math.max(MAX_LEGACY_ZERO_DEPTH_SCORE, depth * 180 + 15000);
    if (!Number.isFinite(rawScore) || score < minPlausibleScore || score > maxPlausibleScore) {
      return json({ error: 'implausible_score' }, 400);
    }

    const now = Date.now();
    const legacyRunId = `legacy_${now}_${crypto.randomUUID().slice(0, 8)}`;
    try {
      await db.batch([
        db.prepare(
          `INSERT INTO runs
           (run_id, proof_digest, status, name, score, depth, seed, sim_v, ticks, end_kind, client, played_at, created_at)
           VALUES (?, NULL, 'legacy', ?, ?, ?, ?, 1, 0, 'LEGACY', 'legacy-client', ?, ?)`
        ).bind(legacyRunId, displayName, score, depth, seed, now, now),
        db.prepare('UPDATE board_meta SET revision = revision + 1 WHERE id = 1'),
      ]);
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json({ scores, global: true, variant: 'v3', accepted: true, boardRevision }, 201);
    } catch (err) {
      const f = formatErrorDetail(err);
      recordAuditEvent(db, waitUntil, {
        category: 'crash',
        event: 'write_failed',
        httpStatus: 500,
        runId: legacyRunId,
        client: 'legacy-client',
        seed,
        claimedScore: score,
        claimedDepth: depth,
        detail: `legacy: ${f.crashDetail}`,
      });
      return json({ error: 'write_failed' }, 500);
    }
  }

  // =========================================================================
  // VERIFIED REPLAY PROTOCOL V2
  // =========================================================================
  if (body.v !== 2) {
    emitLog('warn', { category: 'protocol', event: 'unsupported_protocol', status: 400, proto: safeScalar(body.v) });
    return json({ proto: 2, error: 'unsupported_protocol' }, 400);
  }

  const runId = body.runId;
  if (!isValidRunId(runId)) {
    emitLog('warn', { category: 'protocol', event: 'invalid_run_id', status: 400 });
    return json({ proto: 2, error: 'invalid_run_id' }, 400);
  }

  const clientTag = cleanClientTag(body.client);
  const now = Date.now();
  const playedAtRaw = Number(body.playedAt);
  const hasValidPlayedAt = Number.isFinite(playedAtRaw) && playedAtRaw > 0 && playedAtRaw <= now + 86_400_000;
  const playedAt = hasValidPlayedAt ? Math.floor(playedAtRaw) : now;
  const rawSignedDelayMs = Number.isFinite(playedAtRaw) && playedAtRaw > 0 ? Math.floor(now - playedAtRaw) : null;
  const offlineDelayMs = hasValidPlayedAt ? Math.max(0, now - playedAt) : null;
  const clockSkewTag = !hasValidPlayedAt
    ? ' clockAdjusted=1'
    : rawSignedDelayMs !== null && rawSignedDelayMs < -5_000
      ? ` futureSkewMs=${Math.abs(rawSignedDelayMs)}`
      : '';
  const isDelayedUpload = offlineDelayMs !== null && offlineDelayMs >= OFFLINE_DELAY_THRESHOLD_MS;

  const simV = Number(body.simV);
  if (!Number.isInteger(simV) || simV !== SIM_VERSION) {
    recordAuditEvent(db, waitUntil, {
      category: 'protocol',
      event: 'sim_unsupported',
      httpStatus: 422,
      runId,
      client: clientTag,
      simV: Number.isInteger(simV) ? simV : null,
      offlineDelayMs,
      detail: `submitted=${safeScalar(body.simV)} supported=${SIM_VERSION}${clockSkewTag}`,
    });
    return json({ proto: 2, error: 'sim_unsupported', supportedSimV: SIM_VERSION }, 422);
  }

  const seed = normalizeSeedLabel(typeof body.seed === 'string' ? body.seed : '');
  if (!isVerifiedRankedSeed(seed)) {
    recordAuditEvent(db, waitUntil, {
      category: 'protocol',
      event: 'seed_not_ranked',
      httpStatus: 422,
      runId,
      client: clientTag,
      seed,
      simV,
      offlineDelayMs,
      detail: `seed=${seed}${clockSkewTag}`,
    });
    return json({ proto: 2, error: 'seed_not_ranked' }, 422);
  }

  const ticks = Number(body.ticks);
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > MAX_REPLAY_TICKS) {
    emitLog('warn', { category: 'protocol', event: 'invalid_ticks', status: 400, runId, client: clientTag, ticks: safeScalar(body.ticks) });
    return json({ proto: 2, error: 'invalid_ticks' }, 400);
  }

  const claimedScore = Number(body.score);
  const claimedDepth = Number(body.depth);
  if (!Number.isInteger(claimedScore) || claimedScore < 1 || claimedScore > 5_000_000) {
    emitLog('warn', { category: 'protocol', event: 'invalid_score', status: 400, runId, client: clientTag, score: safeScalar(body.score) });
    return json({ proto: 2, error: 'invalid_score' }, 400);
  }
  if (!Number.isInteger(claimedDepth) || claimedDepth < 0 || claimedDepth > MAX_LEGACY_DEPTH) {
    emitLog('warn', { category: 'protocol', event: 'invalid_depth', status: 400, runId, client: clientTag, depth: safeScalar(body.depth) });
    return json({ proto: 2, error: 'invalid_depth' }, 400);
  }

  const endRaw = body.end;
  if (endRaw !== 'CRASH' && endRaw !== 'SUMMIT') {
    emitLog('warn', { category: 'protocol', event: 'invalid_end_kind', status: 400, runId, client: clientTag, end: safeScalar(body.end) });
    return json({ proto: 2, error: 'invalid_end_kind' }, 400);
  }
  const claimedEnd: ReplayEndKind = endRaw;

  const encRaw = body.enc;
  if (encRaw !== 'tt1' && encRaw !== 'tt1+deflate-raw') {
    emitLog('warn', { category: 'protocol', event: 'invalid_encoding', status: 400, runId, client: clientTag, enc: safeScalar(body.enc) });
    return json({ proto: 2, error: 'invalid_encoding' }, 400);
  }
  const enc: ReplayEncoding = encRaw;

  if (typeof body.inputs !== 'string' || body.inputs.length === 0) {
    emitLog('warn', { category: 'protocol', event: 'missing_inputs', status: 400, runId, client: clientTag });
    return json({ proto: 2, error: 'missing_inputs' }, 400);
  }
  const inputsB64 = body.inputs;

  const rawSubmittedName = cleanInitialsCharset(body.name);
  const displayName = sanitizeDisplayInitials(rawSubmittedName);

  const requestDigest = await computeRequestDigest({
    runId,
    name: rawSubmittedName,
    seed,
    simV,
    ticks,
    score: claimedScore,
    depth: claimedDepth,
    end: claimedEnd,
    enc,
    inputs: inputsB64,
  });

  let stage: 'idempotency' | 'cutoff' | 'decode' | 'duplicate' | 'verify' | 'commit' = 'idempotency';
  try {
    // 1. Fast idempotency check (0ms replay CPU), including owner recovery if an old run lacked a receipt
    const [existingReceiptRes, existingOwnedRunRes] = await db.batch([
      db.prepare('SELECT * FROM receipts WHERE run_id = ?').bind(runId),
      db.prepare('SELECT run_id, proof_digest, name, score, depth, created_at FROM runs WHERE run_id = ?').bind(runId),
    ]);

    const existingReceipt = (existingReceiptRes.results?.[0] as unknown as ReceiptRow | undefined) ?? null;
    if (existingReceipt) {
      if (existingReceipt.request_digest !== requestDigest) {
        recordAuditEvent(db, waitUntil, {
          category: 'anticheat',
          event: 'run_id_conflict',
          httpStatus: 409,
          runId,
          client: clientTag,
          seed,
          simV,
          ticks,
          enc,
          claimedScore,
          claimedDepth,
          claimedEnd,
          serverScore: existingReceipt.score,
          serverDepth: existingReceipt.depth,
          offlineDelayMs,
          detail: `existingDisp=${existingReceipt.disposition} sameName=${existingReceipt.name === displayName}${clockSkewTag}`,
        });
        return json({ proto: 2, error: 'run_id_conflict' }, 409);
      }
      if (isDelayedUpload) {
        recordAuditEvent(db, waitUntil, {
          category: 'offline',
          event: 'offline_retry_ack',
          httpStatus: 200,
          runId,
          client: clientTag,
          seed,
          simV,
          ticks,
          enc,
          claimedScore,
          claimedDepth,
          claimedEnd,
          serverScore: existingReceipt.score,
          serverDepth: existingReceipt.depth,
          offlineDelayMs,
          detail: `disposition=${existingReceipt.disposition} rank=${existingReceipt.rank ?? 'none'}${clockSkewTag}`,
        });
      }
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json(
        {
          proto: 2,
          global: true,
          variant: 'v3',
          boardRevision,
          scores,
          ack: formatReceiptAck(existingReceipt),
        },
        200,
      );
    }

    const existingOwnedRun = (existingOwnedRunRes.results?.[0] as unknown as {
      run_id: string;
      proof_digest: string | null;
      name: string;
      score: number;
      depth: number;
      created_at: number;
    } | undefined) ?? null;

    if (existingOwnedRun) {
      // Defense-in-depth recovery if a prior run row ever existed without a receipt
      const [rankRes, metaRes] = await db.batch([
        db.prepare(
          `SELECT COUNT(*) + 1 AS rank FROM runs
           WHERE ${statusClause}
             AND (score > ? OR (score = ? AND depth > ?) OR (score = ? AND depth = ? AND created_at < ?))`
        ).bind(
          existingOwnedRun.score,
          existingOwnedRun.score,
          existingOwnedRun.depth,
          existingOwnedRun.score,
          existingOwnedRun.depth,
          existingOwnedRun.created_at,
        ),
        db.prepare('SELECT revision FROM board_meta WHERE id = 1'),
      ]);
      const rank = ((rankRes.results?.[0] as unknown as { rank: number } | undefined)?.rank) ?? 1;
      const rev = ((metaRes.results?.[0] as unknown as { revision: number } | undefined)?.revision) ?? 1;
      const disp: ReceiptDisposition = rank <= MAX_ENTRIES ? 'ranked_at_commit' : 'verified_unranked';
      await db.prepare(
        `INSERT OR IGNORE INTO receipts
         (run_id, request_digest, proof_digest, canonical_run_id, disposition, score, depth, name, rank, board_revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        runId,
        requestDigest,
        existingOwnedRun.proof_digest,
        runId,
        disp,
        existingOwnedRun.score,
        existingOwnedRun.depth,
        existingOwnedRun.name,
        rank,
        rev,
        now,
      ).run();
      recordAuditEvent(db, waitUntil, {
        category: 'offline',
        event: 'owner_recovery',
        httpStatus: 200,
        runId,
        client: clientTag,
        seed,
        simV,
        ticks,
        enc,
        claimedScore,
        claimedDepth,
        claimedEnd,
        serverScore: existingOwnedRun.score,
        serverDepth: existingOwnedRun.depth,
        offlineDelayMs,
        detail: `backfilled_receipt disposition=${disp} rank=${rank}${clockSkewTag}`,
      });
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json(
        {
          proto: 2,
          global: true,
          variant: 'v3',
          boardRevision,
          scores,
          ack: {
            runId,
            requestDigest,
            proofDigest: existingOwnedRun.proof_digest,
            canonicalRunId: runId,
            disposition: disp,
            score: existingOwnedRun.score,
            depth: existingOwnedRun.depth,
            name: existingOwnedRun.name,
            rank,
            boardRevision,
          },
        },
        200,
      );
    }

    // 2. Fast stateless below-cutoff check against the SAME visible board predicate (0ms replay CPU, 0 D1 writes)
    stage = 'cutoff';
    const tenthVisible = await db
      .prepare(
        `SELECT score, depth
         FROM runs
         WHERE ${statusClause}
         ORDER BY score DESC, depth DESC, created_at ASC
         LIMIT 1 OFFSET ?`
      )
      .bind(MAX_ENTRIES - 1)
      .first<{ score: number; depth: number }>();

    if (
      tenthVisible &&
      (claimedScore < tenthVisible.score ||
        (claimedScore === tenthVisible.score && claimedDepth <= tenthVisible.depth))
    ) {
      if (isDelayedUpload) {
        recordAuditEvent(db, waitUntil, {
          category: 'offline',
          event: 'offline_below_cutoff',
          httpStatus: 200,
          runId,
          client: clientTag,
          seed,
          simV,
          ticks,
          enc,
          claimedScore,
          claimedDepth,
          claimedEnd,
          offlineDelayMs,
          detail: `cutoff=${tenthVisible.score}/${tenthVisible.depth}${clockSkewTag}`,
        });
      }
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json(
        {
          proto: 2,
          global: true,
          variant: 'v3',
          boardRevision,
          scores,
          ack: {
            runId,
            requestDigest,
            proofDigest: null,
            canonicalRunId: runId,
            disposition: 'below_cutoff' as ReceiptDisposition,
            score: claimedScore,
            depth: claimedDepth,
            name: displayName,
            rank: null,
            boardRevision,
          },
        },
        200,
      );
    }

    // 3. Decode & inflate canonical inputs with strict bounds
    // Never persist raw unvalidated inputsB64 on decode failure (could contain arbitrary text).
    stage = 'decode';
    const decodedRes = await decodeReplayFromWireDetailed(enc, inputsB64, ticks);
    if (!decodedRes.ok) {
      recordAuditEvent(db, waitUntil, {
        category: 'protocol',
        event: 'invalid_replay_payload',
        httpStatus: 422,
        runId,
        client: clientTag,
        seed,
        simV,
        ticks,
        enc,
        claimedScore,
        claimedDepth,
        claimedEnd,
        offlineDelayMs,
        detail: `decode_reason=${decodedRes.reason} inputsLen=${inputsB64.length}${clockSkewTag}`,
      });
      return json({ proto: 2, error: 'invalid_replay_payload', reason: decodedRes.reason }, 422);
    }
    const decoded = decodedRes.data;

    // 4. Canonical encoding-independent proof digest + fast stateless duplicate check (0ms replay CPU, 0 D1 writes)
    stage = 'duplicate';
    const proofDigest = await computeProofDigest(simV, seed, decoded);
    const existingByProof = await db
      .prepare('SELECT run_id, name, score, depth FROM runs WHERE proof_digest = ?')
      .bind(proofDigest)
      .first<{ run_id: string; name: string; score: number; depth: number }>();

    if (existingByProof && existingByProof.run_id !== runId) {
      recordAuditEvent(db, waitUntil, {
        category: 'anticheat',
        event: 'duplicate_of_verified',
        httpStatus: 200,
        runId,
        client: clientTag,
        seed,
        simV,
        ticks,
        enc,
        claimedScore,
        claimedDepth,
        claimedEnd,
        serverScore: existingByProof.score,
        serverDepth: existingByProof.depth,
        offlineDelayMs,
        detail: `canonical=${existingByProof.run_id.slice(0, 8)} sameName=${existingByProof.name === displayName}${clockSkewTag}`,
      });
      const { scores, boardRevision } = await queryTopBoard(db, verifiedOnly);
      return json(
        {
          proto: 2,
          global: true,
          variant: 'v3',
          boardRevision,
          scores,
          ack: {
            runId,
            requestDigest,
            proofDigest,
            canonicalRunId: existingByProof.run_id,
            disposition: 'duplicate_of_verified' as ReceiptDisposition,
            score: existingByProof.score,
            depth: existingByProof.depth,
            name: existingByProof.name,
            rank: null,
            boardRevision,
          },
        },
        200,
      );
    }

    // 5. Authoritative deterministic simulation replay
    stage = 'verify';
    const verification = await verifyReplayRun({
      seed,
      simV,
      ticks,
      claimedScore,
      claimedDepth,
      claimedEnd,
      decoded,
    });

    if (!verification.ok) {
      const scoreDelta =
        verification.serverScore !== undefined ? claimedScore - verification.serverScore : undefined;
      const depthDelta =
        verification.serverDepth !== undefined ? claimedDepth - verification.serverDepth : undefined;
      const deltaTag =
        scoreDelta !== undefined && depthDelta !== undefined
          ? ` dScore=${scoreDelta} dDepth=${depthDelta}`
          : '';
      recordAuditEvent(db, waitUntil, {
        category: 'anticheat',
        event: verification.code,
        httpStatus: 422,
        runId,
        client: clientTag,
        seed,
        simV,
        ticks,
        enc,
        claimedScore,
        claimedDepth,
        claimedEnd,
        serverScore: verification.serverScore ?? null,
        serverDepth: verification.serverDepth ?? null,
        serverEnd: verification.serverEnd ?? null,
        offlineDelayMs,
        detail: `${verification.message}${deltaTag} inputsLen=${inputsB64.length}${clockSkewTag}`,
        replayB64: inputsB64,
      });
      return json(
        {
          proto: 2,
          error: verification.code,
          message: verification.message,
          serverScore: verification.serverScore,
          serverDepth: verification.serverDepth,
          serverEnd: verification.serverEnd,
        },
        422,
      );
    }

    // 6. Single atomic D1 batch transaction:
    //    inserts run, conditionally archives top-10 replay & bumps board revision,
    //    records immutable owner receipt (with rank computed over the exact visible board),
    //    and reads back winner + receipt + standings + revision.
    stage = 'commit';
    const rankSubquery = (alias: string) =>
      `(SELECT COUNT(*) + 1 FROM runs r2 WHERE ${statusClause} AND (r2.score > ${alias}.score OR (r2.score = ${alias}.score AND r2.depth > ${alias}.depth) OR (r2.score = ${alias}.score AND r2.depth = ${alias}.depth AND r2.created_at < ${alias}.created_at)))`;

    const batchResults = await db.batch([
      // [0] Insert verified run (UNIQUE(proof_digest) guarantees single canonical winner)
      db.prepare(
        `INSERT OR IGNORE INTO runs
         (run_id, proof_digest, status, name, score, depth, seed, sim_v, ticks, end_kind, client, played_at, created_at)
         VALUES (?, ?, 'verified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        runId,
        verification.proofDigest,
        displayName,
        verification.score,
        verification.depth,
        verification.seed,
        simV,
        verification.ticks,
        verification.end,
        clientTag,
        playedAt,
        now,
      ),
      // [1] Archive replay blob only if this runId won and ranked in visible top 10
      db.prepare(
        `INSERT OR IGNORE INTO replays (run_id, enc, inputs_b64, created_at)
         SELECT r.run_id, ?, ?, ?
         FROM runs r
         WHERE r.run_id = ? AND r.proof_digest = ? AND ${rankSubquery('r')} <= ?`
      ).bind(enc, inputsB64, now, runId, verification.proofDigest, MAX_ENTRIES),
      // [2] Bump board revision only if this runId won, had no receipt yet, and ranked in visible top 10
      db.prepare(
        `UPDATE board_meta
         SET revision = revision + 1
         WHERE id = 1
           AND EXISTS (
             SELECT 1 FROM runs r
             WHERE r.run_id = ? AND r.proof_digest = ?
               AND NOT EXISTS (SELECT 1 FROM receipts rc WHERE rc.run_id = r.run_id)
               AND ${rankSubquery('r')} <= ?
           )`
      ).bind(runId, verification.proofDigest, MAX_ENTRIES),
      // [3] Insert immutable receipt for canonical owner run
      db.prepare(
        `INSERT OR IGNORE INTO receipts
         (run_id, request_digest, proof_digest, canonical_run_id, disposition, score, depth, name, rank, board_revision, created_at)
         SELECT
           r.run_id,
           ?,
           r.proof_digest,
           r.run_id,
           CASE WHEN ${rankSubquery('r')} <= ? THEN 'ranked_at_commit' ELSE 'verified_unranked' END,
           r.score,
           r.depth,
           r.name,
           ${rankSubquery('r')},
           (SELECT revision FROM board_meta WHERE id = 1),
           ?
         FROM runs r
         WHERE r.run_id = ? AND r.proof_digest = ?`
      ).bind(requestDigest, MAX_ENTRIES, now, runId, verification.proofDigest),
      // [4] Read canonical winner by proof_digest
      db.prepare('SELECT run_id, name, score, depth FROM runs WHERE proof_digest = ?').bind(verification.proofDigest),
      // [5] Read persisted owner receipt (if this runId won)
      db.prepare('SELECT * FROM receipts WHERE run_id = ?').bind(runId),
      // [6] Read visible top board
      db.prepare(
        `SELECT run_id, name, score, depth, seed, status, played_at, created_at
         FROM runs
         WHERE ${statusClause}
         ORDER BY score DESC, depth DESC, created_at ASC
         LIMIT ?`
      ).bind(MAX_ENTRIES),
      // [7] Read current board revision
      db.prepare('SELECT revision FROM board_meta WHERE id = 1'),
    ]);

    const winner = (batchResults[4]?.results?.[0] as unknown as {
      run_id: string;
      name: string;
      score: number;
      depth: number;
    } | undefined) ?? null;
    const finalReceipt = (batchResults[5]?.results?.[0] as unknown as ReceiptRow | undefined) ?? null;
    const topRows = ((batchResults[6]?.results ?? []) as unknown as RunRow[]).map(formatRunRow);
    const boardRevision =
      ((batchResults[7]?.results?.[0] as unknown as { revision: number } | undefined)?.revision) ?? 1;
    const scores = topRows.length > 0 ? topRows : DEFAULT_SCORES.map((s) => ({ ...s }));

    if (finalReceipt) {
      if (finalReceipt.request_digest !== requestDigest) {
        recordAuditEvent(db, waitUntil, {
          category: 'anticheat',
          event: 'run_id_conflict',
          httpStatus: 409,
          runId,
          client: clientTag,
          seed,
          simV,
          ticks,
          enc,
          claimedScore,
          claimedDepth,
          claimedEnd,
          serverScore: finalReceipt.score,
          serverDepth: finalReceipt.depth,
          offlineDelayMs,
          detail: `race_conflict existingDisp=${finalReceipt.disposition} sameName=${finalReceipt.name === displayName}${clockSkewTag}`,
        });
        return json({ proto: 2, error: 'run_id_conflict' }, 409);
      }
      if (isDelayedUpload) {
        // Committed run already persists played_at & created_at in `runs`, so console-only here (0 extra D1 writes)
        emitLog('log', {
          category: 'offline',
          event: 'offline_upload_committed',
          status: 201,
          runId,
          client: clientTag,
          seed,
          score: finalReceipt.score,
          depth: finalReceipt.depth,
          disposition: finalReceipt.disposition,
          rank: finalReceipt.rank,
          offlineDelayMs,
        });
      }
      return json(
        {
          proto: 2,
          global: true,
          variant: 'v3',
          boardRevision,
          scores,
          ack: formatReceiptAck(finalReceipt),
        },
        201,
      );
    }

    // Lost a concurrent identical-proof race -> return stateless duplicate_of_verified receipt
    recordAuditEvent(db, waitUntil, {
      category: 'anticheat',
      event: 'duplicate_of_verified',
      httpStatus: 200,
      runId,
      client: clientTag,
      seed,
      simV,
      ticks,
      enc,
      claimedScore,
      claimedDepth,
      claimedEnd,
      serverScore: winner?.score ?? verification.score,
      serverDepth: winner?.depth ?? verification.depth,
      offlineDelayMs,
      detail: `race canonical=${(winner?.run_id ?? runId).slice(0, 8)} sameName=${(winner?.name ?? displayName) === displayName}${clockSkewTag}`,
    });
    return json(
      {
        proto: 2,
        global: true,
        variant: 'v3',
        boardRevision,
        scores,
        ack: {
          runId,
          requestDigest,
          proofDigest: verification.proofDigest,
          canonicalRunId: winner?.run_id ?? runId,
          disposition: 'duplicate_of_verified' as ReceiptDisposition,
          score: winner?.score ?? verification.score,
          depth: winner?.depth ?? verification.depth,
          name: winner?.name ?? displayName,
          rank: null,
          boardRevision,
        },
      },
      200,
    );
  } catch (err) {
    const f = formatErrorDetail(err);
    recordAuditEvent(db, waitUntil, {
      category: 'crash',
      event: stage === 'verify' ? 'verify_failed' : 'write_failed',
      httpStatus: 500,
      runId,
      client: clientTag,
      seed,
      simV,
      ticks,
      enc,
      claimedScore,
      claimedDepth,
      claimedEnd,
      offlineDelayMs,
      detail: `stage=${stage} ${f.crashDetail}`,
    });
    return json({ proto: 2, error: 'write_failed' }, 500);
  }
  } catch (err) {
    const f = formatErrorDetail(err);
    recordAuditEvent(db, waitUntil, {
      category: 'crash',
      event: 'unhandled_exception',
      httpStatus: 500,
      detail: f.crashDetail,
    });
    return json({ proto: 2, error: 'internal_error' }, 500);
  }
};
