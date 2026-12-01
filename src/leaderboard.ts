import type { HighScoreEntry } from './types.ts';

const HS_KEY = 'terrapin_tunnel_highscores_v2';
const API_URL = '/api/scores';

const DEFAULT_SCORES: HighScoreEntry[] = [
  { name: 'TER', score: 4200, depth: 820, seed: 'TERRAPIN-01' },
  { name: 'SHL', score: 2600, depth: 540, seed: 'TERRAPIN-01' },
  { name: 'ARC', score: 1500, depth: 340, seed: 'TERRAPIN-01' },
  { name: 'CRT', score: 850,  depth: 210, seed: 'TERRAPIN-01' },
  { name: 'BOT', score: 400,  depth: 110, seed: 'TERRAPIN-01' },
];

function sanitizeEntries(raw: unknown[]): HighScoreEntry[] {
  const out: HighScoreEntry[] = [];
  for (let i = 0; i < raw.length && out.length < 5; i++) {
    const item = raw[i] as Partial<HighScoreEntry> | null;
    if (!item || typeof item !== 'object') continue;
    const score = Number(item.score);
    if (!Number.isFinite(score) || score < 0) continue;
    const rawName = typeof item.name === 'string' ? item.name : 'AAA';
    out.push({
      name: rawName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA',
      score: Math.floor(score),
      depth: Math.max(0, Math.floor(Number(item.depth) || 0)),
      seed: typeof item.seed === 'string' ? item.seed : 'TERRAPIN-01',
    });
  }
  return out;
}

export function loadLocalHighScores(): HighScoreEntry[] {
  try {
    const raw = localStorage.getItem(HS_KEY);
    if (!raw) return DEFAULT_SCORES.map((s) => ({ ...s }));
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      const clean = sanitizeEntries(parsed);
      if (clean.length > 0) return clean;
    }
  } catch {
    // ignore storage failures
  }
  return DEFAULT_SCORES.map((s) => ({ ...s }));
}

export function saveLocalHighScores(list: HighScoreEntry[]): void {
  try {
    localStorage.setItem(HS_KEY, JSON.stringify(list.slice(0, 5)));
  } catch {
    // ignore storage failures
  }
}

export async function fetchGlobalScores(): Promise<{ scores: HighScoreEntry[]; global: boolean } | null> {
  if (!window.location.protocol.startsWith('http')) return null;
  try {
    const res = await fetch(API_URL, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = (await res.json()) as { scores?: HighScoreEntry[]; global?: boolean };
    if (Array.isArray(data.scores) && data.scores.length > 0) {
      const scores = sanitizeEntries(data.scores);
      if (scores.length === 0) return null;
      const isGlobal = Boolean(data.global);
      // Never overwrite local scores with server defaults when KV is unbound
      if (isGlobal) saveLocalHighScores(scores);
      return { scores, global: isGlobal };
    }
  } catch {
    // offline or local static server
  }
  return null;
}

export async function postGlobalScore(
  entry: HighScoreEntry,
): Promise<{ scores: HighScoreEntry[]; global: boolean } | null> {
  if (!window.location.protocol.startsWith('http')) return null;
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { scores?: HighScoreEntry[]; global?: boolean };
    if (Array.isArray(data.scores) && data.scores.length > 0) {
      const scores = sanitizeEntries(data.scores);
      if (scores.length === 0) return null;
      const isGlobal = Boolean(data.global);
      if (isGlobal) saveLocalHighScores(scores);
      return { scores, global: isGlobal };
    }
  } catch {
    // ignore network failure; local score already persisted
  }
  return null;
}
