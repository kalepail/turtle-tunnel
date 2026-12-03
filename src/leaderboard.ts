// =============================================================================
// TERRAPIN TUNNEL — DURABLE OFFLINE QUEUE, VERIFIED SYNC & LEADERBOARD CLIENT
// =============================================================================

import type { HighScoreEntry } from './types.ts';
import {
  computeRequestDigest,
  encodeReplayForWire,
  encodeReplayTT1,
  bytesToBase64,
  type CanonicalTickArrays,
  type ReplayEncoding,
  type ReplayEndKind,
} from './replay.ts';
import { normalizeSeedLabel } from './game-core.ts';

const HS_KEY = 'terrapin_tunnel_highscores_v2';
const GLOBAL_META_KEY = 'tt.global_meta.v1';
const PB_KEY = 'tt.pb.v1';
const PENDING_PREFIX = 'tt.pending.v1.';
const SYNC_LEASE_KEY = 'tt.sync_lease.v1';
const API_URL = '/api/scores';

const MAX_PENDING_ENTRIES = 16;
const MAX_PENDING_CHARS = 800_000;
const MAX_REJECTED_ENTRIES = 5;
const BACKOFF_SCHEDULE_MS = [5_000, 15_000, 60_000, 300_000];
const LEASE_TTL_MS = 25_000;

export type ReceiptDisposition =
  | 'ranked_at_commit'
  | 'verified_unranked'
  | 'duplicate_of_verified'
  | 'below_cutoff';

export interface ServerReceiptAck {
  runId: string;
  requestDigest: string;
  proofDigest: string | null;
  canonicalRunId: string;
  disposition: ReceiptDisposition;
  score: number;
  depth: number;
  name: string;
  rank: number | null;
  boardRevision: number;
}

export type PendingRunState = 'awaiting_initials' | 'queued' | 'rejected';

export interface PendingRunRecord {
  q: 1;
  runId: string;
  state: PendingRunState;
  name: string;
  seed: string;
  simV: number;
  ticks: number;
  score: number;
  depth: number;
  end: ReplayEndKind;
  enc: ReplayEncoding;
  inputs: string;
  requestDigest: string;
  client: string;
  playedAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  lastVerifier?: string;
}

export interface PersonalBestRecord {
  name: string;
  score: number;
  depth: number;
  seed: string;
  playedAt: number;
  runId?: string;
}

export interface GlobalCacheMeta {
  boardRevision: number;
  fetchedAt: number;
  verifier?: string;
}

export interface SyncAckEvent {
  entry: PendingRunRecord;
  ack: ServerReceiptAck;
  scores: HighScoreEntry[];
  boardRevision: number;
}

export interface SyncDiagnosticEvent {
  kind: 'acked' | 'rejected' | 'retry' | 'missing_receipt' | 'storage_error';
  runId: string;
  score: number;
  depth: number;
  seed: string;
  attempts: number;
  offlineDelayMs: number;
  status?: number;
  error: string;
  detail?: string;
}

const DEFAULT_SCORES: HighScoreEntry[] = [
  { name: 'TER', score: 4200, depth: 820, seed: 'TERRAPIN-01' },
  { name: 'SHL', score: 2600, depth: 540, seed: 'TERRAPIN-01' },
  { name: 'ARC', score: 1500, depth: 340, seed: 'TERRAPIN-01' },
  { name: 'CRT', score: 850, depth: 210, seed: 'TERRAPIN-01' },
  { name: 'BOT', score: 400, depth: 110, seed: 'TERRAPIN-01' },
];

const TERMINAL_DISPOSITIONS: ReadonlySet<string> = new Set<string>([
  'ranked_at_commit',
  'verified_unranked',
  'duplicate_of_verified',
  'below_cutoff',
]);

