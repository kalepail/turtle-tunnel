import { SIM_VERSION, normalizeSeedLabel } from '../../src/game-core.ts';
import {
  MAX_REPLAY_TICKS,
  MAX_WIRE_BODY_BYTES,
  computeProofDigest,
  computeRequestDigest,
  decodeReplayFromWire,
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
const VERIFIER_BUILD = 'v2-sim2-20261202b';
const MAX_ENTRIES = 10;
const MAX_LEGACY_DEPTH = 3780;
const MAX_LEGACY_ZERO_DEPTH_SCORE = 25000;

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
  return (cleaned || FALLBACK_INITIALS).padEnd(3, 'A');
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
          } catch {
            kvReadOk = false;
            kvReadFailed = true;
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

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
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
  } catch {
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

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.LEADERBOARD_DB) {
    return json({ error: 'leaderboard_unconfigured' }, 503);
  }

  const rawText = await readBoundedText(request, MAX_WIRE_BODY_BYTES);
  if (rawText === null) {
    return json({ proto: 2, error: 'payload_too_large' }, 413);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return json({ proto: 2, error: 'invalid_json' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ proto: 2, error: 'invalid_json' }, 400);
  }

  try {
    await ensureSchemaAndMigrateKv(env);
  } catch {
    return json({ proto: 2, error: 'storage_init_failed' }, 500);
  }

  const db = env.LEADERBOARD_DB;
  const verifiedOnly = env.REQUIRE_VERIFIED_ONLY === 'true';
  const allowLegacyWrites = env.ALLOW_LEGACY_WRITES === 'true' && !verifiedOnly;
  const statusClause = visibleStatusClause(verifiedOnly);

  // =========================================================================
  // LEGACY PROTOCOL PATH (no `v` field — default-off for writes, keeps old clients readable)
  // =========================================================================
  if (body.v === undefined || body.v === null) {
    if (!allowLegacyWrites) {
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
    } catch {
      return json({ error: 'write_failed' }, 500);
    }
  }

  // =========================================================================
  // VERIFIED REPLAY PROTOCOL V2
  // =========================================================================
  if (body.v !== 2) {
    return json({ proto: 2, error: 'unsupported_protocol' }, 400);
  }

  const runId = body.runId;
  if (!isValidRunId(runId)) {
    return json({ proto: 2, error: 'invalid_run_id' }, 400);
  }

  const simV = Number(body.simV);
  if (!Number.isInteger(simV) || simV !== SIM_VERSION) {
    return json({ proto: 2, error: 'sim_unsupported', supportedSimV: SIM_VERSION }, 422);
  }

  const seed = normalizeSeedLabel(typeof body.seed === 'string' ? body.seed : '');
  if (!isVerifiedRankedSeed(seed)) {
    return json({ proto: 2, error: 'seed_not_ranked' }, 422);
  }

  const ticks = Number(body.ticks);
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > MAX_REPLAY_TICKS) {
    return json({ proto: 2, error: 'invalid_ticks' }, 400);
  }

  const claimedScore = Number(body.score);
  const claimedDepth = Number(body.depth);
  if (!Number.isInteger(claimedScore) || claimedScore < 1 || claimedScore > 5_000_000) {
    return json({ proto: 2, error: 'invalid_score' }, 400);
  }
  if (!Number.isInteger(claimedDepth) || claimedDepth < 0 || claimedDepth > MAX_LEGACY_DEPTH) {
    return json({ proto: 2, error: 'invalid_depth' }, 400);
  }

  const endRaw = body.end;
  if (endRaw !== 'CRASH' && endRaw !== 'SUMMIT') {
    return json({ proto: 2, error: 'invalid_end_kind' }, 400);
  }
  const claimedEnd: ReplayEndKind = endRaw;

  const encRaw = body.enc;
  if (encRaw !== 'tt1' && encRaw !== 'tt1+deflate-raw') {
    return json({ proto: 2, error: 'invalid_encoding' }, 400);
  }
  const enc: ReplayEncoding = encRaw;

  if (typeof body.inputs !== 'string' || body.inputs.length === 0) {
    return json({ proto: 2, error: 'missing_inputs' }, 400);
  }
  const inputsB64 = body.inputs;

  const rawSubmittedName = cleanInitialsCharset(body.name);
  const displayName = sanitizeDisplayInitials(rawSubmittedName);
  const clientTag = cleanClientTag(body.client);
  const now = Date.now();
  const playedAtRaw = Number(body.playedAt);
  const playedAt =
    Number.isFinite(playedAtRaw) && playedAtRaw > 0 && playedAtRaw <= now + 86_400_000
      ? Math.floor(playedAtRaw)
      : now;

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

  try {
    // 1. Fast idempotency check (0ms replay CPU), including owner recovery if an old run lacked a receipt
    const [existingReceiptRes, existingOwnedRunRes] = await db.batch([
      db.prepare('SELECT * FROM receipts WHERE run_id = ?').bind(runId),
      db.prepare('SELECT run_id, proof_digest, name, score, depth, created_at FROM runs WHERE run_id = ?').bind(runId),
    ]);

    const existingReceipt = (existingReceiptRes.results?.[0] as unknown as ReceiptRow | undefined) ?? null;
    if (existingReceipt) {
      if (existingReceipt.request_digest !== requestDigest) {
        return json({ proto: 2, error: 'run_id_conflict' }, 409);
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
    const decoded = await decodeReplayFromWire(enc, inputsB64, ticks);
    if (!decoded) {
      return json({ proto: 2, error: 'invalid_replay_payload' }, 422);
    }

    // 4. Canonical encoding-independent proof digest + fast stateless duplicate check (0ms replay CPU, 0 D1 writes)
    const proofDigest = await computeProofDigest(simV, seed, decoded);
    const existingByProof = await db
      .prepare('SELECT run_id, name, score, depth FROM runs WHERE proof_digest = ?')
      .bind(proofDigest)
      .first<{ run_id: string; name: string; score: number; depth: number }>();

    if (existingByProof && existingByProof.run_id !== runId) {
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
        return json({ proto: 2, error: 'run_id_conflict' }, 409);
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
  } catch {
    return json({ proto: 2, error: 'write_failed' }, 500);
  }
};
