#!/usr/bin/env node
// =============================================================================
// TERRAPIN TUNNEL — OPERATIONAL & ANTI-CHEAT AUDIT LOG INSPECTOR
// Queries the existing Cloudflare D1 leaderboard database (`audit_events` +
// delayed `runs`) with bounded retention and no external logging SaaS.
//
// Usage:
//   npm run logs:audit                          # Last 7d retained samples
//   npm run logs:audit -- --days 30             # Custom lookback window
//   npm run logs:audit -- --local               # Query local wrangler D1
//   npm run logs:audit -- --replay 42           # Re-decode & verify a stored replay
//   npm run logs:audit -- --replay 42 --export /tmp/case42.json  # Export fixture for Swift parity
// =============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { SIM_VERSION } from '../src/game-core.ts';
import { decodeReplayFromWireDetailed, verifyReplayRun } from '../src/replay.ts';

const args = process.argv.slice(2);
const useLocal = args.includes('--local');
const dbName = getArgValue('--db') ?? 'terrapin-leaderboard-prod';
const days = Math.max(1, Math.min(90, Number(getArgValue('--days') ?? 7) || 7));
const replayIdArg = getArgValue('--replay');
const exportPath = getArgValue('--export');

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function runD1Json(sql) {
  const wranglerArgs = [
    'wrangler',
    'd1',
    'execute',
    dbName,
    useLocal ? '--local' : '--remote',
    '--json',
    '--command',
    sql,
  ];
  const raw = execFileSync('npx', wranglerArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(raw);
  return parsed.map((entry) => entry.results ?? []);
}

function fmtTime(ms) {
  if (!ms) return '-';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function fmtDelay(ms) {
  if (ms === null || ms === undefined) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

async function inspectSingleReplay(id) {
  const [rows] = runD1Json(
    `SELECT id, created_at, category, event, verifier, run_id, client, seed, sim_v, ticks, enc,
            claimed_score, claimed_depth, claimed_end, server_score, server_depth, server_end,
            offline_delay_ms, detail, replay_b64
     FROM audit_events WHERE id = ${id} LIMIT 1;`,
  );
  if (!rows || rows.length === 0) {
    console.error(`Audit event #${id} not found.`);
    process.exitCode = 1;
    return;
  }
  const row = rows[0];
  console.log(`\n=== AUDIT EVENT #${row.id} (${row.category}/${row.event}) ===`);
  console.log({
    at: fmtTime(row.created_at),
    storedVerifier: row.verifier,
    localSimV: SIM_VERSION,
    simVersionMatch: row.sim_v === SIM_VERSION,
    runId: row.run_id,
    client: row.client,
    seed: row.seed,
    simV: row.sim_v,
    ticks: row.ticks,
    enc: row.enc,
    claimed: `${row.claimed_score}/${row.claimed_depth}/${row.claimed_end}`,
    server: `${row.server_score ?? '-'}/${row.server_depth ?? '-'}/${row.server_end ?? '-'}`,
    offlineDelay: fmtDelay(row.offline_delay_ms),
    detail: row.detail,
    hasReplaySample: Boolean(row.replay_b64),
  });

  if (exportPath && row.replay_b64) {
    const fixture = {
      auditId: row.id,
      event: row.event,
      verifier: row.verifier,
      client: row.client,
      seed: row.seed,
      simV: row.sim_v,
      ticks: row.ticks,
      enc: row.enc,
      inputs: row.replay_b64,
      claimed: { score: row.claimed_score, depth: row.claimed_depth, end: row.claimed_end },
      server: { score: row.server_score, depth: row.server_depth, end: row.server_end },
    };
    fs.writeFileSync(exportPath, JSON.stringify(fixture, null, 2) + '\n');
    console.log(`\nExported replay fixture to ${exportPath}`);
  }

  if (!row.replay_b64) {
    console.log('\nNo replay_b64 sample stored for this row (pruned, >64 KiB, or non-replay event).');
    return;
  }

  if (row.sim_v !== SIM_VERSION) {
    console.warn(`\nWARNING: stored sim_v=${row.sim_v} != local SIM_VERSION=${SIM_VERSION}; local replay may differ from historical deploy.`);
  }

  console.log(`\nRe-decoding & replaying locally in TS (${row.replay_b64.length} b64 chars)...`);
  const decodedRes = await decodeReplayFromWireDetailed(row.enc, row.replay_b64, row.ticks);
  if (!decodedRes.ok) {
    console.log('Local decode failed:', decodedRes.reason);
    return;
  }
  const verification = await verifyReplayRun({
    seed: row.seed,
    simV: row.sim_v,
    ticks: row.ticks,
    claimedScore: row.claimed_score,
    claimedDepth: row.claimed_depth,
    claimedEnd: row.claimed_end,
    decoded: decodedRes.data,
  });
  console.log('Local TS verifyReplayRun result:', verification);
}

async function main() {
  if (replayIdArg !== null) {
    const id = Number(replayIdArg);
    if (!Number.isInteger(id) || id < 1) {
      console.error('Invalid --replay id');
      process.exitCode = 1;
      return;
    }
    await inspectSingleReplay(id);
    return;
  }

  const sinceMs = Date.now() - days * 86_400_000;
  const results = runD1Json(`
    SELECT category, event, COALESCE(client, '-') AS client, COUNT(*) AS retained_samples, MAX(created_at) AS last_at
      FROM audit_events
      WHERE created_at >= ${sinceMs}
      GROUP BY category, event, client
      ORDER BY category ASC, retained_samples DESC;

    SELECT id, created_at, event, http_status, client, run_id, detail
      FROM audit_events
      WHERE category = 'crash' AND created_at >= ${sinceMs}
      ORDER BY created_at DESC LIMIT 15;

    SELECT id, created_at, event, client, seed, ticks, claimed_score, server_score,
           claimed_depth, server_depth, claimed_end, server_end,
           offline_delay_ms, detail,
           CASE WHEN replay_b64 IS NOT NULL THEN 1 ELSE 0 END AS has_replay
      FROM audit_events
      WHERE category = 'anticheat' AND created_at >= ${sinceMs}
      ORDER BY created_at DESC LIMIT 20;

    SELECT id, created_at, event, client, seed, ticks, enc, offline_delay_ms, detail
      FROM audit_events
      WHERE category = 'protocol' AND created_at >= ${sinceMs}
      ORDER BY created_at DESC LIMIT 15;

    SELECT id, created_at, event, client, seed, claimed_score, offline_delay_ms, detail
      FROM audit_events
      WHERE category = 'offline' AND created_at >= ${sinceMs}
      ORDER BY created_at DESC LIMIT 15;

    SELECT substr(run_id, 1, 8) AS rid, score, depth, seed, client,
           (created_at - played_at) AS delay_ms, created_at
      FROM runs
      WHERE status = 'verified' AND created_at >= ${sinceMs} AND (created_at - played_at) >= 60000
      ORDER BY created_at DESC LIMIT 15;
  `);

  const [summary, crashes, anticheat, protocol, offlineAudit, delayedCommits] = results;

  console.log(`\nTerrapin Tunnel Audit Report — ${dbName} (${useLocal ? 'local' : 'remote'}) — last ${days}d`);
  console.log('Note: counts below are bounded retained samples (per-category rate-limited & pruned).');
  console.log('='.repeat(82));

  console.log('\n[1] RETAINED SAMPLE SUMMARY');
  if (!summary.length) {
    console.log('  (none)');
  } else {
    console.table(
      summary.map((r) => ({
        category: r.category,
        event: r.event,
        client: r.client,
        samples: r.retained_samples,
        last: fmtTime(r.last_at),
      })),
    );
  }

  console.log('\n[2] SERVER CRASHES / 5XX');
  if (!crashes.length) {
    console.log('  (none)');
  } else {
    console.table(
      crashes.map((r) => ({
        id: r.id,
        at: fmtTime(r.created_at),
        event: r.event,
        status: r.http_status,
        client: r.client ?? '-',
        rid: r.run_id ? r.run_id.slice(0, 8) : '-',
        detail: (r.detail ?? '').slice(0, 100),
      })),
    );
  }

  console.log('\n[3] VERIFIER MISMATCHES, CONFLICTS & DUPLICATES');
  if (!anticheat.length) {
    console.log('  (none)');
  } else {
    console.table(
      anticheat.map((r) => ({
        id: r.id,
        at: fmtTime(r.created_at),
        event: r.event,
        client: r.client ?? '-',
        seed: r.seed ?? '-',
        claimed: r.claimed_score != null ? `${r.claimed_score}/${r.claimed_depth ?? '-'}/${r.claimed_end ?? '-'}` : '-',
        server: r.server_score != null ? `${r.server_score}/${r.server_depth ?? '-'}/${r.server_end ?? '-'}` : '-',
        delay: fmtDelay(r.offline_delay_ms),
        replay: r.has_replay ? 'YES' : '-',
        detail: (r.detail ?? '').slice(0, 64),
      })),
    );
  }

  console.log('\n[4] PROTOCOL & CODEC REJECTIONS');
  if (!protocol.length) {
    console.log('  (none)');
  } else {
    console.table(
      protocol.map((r) => ({
        id: r.id,
        at: fmtTime(r.created_at),
        event: r.event,
        client: r.client ?? '-',
        seed: r.seed ?? '-',
        ticks: r.ticks ?? '-',
        enc: r.enc ?? '-',
        delay: fmtDelay(r.offline_delay_ms),
        detail: (r.detail ?? '').slice(0, 72),
      })),
    );
  }

  console.log('\n[5] DELAYED / RECEIPT-RETRY UPLOAD EVENTS');
  if (!offlineAudit.length) {
    console.log('  (none)');
  } else {
    console.table(
      offlineAudit.map((r) => ({
        id: r.id,
        at: fmtTime(r.created_at),
        event: r.event,
        client: r.client ?? '-',
        seed: r.seed ?? '-',
        score: r.claimed_score ?? '-',
        delay: fmtDelay(r.offline_delay_ms),
        detail: r.detail ?? '',
      })),
    );
  }

  console.log('\n[6] DELAYED VERIFIED COMMITS (runs with wall-clock delay >= 60s)');
  if (!delayedCommits.length) {
    console.log('  (none)');
  } else {
    console.table(
      delayedCommits.map((r) => ({
        at: fmtTime(r.created_at),
        rid: r.rid,
        score: r.score,
        depth: r.depth,
        seed: r.seed,
        client: r.client,
        delay: fmtDelay(r.delay_ms),
      })),
    );
  }
}

main().catch((err) => {
  console.error('Audit log inspection failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