function sanitizeEntries(raw: unknown[], limit = 10): HighScoreEntry[] {
  const out: HighScoreEntry[] = [];
  for (let i = 0; i < raw.length && out.length < limit; i++) {
    const item = raw[i] as Partial<HighScoreEntry> | null;
    if (!item || typeof item !== 'object') continue;
    const score = Number(item.score);
    if (!Number.isFinite(score) || score < 0) continue;
    const rawName = typeof item.name === 'string' ? item.name : 'AAA';
    const entry: HighScoreEntry = {
      name: rawName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA',
      score: Math.floor(score),
      depth: Math.max(0, Math.floor(Number(item.depth) || 0)),
      seed: typeof item.seed === 'string' ? normalizeSeedLabel(item.seed) : 'TERRAPIN-01',
    };
    if (typeof item.ts === 'number' && Number.isFinite(item.ts) && item.ts > 0) {
      entry.ts = Math.floor(item.ts);
    }
    if (typeof item.verified === 'boolean') entry.verified = item.verified;
    if (typeof item.rid === 'string' && item.rid.length > 0) entry.rid = item.rid.slice(0, 8);
    out.push(entry);
  }
  return out;
}

export function loadLocalHighScores(): HighScoreEntry[] {
  try {
    const raw = localStorage.getItem(HS_KEY);
    if (!raw) return DEFAULT_SCORES.map((s) => ({ ...s }));
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const clean = sanitizeEntries(parsed, 10);
      if (clean.length > 0) return clean;
    }
  } catch {
    // ignore storage read failures
  }
  return DEFAULT_SCORES.map((s) => ({ ...s }));
}

export function saveLocalHighScores(list: HighScoreEntry[]): void {
  try {
    localStorage.setItem(HS_KEY, JSON.stringify(list.slice(0, 10)));
  } catch {
    // ignore cache write failures
  }
}

export function loadGlobalCacheMeta(): GlobalCacheMeta {
  try {
    const raw = localStorage.getItem(GLOBAL_META_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GlobalCacheMeta>;
      return {
        boardRevision: typeof parsed.boardRevision === 'number' && Number.isFinite(parsed.boardRevision) ? parsed.boardRevision : 0,
        fetchedAt: typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt) ? parsed.fetchedAt : 0,
        verifier: typeof parsed.verifier === 'string' ? parsed.verifier : undefined,
      };
    }
  } catch {
    // ignore
  }
  return { boardRevision: 0, fetchedAt: 0 };
}

export function saveGlobalCacheMeta(meta: GlobalCacheMeta): void {
  try {
    localStorage.setItem(GLOBAL_META_KEY, JSON.stringify(meta));
  } catch {
    // ignore
  }
}

export function loadPersonalBest(): PersonalBestRecord | null {
  try {
    const raw = localStorage.getItem(PB_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<PersonalBestRecord>;
    if (!p || typeof p.score !== 'number' || !Number.isFinite(p.score) || p.score <= 0) return null;
    return {
      name: (typeof p.name === 'string' ? p.name : 'AAA').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA',
      score: Math.floor(p.score),
      depth: Math.max(0, Math.floor(Number(p.depth) || 0)),
      seed: typeof p.seed === 'string' ? normalizeSeedLabel(p.seed) : 'TERRAPIN-01',
      playedAt: typeof p.playedAt === 'number' && Number.isFinite(p.playedAt) ? Math.floor(p.playedAt) : Date.now(),
      runId: typeof p.runId === 'string' ? p.runId : undefined,
    };
  } catch {
    return null;
  }
}

export function updatePersonalBest(candidate: PersonalBestRecord): PersonalBestRecord {
  const existing = loadPersonalBest();
  const isBetter =
    !existing ||
    candidate.score > existing.score ||
    (candidate.score === existing.score && candidate.depth > existing.depth);
  const chosen = isBetter ? candidate : existing;
  if (isBetter) {
    try {
      localStorage.setItem(PB_KEY, JSON.stringify(chosen));
    } catch {
      // ignore
    }
  }
  return chosen;
}

// =============================================================================
// PER-KEY DURABLE PENDING RUN QUEUE (tt.pending.v1.<runId>)
// =============================================================================

function pendingKey(runId: string): string {
  return `${PENDING_PREFIX}${runId}`;
}

export function listPendingRuns(): PendingRunRecord[] {
  const out: PendingRunRecord[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(PENDING_PREFIX)) continue;
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        const p = JSON.parse(raw) as Partial<PendingRunRecord>;
        if (
          p &&
          p.q === 1 &&
          typeof p.runId === 'string' &&
          typeof p.inputs === 'string' &&
          typeof p.score === 'number' &&
          (p.state === 'awaiting_initials' || p.state === 'queued' || p.state === 'rejected')
        ) {
          out.push(p as PendingRunRecord);
        }
      } catch {
        // skip corrupted key
      }
    }
  } catch {
    // storage unavailable
  }
  out.sort((a, b) => b.score - a.score || b.depth - a.depth || a.playedAt - b.playedAt);
  return out;
}

