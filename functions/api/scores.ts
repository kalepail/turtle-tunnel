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
  return raw
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && typeof (e as Record<string, unknown>).score === 'number' && Number.isFinite((e as Record<string, unknown>).score)))
    .map((e) => ({
      name: String(e.name || 'AAA')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 3)
        .padEnd(3, 'A'),
      score: Math.max(0, Math.min(9999999, Math.floor(Number(e.score)))),
      depth: Math.max(0, Math.min(999999, Math.floor(Number(e.depth) || 0))),
      seed: cleanSeed(e.seed),
    }))
    .sort((a, b) => b.score - a.score || b.depth - a.depth)
    .slice(0, MAX_ENTRIES);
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
  const score = Math.floor(Number(body?.score));
  const depth = Math.floor(Number(body?.depth) || 0);
  const seed = cleanSeed(body?.seed);

  if (!Number.isFinite(score) || score < 1 || score > 9999999) {
    return json({ error: 'invalid_score' }, 400);
  }
  if (!Number.isFinite(depth) || depth < 0 || depth > 999999) {
    return json({ error: 'invalid_depth' }, 400);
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
