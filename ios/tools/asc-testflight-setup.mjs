#!/usr/bin/env node
// App Store Connect helper for Terrapin Tunnel internal TestFlight testing.
// Mirrors Bubba Bird's internal "Family" TestFlight group workflow:
//   1. Locates the com.tinyanvil.terrapintunnel app record in App Store Connect.
//   2. Grants each requested ASC user visibility to the app (if allAppsVisible == false).
//   3. Finds or creates the internal Beta Group (default: "Family", hasAccessToAllBuilds = true).
//   4. Adds each requested user as a beta tester in that group and checks build status.
//
// Usage:
//   node ios/tools/asc-testflight-setup.mjs [--group Family] [--add email@example.com ...] [--status-only]

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const BUNDLE_ID = 'com.tinyanvil.terrapintunnel';

const args = process.argv.slice(2);
let groupName = 'Family';
let statusOnly = false;
const emailsToAdd = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--group' && args[i + 1]) {
    groupName = args[++i];
  } else if (args[i] === '--add' && args[i + 1]) {
    emailsToAdd.push(args[++i].toLowerCase());
  } else if (args[i] === '--status-only') {
    statusOnly = true;
  } else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

function loadCredentials() {
  const candidates = [
    process.env.ASC_ENV_FILE,
    path.join(os.homedir(), '.appstoreconnect/terrapintunnel.env'),
    path.join(os.homedir(), '.appstoreconnect/tinyanvil.env'),
    path.join(os.homedir(), '.appstoreconnect/bubbabird.env'),
  ].filter(Boolean);

  const envPath = candidates.find((p) => fs.existsSync(p));
  if (!envPath) {
    throw new Error('No App Store Connect env file found in ~/.appstoreconnect/');
  }
  const env = Object.fromEntries(
    fs.readFileSync(envPath, 'utf8')
      .split('\n')
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/))
      .filter(Boolean)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, '')])
  );
  const keyId = env.ASC_KEY_ID;
  const issuerId = env.ASC_ISSUER_ID;
  if (!keyId || !issuerId) {
    throw new Error(`ASC_KEY_ID and ASC_ISSUER_ID must be set in ${envPath}`);
  }
  const p8Path = path.join(os.homedir(), '.appstoreconnect/private_keys', `AuthKey_${keyId}.p8`);
  const privateKey = fs.readFileSync(p8Path, 'utf8');
  return { keyId, issuerId, privateKey };
}