export function getPendingRun(runId: string): PendingRunRecord | null {
  try {
    const raw = localStorage.getItem(pendingKey(runId));
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<PendingRunRecord>;
    if (p && p.q === 1 && p.runId === runId) return p as PendingRunRecord;
  } catch {
    // ignore
  }
  return null;
}

export function deletePendingRun(runId: string): void {
  try {
    localStorage.removeItem(pendingKey(runId));
  } catch {
    // ignore
  }
}

let storagePersistRequested = false;
function requestPersistentStorageOnce(): void {
  if (storagePersistRequested) return;
  storagePersistRequested = true;
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      void navigator.storage.persist().catch(() => {});
    }
  } catch {
    // ignore
  }
}

function planPendingEvictions(
  newRecord: PendingRunRecord,
  serializedLen: number,
): { fits: boolean; toEvict: string[] } {
  const all = listPendingRuns().filter((r) => r.runId !== newRecord.runId);
  const evictSet = new Set<string>();

  // 1. Trim rejected entries beyond MAX_REJECTED_ENTRIES (oldest playedAt first)
  const rejected = all.filter((r) => r.state === 'rejected').sort((a, b) => a.playedAt - b.playedAt);
  if (rejected.length > MAX_REJECTED_ENTRIES) {
    for (const drop of rejected.slice(0, rejected.length - MAX_REJECTED_ENTRIES)) {
      evictSet.add(drop.runId);
    }
  }

  const remaining = all.filter((r) => !evictSet.has(r.runId));
  const lengths = new Map<string, number>();
  let totalChars = serializedLen;
  for (const r of remaining) {
    const len = localStorage.getItem(pendingKey(r.runId))?.length ?? 0;
    lengths.set(r.runId, len);
    totalChars += len;
  }

  let count = remaining.length;
  if (count >= MAX_PENDING_ENTRIES || totalChars > MAX_PENDING_CHARS) {
    // Never evict a higher-scoring unacknowledged run to make room for a lower-scoring run.
    const evictable = remaining
      .filter(
        (r) =>
          r.state === 'rejected' ||
          r.score < newRecord.score ||
          (r.score === newRecord.score && r.depth < newRecord.depth),
      )
      .sort((a, b) => {
        if (a.state === 'rejected' && b.state !== 'rejected') return -1;
        if (b.state === 'rejected' && a.state !== 'rejected') return 1;
        return a.score - b.score || a.depth - b.depth;
      });

    for (const cand of evictable) {
      if (count < MAX_PENDING_ENTRIES && totalChars <= MAX_PENDING_CHARS) break;
      evictSet.add(cand.runId);
      totalChars -= lengths.get(cand.runId) ?? 0;
      count--;
    }
  }

  return {
    fits: count < MAX_PENDING_ENTRIES && totalChars <= MAX_PENDING_CHARS,
    toEvict: Array.from(evictSet),
  };
}

