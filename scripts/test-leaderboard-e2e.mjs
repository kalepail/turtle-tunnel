#!/usr/bin/env node
// =============================================================================
// TERRAPIN TUNNEL — END-TO-END VERIFIED LEADERBOARD & ANTI-CHEAT TEST SUITE
// Spawns real Cloudflare Pages Functions (wrangler pages dev) with an isolated
// local D1 SQLite database and tests every anti-cheat, idempotency, dedup,
// profanity-receipt, legacy-compat, cutoff, and offline-sync guarantee.
// =============================================================================

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TerrapinSim, STATES, FIXED_DT, SIM_VERSION } from '../src/game-core.ts';
import { SkilledSolver } from '../src/solver.ts';
import {
  RunRecorder,
  encodeReplayTT1,
  encodeReplayForWire,
  bytesToBase64,
  computeRequestDigest,
  generateRunId,
} from '../src/replay.ts';

const PORT = 8799;
const BASE_URL = `http://127.0.0.1:${PORT}/api/scores`;
const PERSIST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-d1-e2e-'));

function recordRun({ seed = 'TERRAPIN-01', mode = 'keyboard', maxTicks = 24000, useSolver = false } = {}) {
  const sim = new TerrapinSim({ seed, initialState: STATES.PLAYING, emitEvents: false, ignorePowerups: false });
  const rec = new RunRecorder();
  rec.start(seed);
  const solver = useSolver ? new SkilledSolver() : null;

  for (let t = 0; t < maxTicks && sim.state === STATES.PLAYING; t++) {
    let raw;
    if (solver) {
      raw = solver.decide(sim);
    } else if (mode === 'pointer') {
      raw = {
        pointerActive: true,
        pointerTargetX: 27 + Math.sin(t * 0.11) * 5.0,
        pointerTargetY: 23 + Math.cos(t * 0.09) * 2.5,
      };
    } else {
      raw = { left: t % 24 < 12, right: false, up: t % 17 < 8, down: false };
    }
    const inp = rec.captureAndCanonicalize(raw);
    sim.step(FIXED_DT, inp);
  }
  const snap = rec.snapshot();
  assert.ok(snap, 'Snapshot must exist');
  const end = sim.state === STATES.FREE_SKY ? 'SUMMIT' : 'CRASH';
  return {
    runId: rec.runId,
    seed: rec.seed,
    simV: SIM_VERSION,
    ticks: snap.ticks,
    score: Math.floor(sim.score),
    depth: Math.floor(sim.distance),
    end,
    snap,
  };
}

async function buildEnvelope(run, { name = 'KLP', forceRaw = false, runIdOverride } = {}) {
  const wire = forceRaw
    ? { enc: 'tt1', inputs: bytesToBase64(encodeReplayTT1(run.snap)) }
    : await encodeReplayForWire(run.snap);
  const runId = runIdOverride ?? run.runId;
  const rawName = name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA';
  const digest = await computeRequestDigest({
    runId,
    name: rawName,
    seed: run.seed,
    simV: run.simV,
    ticks: run.ticks,
    score: run.score,
    depth: run.depth,
    end: run.end,
    enc: wire.enc,
    inputs: wire.inputs,
  });
  return {
    digest,
    body: {
      v: 2,
      runId,
      name: rawName,
      seed: run.seed,
      simV: run.simV,
      ticks: run.ticks,
      score: run.score,
      depth: run.depth,
      end: run.end,
      enc: wire.enc,
      inputs: wire.inputs,
      client: 'e2e-test',
      playedAt: Date.now(),
    },
  };
}

async function waitForServer(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(BASE_URL);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('wrangler pages dev failed to start within timeout');
}

async function postJson(body) {
  const res = await fetch(BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, headers: res.headers, data };
}

