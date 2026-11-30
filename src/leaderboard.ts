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

export function loadLocalHighScores(): HighScoreEntry[] {
  try {
    const raw = localStorage.getItem(HS_KEY);
    if (!raw) return DEFAULT_SCORES.map((s) => ({ ...s }));
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return (parsed as HighScoreEntry[]).slice(0, 5);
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
      const scores = data.scores.slice(0, 5);
      saveLocalHighScores(scores);
      return { scores, global: Boolean(data.global) };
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
      const scores = data.scores.slice(0, 5);
      saveLocalHighScores(scores);
      return { scores, global: Boolean(data.global) };
    }
  } catch {
    // ignore network failure; local score already persisted
  }
  return null;
}