export function savePendingRun(record: PendingRunRecord): { ok: boolean; error?: string } {
  requestPersistentStorageOnce();
  let serialized: string;
  try {
    serialized = JSON.stringify(record);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'serialize_failed' };
  }

  const plan = planPendingEvictions(record, serialized.length);
  if (!plan.fits) {
    return { ok: false, error: 'queue_budget_full' };
  }

  // Snapshot any evicted keys so we can restore them if setItem throws QuotaExceededError
  const backups: Array<[string, string]> = [];
  for (const id of plan.toEvict) {
    const k = pendingKey(id);
    const val = localStorage.getItem(k);
    if (val !== null) backups.push([k, val]);
  }

  try {
    for (const [k] of backups) localStorage.removeItem(k);
    localStorage.setItem(pendingKey(record.runId), serialized);
    return { ok: true };
  } catch (err) {
    // Try once more by also temporarily removing any remaining rejected runs
    const extraBackups: Array<[string, string]> = [];
    try {
      const rejected = listPendingRuns()
        .filter((r) => r.state === 'rejected' && r.runId !== record.runId)
        .sort((a, b) => a.playedAt - b.playedAt);
      for (const r of rejected) {
        const k = pendingKey(r.runId);
        const val = localStorage.getItem(k);
        if (val !== null) {
          extraBackups.push([k, val]);
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(pendingKey(record.runId), serialized);
      return { ok: true };
    } catch {
      // Restore all backed-up entries so a failed write never destroys existing runs
      for (const [k, val] of [...extraBackups, ...backups]) {
        try { localStorage.setItem(k, val); } catch { /* best-effort restore */ }
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'storage_write_failed',
      };
    }
  }
}

/**
 * Synchronously persists a completed run at the exact terminal transition
 * (CRASHING / FREE_SKY) before the initials prompt or victory delay.
 * Uses synchronous raw tt1 encoding so closing the tab immediately loses nothing.
 */
export function persistCompletedRunSync(params: {
  runId: string;
  seed: string;
  simV: number;
  score: number;
  depth: number;
  end: ReplayEndKind;
  snapshot: CanonicalTickArrays;
  defaultName: string;
  client: string;
}): { ok: boolean; record?: PendingRunRecord; error?: string } {
  const raw = encodeReplayTT1(params.snapshot);
  const inputsB64 = bytesToBase64(raw);
  const record: PendingRunRecord = {
    q: 1,
    runId: params.runId,
    state: 'awaiting_initials',
    name: params.defaultName,
    seed: normalizeSeedLabel(params.seed),
    simV: params.simV,
    ticks: params.snapshot.ticks,
    score: Math.floor(params.score),
    depth: Math.floor(params.depth),
    end: params.end,
    enc: 'tt1',
    inputs: inputsB64,
    requestDigest: '',
    client: params.client,
    playedAt: Date.now(),
    attempts: 0,
    nextAttemptAt: 0,
  };
  const res = savePendingRun(record);
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, record };
}

/**
 * Freezes initials, compresses the replay (if CompressionStream available), computes the
 * immutable requestDigest, and transitions the pending run to 'queued' for guaranteed sync.
 */
export async function finalizePendingRunForUpload(
  runId: string,
  initials: string,
  rawSnapshot?: CanonicalTickArrays | null,
): Promise<{ ok: boolean; record?: PendingRunRecord; error?: string }> {
  const existing = getPendingRun(runId);
  if (!existing) return { ok: false, error: 'missing_pending_run' };
  if (existing.state !== 'awaiting_initials') {
    return { ok: false, error: 'already_finalized' };
  }

  const cleanName = initials.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA';
  let enc: ReplayEncoding = existing.enc;
  let inputs = existing.inputs;

  if (rawSnapshot && existing.enc === 'tt1') {
    const wire = await encodeReplayForWire(rawSnapshot);
    enc = wire.enc;
    inputs = wire.inputs;
  }

  const requestDigest = await computeRequestDigest({
    runId: existing.runId,
    name: cleanName,
    seed: existing.seed,
    simV: existing.simV,
    ticks: existing.ticks,
    score: existing.score,
    depth: existing.depth,
    end: existing.end,
    enc,
    inputs,
  });

  const finalized: PendingRunRecord = {
    ...existing,
    state: 'queued',
    name: cleanName,
    enc,
    inputs,
    requestDigest,
    nextAttemptAt: 0,
  };

  updatePersonalBest({
    name: cleanName,
    score: finalized.score,
    depth: finalized.depth,
    seed: finalized.seed,
    playedAt: finalized.playedAt,
    runId: finalized.runId,
  });

  const saved = savePendingRun(finalized);
  if (!saved.ok) return { ok: false, error: saved.error };
  return { ok: true, record: finalized };
}

