interface Env {
  LEADERBOARD?: KVNamespace;
}

interface ScoreEntry {
  name: string;
  score: number;
  depth: number;
  seed: string;
  ts?: number;
}

const KV_KEY = 'top_scores_v2';
const MAX_ENTRIES = 10;
const MAX_SCORE = 5000000;
const MAX_DEPTH = 10500;
const MAX_ZERO_DEPTH_SCORE = 25000;

const DEFAULT_SCORES: ScoreEntry[] = [
  { name: 'TER', score: 4200, depth: 820, seed: 'TERRAPIN-01' },
  { name: 'SHL', score: 2600, depth: 540, seed: 'TERRAPIN-01' },
  { name: 'ARC', score: 1500, depth: 340, seed: 'TERRAPIN-01' },
  { name: 'CRT', score: 850, depth: 210, seed: 'TERRAPIN-01' },
  { name: 'BOT', score: 400, depth: 110, seed: 'TERRAPIN-01' },
];

const CORS_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function cleanSeed(raw: unknown): string {
  const s = String(raw || 'TERRAPIN-01')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  return s || 'TERRAPIN-01';
}

function sanitizeList(raw: unknown): ScoreEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_SCORES.map((s) => ({ ...s }));
  }
  const cleaned = raw
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && typeof (e as Record<string, unknown>).score === 'number' && Number.isFinite((e as Record<string, unknown>).score)))
    .map((e): ScoreEntry => {
      const entry: ScoreEntry = {
        name: String(e.name || 'AAA')
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, '')
          .slice(0, 3)
          .padEnd(3, 'A'),
        score: Math.max(0, Math.min(MAX_SCORE, Math.floor(Number(e.score)))),
        depth: Math.max(0, Math.min(MAX_DEPTH, Math.floor(Number(e.depth) || 0))),
        seed: cleanSeed(e.seed),
      };
      if (typeof e.ts === 'number' && Number.isFinite(e.ts) && e.ts > 0) {
        entry.ts = Math.floor(e.ts);
      }
      return entry;
    })
    .sort((a, b) => b.score - a.score || b.depth - a.depth)
    .slice(0, MAX_ENTRIES);
  return cleaned.length > 0 ? cleaned : DEFAULT_SCORES.map((s) => ({ ...s }));
}

export const onRequestOptions: PagesFunction<Env> = async () => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
};

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  try {
    const stored = env.LEADERBOARD ? await env.LEADERBOARD.get(KV_KEY, 'json') : null;
    const scores = sanitizeList(stored);
    return json({ scores, global: Boolean(env.LEADERBOARD), variant: 'v3' });
  } catch {
    return json({ scores: DEFAULT_SCORES, global: false, variant: 'v3', error: 'read_failed' }, 500);
  }
};

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.LEADERBOARD) {
    return json({ error: 'leaderboard_unconfigured' }, 503);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const rawName = String(body?.name ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const name = (rawName || 'AAA').slice(0, 3).padEnd(3, 'A');
  const rawScore = Number(body?.score);
  const rawDepth = body?.depth === undefined || body?.depth === null || body?.depth === ''
    ? 0
    : Number(body.depth);
  const score = Math.floor(rawScore);
  const depth = Math.floor(rawDepth);
  const seed = cleanSeed(body?.seed);

  if (!Number.isFinite(rawScore) || score < 1 || score > MAX_SCORE) {
    return json({ error: 'invalid_score' }, 400);
  }
  if (!Number.isFinite(rawDepth) || depth < 0 || depth > MAX_DEPTH) {
    return json({ error: 'invalid_depth' }, 400);
  }
  if (depth === 0 && score > MAX_ZERO_DEPTH_SCORE) {
    return json({ error: 'implausible_score' }, 400);
  }

  try {
    const stored = await env.LEADERBOARD.get(KV_KEY, 'json');
    const current = sanitizeList(stored);
    current.push({ name, score, depth, seed, ts: Date.now() });
    current.sort((a, b) => b.score - a.score || b.depth - a.depth);
    const updated = current.slice(0, MAX_ENTRIES);
    await env.LEADERBOARD.put(KV_KEY, JSON.stringify(updated));
    return json({ scores: updated, global: true, variant: 'v3', accepted: true }, 201);
  } catch {
    return json({ error: 'write_failed' }, 500);
  }
};