function makeToken({ keyId, issuerId, privateKey }) {
  const b64url = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: issuerId, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' }));
  const data = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${data}.${b64url(sig)}`;
}

const token = makeToken(loadCredentials());

async function asc(method, endpoint, body) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  return { ok: res.ok, status: res.status, json };
}

async function main() {
  const appsRes = await asc('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(BUNDLE_ID)}`);
  if (!appsRes.ok) {
    console.error('Failed to query apps:', appsRes.status, JSON.stringify(appsRes.json, null, 2));
    process.exit(1);
  }
  const app = appsRes.json?.data?.[0];
  if (!app) {
    console.error(`App record for ${BUNDLE_ID} does not exist in App Store Connect yet.`);
    console.error('Create it once in App Store Connect -> Apps -> + -> New App (Bundle ID is already registered).');
    process.exit(3);
  }
  console.log(`App found: ${app.attributes.name} (id=${app.id}, bundleId=${app.attributes.bundleId}, sku=${app.attributes.sku})`);

  const buildsRes = await asc('GET', `/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=5`);
  const builds = buildsRes.json?.data || [];
  console.log(`Builds (${builds.length}):`);
  for (const b of builds) {
    console.log(`  - v${b.attributes.version} state=${b.attributes.processingState} uploaded=${b.attributes.uploadedDate}`);
  }

  const usersRes = await asc('GET', '/v1/users?limit=50');
  const users = usersRes.json?.data || [];
  const usersByEmail = new Map(users.map((u) => [u.attributes.username.toLowerCase(), u]));

  const groupsRes = await asc('GET', `/v1/betaGroups?filter[app]=${app.id}&include=betaTesters&limit=50`);
  const existingGroups = groupsRes.json?.data || [];
  const includedTesters = new Map(
    (groupsRes.json?.included || [])
      .filter((x) => x.type === 'betaTesters')
      .map((x) => [x.id, x])
  );

  let group = existingGroups.find((g) => g.attributes.isInternalGroup && g.attributes.name === groupName);

  if (statusOnly) {
    console.log(`Beta groups (${existingGroups.length}):`);
    for (const g of existingGroups) {
      const tIds = (g.relationships?.betaTesters?.data || []).map((t) => t.id);
      const tList = tIds.map((id) => {
        const t = includedTesters.get(id);
        return t ? `${t.attributes.email} (${t.attributes.state})` : id;
      });
      console.log(`  - ${g.attributes.name} (id=${g.id}, internal=${g.attributes.isInternalGroup}, autoAll=${g.attributes.hasAccessToAllBuilds}): [${tList.join(', ')}]`);
    }
    return;
  }

  // 1. Ensure each requested ASC user has visibility to this app
  for (const email of emailsToAdd) {
    const user = usersByEmail.get(email);
    if (!user) {
      console.error(`ASC user not found for ${email}. They must be an App Store Connect team user for internal testing.`);
      process.exit(1);
    }
    if (user.attributes.allAppsVisible) {
      console.log(`User ${email} already has allAppsVisible=true.`);
      continue;
    }
    const visRes = await asc('GET', `/v1/users/${user.id}/visibleApps?limit=50`);
    const alreadyVisible = (visRes.json?.data || []).some((a) => a.id === app.id);
    if (alreadyVisible) {
      console.log(`User ${email} already has visibility to ${app.attributes.name}.`);
    } else {
      console.log(`Granting ${email} (${user.id}) visibility to ${app.attributes.name} (${app.id})...`);
      const grantRes = await asc('POST', `/v1/users/${user.id}/relationships/visibleApps`, {
        data: [{ type: 'apps', id: app.id }],
      });
      if (!grantRes.ok) {
        console.error(`Failed to grant visibleApps for ${email}:`, grantRes.status, JSON.stringify(grantRes.json, null, 2));
        process.exit(1);
      }
      console.log(`  ok: granted visibleApps to ${email}`);
    }
  }

  // 2. Find or create internal Beta Group with automatic distribution of all builds
  if (!group) {
    console.log(`Creating internal beta group "${groupName}" (hasAccessToAllBuilds=true)...`);
    const createRes = await asc('POST', '/v1/betaGroups', {
      data: {
        type: 'betaGroups',
        attributes: {
          name: groupName,
          isInternalGroup: true,
          hasAccessToAllBuilds: true,
        },
        relationships: {
          app: {
            data: { type: 'apps', id: app.id },
          },
        },
      },
    });
    if (!createRes.ok) {
      console.error('Failed to create beta group:', createRes.status, JSON.stringify(createRes.json, null, 2));
      process.exit(1);
    }
    group = createRes.json.data;
    console.log(`  ok: created group "${group.attributes.name}" (id=${group.id})`);
  } else {
    console.log(`Using existing internal beta group "${group.attributes.name}" (id=${group.id})`);
  }

  // 3. Add each requested user to the internal beta group
  const currentGroupTestersRes = await asc('GET', `/v1/betaGroups/${group.id}/betaTesters?limit=50`);
  const currentEmails = new Set(
    (currentGroupTestersRes.json?.data || [])
      .map((t) => (t.attributes.email || '').toLowerCase())
  );

  for (const email of emailsToAdd) {
    if (currentEmails.has(email)) {
      console.log(`Tester ${email} is already in group "${group.attributes.name}".`);
      continue;
    }
    const user = usersByEmail.get(email);
    // Beta testers are scoped per app in App Store Connect, so check only testers
    // already associated with this app before creating a new per-app betaTester.
    const findRes = await asc('GET', `/v1/betaTesters?filter[email]=${encodeURIComponent(email)}&filter[apps]=${app.id}&limit=10`);
    const existingTester = (findRes.json?.data || []).find(
      (t) => (t.attributes.email || '').toLowerCase() === email
    );

    if (existingTester) {
      console.log(`Adding existing betaTester ${email} (${existingTester.id}) to group "${group.attributes.name}"...`);
      const addRes = await asc('POST', `/v1/betaGroups/${group.id}/relationships/betaTesters`, {
        data: [{ type: 'betaTesters', id: existingTester.id }],
      });
      if (!addRes.ok) {
        console.error(`Failed to add betaTester ${email} to group:`, addRes.status, JSON.stringify(addRes.json, null, 2));
        process.exit(1);
      }
      console.log(`  ok: added ${email} to "${group.attributes.name}"`);
    } else {
      console.log(`Creating betaTester ${email} in group "${group.attributes.name}"...`);
      const createTesterRes = await asc('POST', '/v1/betaTesters', {
        data: {
          type: 'betaTesters',
          attributes: {
            email,
            firstName: user?.attributes?.firstName || undefined,
            lastName: user?.attributes?.lastName || undefined,
          },
          relationships: {
            betaGroups: {
              data: [{ type: 'betaGroups', id: group.id }],
            },
          },
        },
      });
      if (!createTesterRes.ok) {
        console.error(`Failed to create betaTester ${email}:`, createTesterRes.status, JSON.stringify(createTesterRes.json, null, 2));
        process.exit(1);
      }
      console.log(`  ok: created & added ${email} to "${group.attributes.name}"`);
    }
  }

  // 4. Print final group membership
  const finalTestersRes = await asc('GET', `/v1/betaGroups/${group.id}/betaTesters?limit=50`);
  console.log(`\nFinal "${group.attributes.name}" testers:`);
  for (const t of (finalTestersRes.json?.data || [])) {
    console.log(`  - ${t.attributes.email} (${t.attributes.firstName || ''} ${t.attributes.lastName || ''}, state=${t.attributes.state})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