/**
 * Pure display merge of cached global standings + locally queued unsynced runs.
 * Deduplicates by 8-char rid prefix and keeps top 5 for the CRT display.
 */
export function mergeLeaderboardDisplay(
  globalScores: HighScoreEntry[],
  pendingRuns: PendingRunRecord[],
): HighScoreEntry[] {
  const seenRids = new Set<string>();
  const combined: HighScoreEntry[] = [];

  for (const s of globalScores) {
    if (s.rid) seenRids.add(s.rid);
    combined.push({ ...s, pending: false });
  }

  for (const p of pendingRuns) {
    if (p.state !== 'queued') continue;
    const rid = p.runId.slice(0, 8);
    if (seenRids.has(rid)) continue;
    seenRids.add(rid);
    combined.push({
      name: p.name,
      score: p.score,
      depth: p.depth,
      seed: p.seed,
      ts: p.playedAt,
      pending: true,
      rid,
    });
  }

  combined.sort((a, b) => b.score - a.score || b.depth - a.depth);
  return combined.slice(0, 5);
}

// =============================================================================
// REMOTE API & GUARANTEED-SAFE RECEIPT SYNC ENGINE
// =============================================================================

function requeueRejectedIfVerifierUpdated(serverVerifier: string | null): void {
  if (!serverVerifier) return;
  const meta = loadGlobalCacheMeta();
  if (meta.verifier === serverVerifier) return;
  saveGlobalCacheMeta({ ...meta, verifier: serverVerifier });
  const rejected = listPendingRuns().filter(
    (r) => r.state === 'rejected' && r.lastVerifier !== serverVerifier && r.requestDigest.length > 0,
  );
  if (rejected.length > 0) {
    console.info('[tt-sync] verifier updated; requeuing rejected runs', {
      verifier: serverVerifier,
      count: rejected.length,
    });
  }
  for (const r of rejected) {
    savePendingRun({
      ...r,
      state: 'queued',
      attempts: 0,
      nextAttemptAt: 0,
      lastVerifier: serverVerifier,
    });
  }
}

export async function fetchGlobalScores(): Promise<{
  scores: HighScoreEntry[];
  global: boolean;
  boardRevision: number;
} | null> {
  if (!window.location.protocol.startsWith('http')) return null;
  try {
    const res = await fetch(API_URL, { cache: 'no-store' });
    const verifier = res.headers.get('X-TT-Verifier');
    if (verifier) requeueRejectedIfVerifierUpdated(verifier);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      scores?: unknown[];
      global?: boolean;
      boardRevision?: number;
    };
    if (Array.isArray(data.scores) && data.scores.length > 0) {
      const scores = sanitizeEntries(data.scores, 10);
      if (scores.length === 0) return null;
      const boardRevision =
        typeof data.boardRevision === 'number' && Number.isFinite(data.boardRevision)
          ? data.boardRevision
          : 0;
      return { scores, global: Boolean(data.global), boardRevision };
    }
  } catch {
    // offline or local static server
  }
  return null;
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const sec = Number(headerVal);
  if (Number.isFinite(sec) && sec > 0) return Math.min(300_000, Math.floor(sec * 1000));
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(300_000, delta);
  }
  return null;
}

function computeNextBackoffMs(attempts: number, retryAfterMs: number | null): number {
  const idx = Math.min(Math.max(0, attempts - 1), BACKOFF_SCHEDULE_MS.length - 1);
  const base = BACKOFF_SCHEDULE_MS[idx];
  const jitter = base * (0.8 + Math.random() * 0.4);
  return retryAfterMs !== null ? Math.max(retryAfterMs, Math.floor(jitter)) : Math.floor(jitter);
}