console.log('Starting local wrangler pages dev with isolated D1 at', PERSIST_DIR);
const server = spawn(
  'npx',
  [
    'wrangler',
    'pages',
    'dev',
    'dist',
    '--port',
    String(PORT),
    '--ip',
    '127.0.0.1',
    '--persist-to',
    PERSIST_DIR,
    '--d1',
    'LEADERBOARD_DB=bb003b92-0645-4fe6-9a26-f63399f557e5',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);

let serverStderr = '';
server.stderr.on('data', (d) => { serverStderr += d.toString(); });

try {
  await waitForServer();
  console.log('Server ready. Running E2E security & durability assertions...');

  // 1. Initial GET returns default scores + proto 2 + global true
  {
    const res = await fetch(BASE_URL);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('x-tt-verifier'), 'X-TT-Verifier header must be present');
    const data = await res.json();
    assert.equal(data.proto, 2);
    assert.equal(data.global, true);
    assert.ok(Array.isArray(data.scores) && data.scores.length === 5);
    console.log('  [PASS] 1. Initial GET returns proto v2 & default board');
  }

  // 2. Real full 1CC Summit Clear verified inside Cloudflare workerd!
  const summitRun = recordRun({ seed: 'TERRAPIN-01', useSolver: true });
  assert.equal(summitRun.end, 'SUMMIT');
  assert.equal(summitRun.depth, 3780);
  const summitEnv = await buildEnvelope(summitRun, { name: 'KLP' });
  {
    const t0 = performance.now();
    const { status, data } = await postJson(summitEnv.body);
    const ms = (performance.now() - t0).toFixed(1);
    assert.equal(status, 201, `Expected 201, got ${status}: ${JSON.stringify(data)}`);
    assert.equal(data.proto, 2);
    assert.equal(data.global, true);
    assert.equal(data.ack.runId, summitRun.runId);
    assert.equal(data.ack.requestDigest, summitEnv.digest);
    assert.equal(data.ack.disposition, 'ranked_at_commit');
    assert.equal(data.ack.score, summitRun.score);
    assert.equal(data.ack.depth, 3780);
    assert.equal(data.ack.rank, 1);
    assert.equal(data.scores[0].name, 'KLP');
    assert.equal(data.scores[0].score, summitRun.score);
    assert.equal(data.scores[0].verified, true);
    console.log(`  [PASS] 2. Full 1CC Summit Clear (${summitRun.ticks} ticks, ${summitRun.score} pts) verified in workerd (${ms} ms)`);
  }

  // 3. Idempotent retry of exact same runId returns 200 with identical receipt & no duplicate row
  {
    const { status, data } = await postJson(summitEnv.body);
    assert.equal(status, 200);
    assert.equal(data.ack.runId, summitRun.runId);
    assert.equal(data.ack.requestDigest, summitEnv.digest);
    assert.equal(data.ack.disposition, 'ranked_at_commit');
    assert.equal(data.scores.length, 1);
    console.log('  [PASS] 3. Idempotent retry returns identical receipt with zero duplicates');
  }

  // 4. Reusing existing runId with modified initials/body returns 409 run_id_conflict
  {
    const conflictEnv = await buildEnvelope(summitRun, { name: 'BAD', runIdOverride: summitRun.runId });
    const { status, data } = await postJson(conflictEnv.body);
    assert.equal(status, 409);
    assert.equal(data.error, 'run_id_conflict');
    console.log('  [PASS] 4. Reused runId with altered envelope returns 409 run_id_conflict');
  }

  // 5. Replay cloning attack: same canonical replay with NEW runId, NEW initials, and DIFFERENT encoding (uncompressed tt1 vs deflate-raw)
  {
    const cloneEnv = await buildEnvelope(summitRun, { name: 'HCK', forceRaw: true, runIdOverride: generateRunId() });
    const { status, data } = await postJson(cloneEnv.body);
    assert.equal(status, 200);
    assert.equal(data.ack.disposition, 'duplicate_of_verified');
    assert.equal(data.ack.canonicalRunId, summitRun.runId);
    assert.equal(data.ack.name, 'KLP', 'Original submitter initials must be preserved');
    assert.equal(data.scores.length, 1, 'Cloned replay must NOT occupy a second board slot');
    console.log('  [PASS] 5. Cross-encoding replay clone blocked (1 canonical slot, original name kept)');
  }

  // 6. Forged score attack (claiming 5,000,000 pts with a short real replay) -> 422 replay_mismatch
  const shortRun = recordRun({ seed: 'TERRAPIN-02', mode: 'pointer' });
  {
    const forged = { ...shortRun, score: 5_000_000 };
    const forgedEnv = await buildEnvelope(forged, { name: 'CHT' });
    const { status, data } = await postJson(forgedEnv.body);
    assert.equal(status, 422);
    assert.equal(data.error, 'replay_mismatch');
    assert.equal(data.serverScore, shortRun.score);
    console.log('  [PASS] 6. Forged score rejected with 422 replay_mismatch');
  }

  // 7. Truncated replay (stopped while still PLAYING) -> 422 replay_truncated
  {
    const truncSnap = {
      ticks: Math.max(1, Math.floor(shortRun.ticks / 2)),
      flags: shortRun.snap.flags.slice(0, Math.max(1, Math.floor(shortRun.ticks / 2))),
      qx: shortRun.snap.qx.slice(0, Math.max(1, Math.floor(shortRun.ticks / 2))),
      qy: shortRun.snap.qy.slice(0, Math.max(1, Math.floor(shortRun.ticks / 2))),
    };
    const truncRun = { ...shortRun, runId: generateRunId(), ticks: truncSnap.ticks, snap: truncSnap };
    const truncEnv = await buildEnvelope(truncRun, { name: 'TRC' });
    const { status, data } = await postJson(truncEnv.body);
    assert.equal(status, 422);
    assert.equal(data.error, 'replay_truncated');
    console.log('  [PASS] 7. Truncated replay rejected with 422 replay_truncated');
  }

  // 8. Profanity initials ('FUK') normalized to 'AAA' while requestDigest STILL matches client precomputed digest!
  {
    const profEnv = await buildEnvelope(shortRun, { name: 'FUK', runIdOverride: generateRunId() });
    const { status, data } = await postJson(profEnv.body);
    assert.equal(status, 201);
    assert.equal(data.ack.name, 'AAA', 'Profanity must normalize to AAA');
    assert.equal(data.ack.requestDigest, profEnv.digest, 'Receipt requestDigest must STILL match client precomputed digest');
    console.log('  [PASS] 8. Profanity normalized to AAA while preserving client receipt digest match');
  }

  // 9. Unverified custom seed rejected with 422 seed_not_ranked
  {
    const customRun = recordRun({ seed: 'CUSTOM-EASY-999', mode: 'keyboard' });
    const customEnv = await buildEnvelope(customRun, { name: 'CST' });
    const { status, data } = await postJson(customEnv.body);
    assert.equal(status, 422);
    assert.equal(data.error, 'seed_not_ranked');
    console.log('  [PASS] 9. Unverified custom seed rejected with 422 seed_not_ranked');
  }

  // 10. Oversized payload (> 128 KiB) rejected with 413 payload_too_large before JSON parse
  {
    const res = await fetch(BASE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(140 * 1024),
    });
    assert.equal(res.status, 413);
    console.log('  [PASS] 10. Oversized >128 KiB body rejected with 413 payload_too_large');
  }

  // 11. Legacy POST is default-off (does not accept unverified writes, keeps old clients readable)
  {
    const legacyPost = await postJson({ name: 'HAX', score: 695400, depth: 3780, seed: 'TERRAPIN-01' });
    assert.equal(legacyPost.status, 201);
    assert.equal(legacyPost.data.accepted, false, 'Unverified legacy writes must be rejected by default');
    assert.equal(legacyPost.data.global, true);
    assert.ok(!legacyPost.data.scores.some((s) => s.name === 'HAX'), 'Legacy fake score must NOT enter board');
    console.log('  [PASS] 11. Legacy unverified POST safely returns accepted:false without mutating board');
  }

  // 12. 1-2 character initials (e.g. 'TY') are preserved without 'A' padding and match requestDigest
  {
    const shortNameRun = recordRun({ seed: 'TERRAPIN-03', mode: 'keyboard' });
    const shortNameEnv = await buildEnvelope(shortNameRun, { name: 'ty' });
    assert.equal(shortNameEnv.body.name, 'TY');
    const { status, data } = await postJson(shortNameEnv.body);
    assert.equal(status, 201);
    assert.equal(data.ack.name, 'TY', '2-char initials must not be right-padded with A');
    assert.equal(data.ack.requestDigest, shortNameEnv.digest);
    assert.ok(data.scores.some((s) => s.name === 'TY' && s.score === shortNameRun.score));
    console.log('  [PASS] 12. Short 1-2 char initials preserved without padding and matched requestDigest');
  }

  // 13. Corrupted replay payload -> 422 invalid_replay_payload (with specific decode_reason, NO raw replay stored)
  //     AND malformed JSON -> 400 (0 D1 audit writes), AND repeated identical (event, runId) deduped to 1 row
  const badReplayRunId = generateRunId();
  {
    const badJsonRes = await fetch(BASE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);

    const badBody = {
      v: 2,
      runId: badReplayRunId,
      name: 'BAD',
      seed: 'TERRAPIN-01',
      simV: SIM_VERSION,
      ticks: 100,
      score: 999999,
      depth: 1200,
      end: 'CRASH',
      enc: 'tt1',
      inputs: 'AAAA', // valid base64, decodes to 3 zero ticks -> tick_underflow
      client: 'web-v3/3.0.1',
      playedAt: Date.now() - 180_000,
    };
    const r1 = await postJson(badBody);
    assert.equal(r1.status, 422);
    assert.equal(r1.data.error, 'invalid_replay_payload');
    assert.equal(r1.data.reason, 'tick_underflow');
    // Immediate retry of same bad runId should be deduped in audit_events
    const r2 = await postJson(badBody);
    assert.equal(r2.status, 422);
    console.log('  [PASS] 13. Invalid replay payload returns decode reason, skips raw blob storage, and dedups');
  }

  // 14. Delayed offline retry of an already-committed run logs offline_retry_ack with offline_delay_ms
  {
    const delayedRetryBody = {
      ...summitEnv.body,
      client: 'ios-v3/3.0.1',
      playedAt: Date.now() - 600_000,
    };
    const { status, data } = await postJson(delayedRetryBody);
    assert.equal(status, 200);
    assert.equal(data.ack.runId, summitRun.runId);
    console.log('  [PASS] 14. Delayed offline retry returns 200 idempotent ack with offline telemetry');
  }

  // 15. Verify bounded D1 audit_events table captured anti-cheat, protocol, & offline events
  //     while excluding routine commits and pre-validation garbage (413 / invalid_json / legacy)
  {
    const queryAuditRows = () => {
      const rawAudit = execFileSync(
        'npx',
        [
          'wrangler',
          'd1',
          'execute',
          'terrapin-leaderboard-prod',
          '--local',
          '--persist-to',
          PERSIST_DIR,
          '--json',
          '--command',
          'SELECT category, event, run_id, client, claimed_score, server_score, offline_delay_ms, detail, CASE WHEN replay_b64 IS NOT NULL THEN 1 ELSE 0 END AS has_replay FROM audit_events ORDER BY id ASC;',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return JSON.parse(rawAudit)[0]?.results ?? [];
    };

    // Poll up to 3s for waitUntil writes to flush to local SQLite (avoids fixed-sleep flake)
    let rows = [];
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      rows = queryAuditRows();
      if (rows.length >= 7) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const byEvent = (ev) => rows.filter((r) => r.event === ev);
    assert.equal(byEvent('run_id_conflict').length, 1, 'Expected 1 run_id_conflict audit row');
    assert.ok(!String(byEvent('run_id_conflict')[0].detail).includes('KLP'), 'Must not log player initials in audit detail');
    assert.equal(byEvent('duplicate_of_verified').length, 1, 'Expected 1 duplicate_of_verified audit row');
    assert.ok(!String(byEvent('duplicate_of_verified')[0].detail).includes('KLP'), 'Must not log player initials in duplicate detail');

    const mismatchRows = byEvent('replay_mismatch');
    assert.equal(mismatchRows.length, 1, 'Expected 1 replay_mismatch audit row');
    assert.equal(mismatchRows[0].claimed_score, 5_000_000);
    assert.equal(mismatchRows[0].server_score, shortRun.score);
    assert.equal(mismatchRows[0].has_replay, 1, 'replay_mismatch should store bounded validated replay_b64 sample');

    const truncRows = byEvent('replay_truncated');
    assert.equal(truncRows.length, 1, 'Expected 1 replay_truncated audit row');
    assert.equal(truncRows[0].has_replay, 1);

    const invalidPayloadRows = byEvent('invalid_replay_payload');
    assert.equal(invalidPayloadRows.length, 1, 'Duplicate invalid_replay_payload for same runId must dedup to 1 row');
    assert.equal(invalidPayloadRows[0].category, 'protocol', 'Decode failures belong in protocol category');
    assert.equal(invalidPayloadRows[0].has_replay, 0, 'Unvalidated decode failures must NEVER store raw replay_b64');
    assert.equal(invalidPayloadRows[0].client, 'web-v3/3.0.1');
    assert.ok(String(invalidPayloadRows[0].detail).includes('decode_reason=tick_underflow'), `Expected tick_underflow detail, got: ${invalidPayloadRows[0].detail}`);
    assert.ok(invalidPayloadRows[0].offline_delay_ms >= 150_000, 'Expected offline_delay_ms recorded on delayed rejection');

    assert.equal(byEvent('seed_not_ranked').length, 1, 'Expected 1 seed_not_ranked protocol audit row');

    const offlineRetryRows = byEvent('offline_retry_ack');
    assert.equal(offlineRetryRows.length, 1, 'Expected 1 offline_retry_ack audit row');
    assert.equal(offlineRetryRows[0].client, 'ios-v3/3.0.1');
    assert.ok(offlineRetryRows[0].offline_delay_ms >= 500_000);

    // Pre-validation garbage & legacy noise must NOT create D1 audit rows (cost protection)
    assert.equal(byEvent('payload_too_large').length, 0, '413 payload_too_large must not write to D1');
    assert.equal(byEvent('invalid_json').length, 0, '400 invalid_json must not write to D1');
    assert.equal(byEvent('legacy_write_blocked').length, 0, 'legacy_write_blocked must not write to D1');
    console.log(`  [PASS] 15. Bounded D1 audit_events verified (${rows.length} high-signal rows; 0 noise rows; 0 raw blobs on decode fail)`);
  }

  console.log('\nALL 15 E2E VERIFIED LEADERBOARD, ANTI-CHEAT & AUDIT LOG TESTS PASSED!');
} catch (err) {
  console.error('\nE2E TEST FAILED:', err);
  if (serverStderr) console.error('Wrangler stderr:\n', serverStderr.slice(-2000));
  process.exitCode = 1;
} finally {
  server.kill('SIGTERM');
  fs.rmSync(PERSIST_DIR, { recursive: true, force: true });
}