function isMatchingFinalReceipt(
  data: unknown,
  entry: PendingRunRecord,
): { ack: ServerReceiptAck; scores: HighScoreEntry[]; boardRevision: number } | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (obj.proto !== 2 || obj.global !== true) return null;
  const ack = obj.ack as Partial<ServerReceiptAck> | undefined;
  if (!ack || typeof ack !== 'object') return null;
  if (ack.runId !== entry.runId) return null;
  if (ack.requestDigest !== entry.requestDigest) return null;
  if (typeof ack.disposition !== 'string' || !TERMINAL_DISPOSITIONS.has(ack.disposition)) {
    return null;
  }
  const scores = Array.isArray(obj.scores) ? sanitizeEntries(obj.scores, 10) : [];
  const boardRevision =
    typeof obj.boardRevision === 'number' && Number.isFinite(obj.boardRevision)
      ? obj.boardRevision
      : typeof ack.boardRevision === 'number'
        ? ack.boardRevision
        : 0;
  return {
    ack: {
      runId: ack.runId,
      requestDigest: ack.requestDigest,
      proofDigest: typeof ack.proofDigest === 'string' ? ack.proofDigest : null,
      canonicalRunId: typeof ack.canonicalRunId === 'string' ? ack.canonicalRunId : entry.runId,
      disposition: ack.disposition as ReceiptDisposition,
      score: typeof ack.score === 'number' ? Math.floor(ack.score) : entry.score,
      depth: typeof ack.depth === 'number' ? Math.floor(ack.depth) : entry.depth,
      name: typeof ack.name === 'string' ? ack.name : entry.name,
      rank: typeof ack.rank === 'number' ? ack.rank : null,
      boardRevision,
    },
    scores,
    boardRevision,
  };
}

let inProcessSyncPromise: Promise<void> | null = null;

function acquireFallbackLease(ownerId: string): boolean {
  const now = Date.now();
  try {
    const raw = localStorage.getItem(SYNC_LEASE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { owner?: string; exp?: number };
      if (parsed.owner && parsed.owner !== ownerId && typeof parsed.exp === 'number' && parsed.exp > now) {
        return false;
      }
    }
    localStorage.setItem(SYNC_LEASE_KEY, JSON.stringify({ owner: ownerId, exp: now + LEASE_TTL_MS }));
    return true;
  } catch {
    return true;
  }
}

function releaseFallbackLease(ownerId: string): void {
  try {
    const raw = localStorage.getItem(SYNC_LEASE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { owner?: string };
    if (parsed.owner === ownerId) {
      localStorage.removeItem(SYNC_LEASE_KEY);
    }
  } catch {
    // ignore
  }
}

async function runSingleFlightSync(
  onAck?: (ev: SyncAckEvent) => void,
  onQueueChanged?: () => void,
  forceRetryDue = false,
  onDiagnostic?: (ev: SyncDiagnosticEvent) => void,
): Promise<void> {
  if (!window.location.protocol.startsWith('http')) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

  const now = Date.now();
  const candidates = listPendingRuns().filter(
    (r) =>
      r.state === 'queued' &&
      r.requestDigest.length > 0 &&
      (forceRetryDue || r.nextAttemptAt <= now),
  );
  if (candidates.length === 0) return;

  for (const entry of candidates) {
    // Re-read fresh copy in case another tab already flushed it
    const current = getPendingRun(entry.runId);
    if (!current || current.state !== 'queued') continue;

    const payload = JSON.stringify({
      v: 2,
      runId: current.runId,
      name: current.name,
      seed: current.seed,
      simV: current.simV,
      ticks: current.ticks,
      score: current.score,
      depth: current.depth,
      end: current.end,
      enc: current.enc,
      inputs: current.inputs,
      client: current.client,
      playedAt: current.playedAt,
    });
    const offlineDelayMs = Math.max(0, Date.now() - current.playedAt);

    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        cache: 'no-store',
        keepalive: payload.length < 60_000,
      });

      const verifier = res.headers.get('X-TT-Verifier') ?? undefined;
      if (verifier) requeueRejectedIfVerifierUpdated(verifier);

      let data: unknown = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      // 1. GUARANTEED SAFE TO FLUSH: 200/201 + verified matching final receipt
      if (res.status === 200 || res.status === 201) {
        const matched = isMatchingFinalReceipt(data, current);
        if (matched) {
          // Commit order: (1) PB, (2) global cache, (3) flush pending key
          updatePersonalBest({
            name: matched.ack.name,
            score: matched.ack.score,
            depth: matched.ack.depth,
            seed: current.seed,
            playedAt: current.playedAt,
            runId: current.runId,
          });
          if (matched.scores.length > 0) {
            const meta = loadGlobalCacheMeta();
            if (matched.boardRevision === 0 || matched.boardRevision >= meta.boardRevision) {
              saveLocalHighScores(matched.scores);
              saveGlobalCacheMeta({
                boardRevision: Math.max(meta.boardRevision, matched.boardRevision),
                fetchedAt: Date.now(),
                verifier: verifier ?? meta.verifier,
              });
            }
          }
          deletePendingRun(current.runId);
          if (offlineDelayMs >= 60_000 || current.attempts > 0 || matched.ack.disposition === 'duplicate_of_verified') {
            onDiagnostic?.({
              kind: 'acked',
              runId: current.runId.slice(0, 8),
              score: matched.ack.score,
              depth: matched.ack.depth,
              seed: current.seed,
              attempts: current.attempts,
              offlineDelayMs,
              status: res.status,
              error: matched.ack.disposition,
              detail: matched.ack.rank !== null ? `rank=${matched.ack.rank}` : undefined,
            });
          }
          onAck?.({
            entry: current,
            ack: matched.ack,
            scores: matched.scores,
            boardRevision: matched.boardRevision,
          });
          onQueueChanged?.();
          continue;
        }
        // Bare 2xx without matching v2 receipt (e.g., captive portal or old server): MUST KEEP!
        const attempts = current.attempts + 1;
        savePendingRun({
          ...current,
          attempts,
          nextAttemptAt: Date.now() + computeNextBackoffMs(attempts, null),
          lastError: 'missing_receipt_ack',
        });
        console.warn('[tt-sync] missing v2 receipt ack; keeping run queued', {
          runId: current.runId.slice(0, 8),
          status: res.status,
          attempts,
          offlineDelayMs,
        });
        onDiagnostic?.({
          kind: 'missing_receipt',
          runId: current.runId.slice(0, 8),
          score: current.score,
          depth: current.depth,
          seed: current.seed,
          attempts,
          offlineDelayMs,
          status: res.status,
          error: 'missing_receipt_ack',
        });
        onQueueChanged?.();
        break;
      }

      // 2. Permanent protocol / replay rejection (400 / 409 / 413 / 422 from v2 server):
      // Preserve locally in 'rejected' state — NEVER silently delete.
      const protoV2Error =
        data && typeof data === 'object' && (data as Record<string, unknown>).proto === 2;
      if (
        protoV2Error &&
        (res.status === 400 || res.status === 409 || res.status === 413 || res.status === 422)
      ) {
        const obj = data as Record<string, unknown>;
        const errCode = String(obj.error ?? `http_${res.status}`);
        const srvScore = typeof obj.serverScore === 'number' ? obj.serverScore : undefined;
        const srvDepth = typeof obj.serverDepth === 'number' ? obj.serverDepth : undefined;
        const srvEnd = typeof obj.serverEnd === 'string' ? obj.serverEnd : undefined;
        const srvReason = typeof obj.reason === 'string' ? obj.reason : undefined;
        const srvMsg = typeof obj.message === 'string' ? obj.message : undefined;
        const detail =
          srvScore !== undefined
            ? `srv=${srvScore}/${srvDepth ?? '?'}/${srvEnd ?? '?'}`
            : (srvReason ?? srvMsg);
        const storedErr = detail ? `${errCode}(${detail})`.slice(0, 140) : errCode;
        const attempts = current.attempts + 1;
        const saved = savePendingRun({
          ...current,
          state: 'rejected',
          lastError: storedErr,
          lastVerifier: verifier,
          attempts,
        });
        if (!saved.ok) {
          onDiagnostic?.({
            kind: 'storage_error',
            runId: current.runId.slice(0, 8),
            score: current.score,
            depth: current.depth,
            seed: current.seed,
            attempts,
            offlineDelayMs,
            status: res.status,
            error: saved.error ?? 'save_rejected_failed',
          });
        }
        console.warn('[tt-sync] run permanently rejected by server', {
          runId: current.runId.slice(0, 8),
          status: res.status,
          error: errCode,
          detail,
          claimed: `${current.score}/${current.depth}/${current.end}`,
          seed: current.seed,
          ticks: current.ticks,
          attempts,
          offlineDelayMs,
          verifier,
        });
        onDiagnostic?.({
          kind: 'rejected',
          runId: current.runId.slice(0, 8),
          score: current.score,
          depth: current.depth,
          seed: current.seed,
          attempts,
          offlineDelayMs,
          status: res.status,
          error: errCode,
          detail,
        });
        onQueueChanged?.();
        continue;
      }

      // 3. Transient failure (408, 429, 5xx, 401/403/404, 3xx, etc.): keep & retry with backoff.
      const attempts = current.attempts + 1;
      const retryAfterMs = parseRetryAfterMs(res.headers.get('Retry-After'));
      const backoffMs = computeNextBackoffMs(attempts, retryAfterMs);
      savePendingRun({
        ...current,
        attempts,
        nextAttemptAt: Date.now() + backoffMs,
        lastError: `http_${res.status}`,
      });
      console.warn('[tt-sync] transient upload failure; retrying with backoff', {
        runId: current.runId.slice(0, 8),
        status: res.status,
        attempts,
        backoffMs,
        offlineDelayMs,
      });
      onDiagnostic?.({
        kind: 'retry',
        runId: current.runId.slice(0, 8),
        score: current.score,
        depth: current.depth,
        seed: current.seed,
        attempts,
        offlineDelayMs,
        status: res.status,
        error: `http_${res.status}`,
        detail: `backoffMs=${backoffMs}`,
      });
      onQueueChanged?.();
      break;
    } catch (err) {
      // Network error / offline / timeout: keep & retry with backoff; stop pass
      const attempts = current.attempts + 1;
      const backoffMs = computeNextBackoffMs(attempts, null);
      const errDetail = err instanceof Error ? err.message : 'network_error';
      savePendingRun({
        ...current,
        attempts,
        nextAttemptAt: Date.now() + backoffMs,
        lastError: 'network_error',
      });
      onDiagnostic?.({
        kind: 'retry',
        runId: current.runId.slice(0, 8),
        score: current.score,
        depth: current.depth,
        seed: current.seed,
        attempts,
        offlineDelayMs,
        error: 'network_error',
        detail: errDetail.slice(0, 120),
      });
      onQueueChanged?.();
      break;
    }
  }
}

export function syncPendingRuns(options?: {
  onAck?: (ev: SyncAckEvent) => void;
  onQueueChanged?: () => void;
  onDiagnostic?: (ev: SyncDiagnosticEvent) => void;
  forceRetryDue?: boolean;
}): Promise<void> {
  if (inProcessSyncPromise) return inProcessSyncPromise;

  const exec = async () => {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      await navigator.locks.request('tt-score-sync', { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        await runSingleFlightSync(
          options?.onAck,
          options?.onQueueChanged,
          options?.forceRetryDue,
          options?.onDiagnostic,
        );
      });
    } else {
      const ownerId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (!acquireFallbackLease(ownerId)) return;
      try {
        await runSingleFlightSync(
          options?.onAck,
          options?.onQueueChanged,
          options?.forceRetryDue,
          options?.onDiagnostic,
        );
      } finally {
        releaseFallbackLease(ownerId);
      }
    }
  };

  inProcessSyncPromise = exec().finally(() => {
    inProcessSyncPromise = null;
  });
  return inProcessSyncPromise;
}

export function nextPendingRetryDelayMs(): number | null {
  const queued = listPendingRuns().filter((r) => r.state === 'queued' && r.requestDigest.length > 0);
  if (queued.length === 0) return null;
  const now = Date.now();
  let minDue = Infinity;
  for (const r of queued) {
    if (r.nextAttemptAt < minDue) minDue = r.nextAttemptAt;
  }
  return Math.max(1_000, minDue - now);
}
