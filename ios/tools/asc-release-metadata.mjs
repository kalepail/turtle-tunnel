#!/usr/bin/env node
// Idempotent App Store Connect release metadata configurator for Terrapin Tunnel.
// Configures app attributes, categories, localizations, age rating (4+),
// App Store version 3.0.1, Free ($0) pricing & territory availability,
// App Review & Beta App Review details, Beta App Localization, and inspects
// screenshot display classes / App Asset Library ref data.
//
// Usage:
//   node ios/tools/asc-release-metadata.mjs --dry-run
//   node ios/tools/asc-release-metadata.mjs --apply [--contact-phone "+1 ..."]

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const APP_ID = '6841933990';
const BUNDLE_ID = 'com.tinyanvil.terrapintunnel';
const LOCALE = 'en-US';

const args = process.argv.slice(2);
let apply = false;
let sawMode = false;
let contactPhone = process.env.ASC_CONTACT_PHONE || null;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--apply') {
    apply = true;
    sawMode = true;
  } else if (arg === '--dry-run') {
    apply = false;
    sawMode = true;
  } else if (arg === '--contact-phone' && args[i + 1]) {
    contactPhone = args[++i];
  } else if (arg === '-h' || arg === '--help') {
    console.log('Usage: node ios/tools/asc-release-metadata.mjs [--dry-run | --apply] [--contact-phone "+1 ..."]');
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    process.exit(2);
  }
}

if (!sawMode) {
  console.log('No mode flag provided; defaulting to --dry-run (pass --apply to write changes).\n');
}

// Target metadata specification
const TARGET = {
  app: {
    contentRightsDeclaration: 'DOES_NOT_USE_THIRD_PARTY_CONTENT',
  },
  categories: {
    primaryCategory: 'GAMES',
    preferredSubcategories: ['GAMES_ARCADE', 'GAMES_ACTION', 'GAMES_CASUAL'],
  },
  appInfoLocalization: {
    subtitle: 'Offline Retro ASCII Arcade',
    privacyPolicyUrl: 'https://terrapin.tyler.link/privacy',
  },
  ageRating: {
    // Frequency enum attributes (NONE for 4+)
    enums: {
      alcoholTobaccoOrDrugUseOrReferences: 'NONE',
      contests: 'NONE',
      gamblingSimulated: 'NONE',
      gunsOrOtherWeapons: 'NONE',
      horrorOrFearThemes: 'NONE',
      matureOrSuggestiveThemes: 'NONE',
      medicalOrTreatmentInformation: 'NONE',
      profanityOrCrudeHumor: 'NONE',
      sexualContentGraphicAndNudity: 'NONE',
      sexualContentOrNudity: 'NONE',
      violenceCartoonOrFantasy: 'NONE',
      violenceRealistic: 'NONE',
      violenceRealisticProlongedGraphicOrSadistic: 'NONE',
    },
    // Boolean flags (false for 4+)
    booleans: {
      advertising: false,
      ageAssurance: false,
      datingAndRelationships: false,
      gambling: false,
      healthOrWellnessTopics: false,
      lootBox: false,
      messagingAndChat: false,
      parentalControls: false,
      sharedLocation: false,
      socialMedia: false,
      unrestrictedWebAccess: false,
      userGeneratedContent: false,
    },
    overrides: {
      ageRatingOverride: 'NONE',
      ageRatingOverrideV2: 'NONE',
      koreaAgeRatingOverride: 'NONE',
    },
  },
  version: {
    versionString: '3.0.1',
    copyright: '2026 Tiny Anvil, LLC',
  },
  versionLocalization: {
    whatsNew: 'Fixed the AI autopilot toggle in the SYS menu so turning AI: ON closes settings and starts or resumes autopilot flight immediately, and aligned hardware keyboard Spacebar pause with the web arcade.',
    description: [
      'A retro arcade game drawn in ASCII characters on a glowing CRT screen. Steer a flying turtle up nine caves, dodging stalactites, drones, sweeping lasers, turret fire, and homing missiles as the scroll speeds up and the walls close in.',
      '',
      'One hit ends the run unless you are carrying a shield. Open sky is 3,780 meters up, about four minutes for a clean climb.',
      '',
      'WHAT YOU DO',
      '• Thread tight cave shafts, slip past drones and turret bolts for CLOSE SHAVE bonuses, and duck into side alcoves for high-value relics.',
      '• Bait homing missiles into walls, laser beams, enemies, or each other to score extra points and extend your combo.',
      '• Chain stars, gems, and relics up to a x5 multiplier, or stack 2X OVERDRIVE to push bonuses to x10.',
      '• Grab five power-ups along the climb: TURBO SHELL smashes straight through boulders, turrets, and missiles; SHELL SHIELD absorbs one hit; CHRONO DRIFT slows the cave down; STAR MAGNET pulls treasure in; 2X OVERDRIVE doubles your score.',
      '',
      'NINE CAVES TO OPEN SKY',
      'Moss Grotto, Crystal Aquifer, Ancient Ruins, Sunken Clockwork, Magma Chimney, Glacial Rift, Bio Abyss, Astral Void, and Solar Corona. Each zone adds new trouble: patrol drones, cross-currents, pulsing laser gates, sweeping beams, seeker pods, and gravity rifts. Break through Solar Corona and you keep flying out into open sky and deep space.',
      '',
      'When you crash, the game tells you exactly how. IMPALED ON STALACTITE. VAPORIZED BY LASER GATE.',
      '',
      'SEEDS AND HIGH SCORES',
      '• 14 ranked cave seeds. Each seed builds the exact same cavern layout every run so you can learn a route and beat your best.',
      '• Every ranked seed is proven beatable start-to-summit by a no-power-up solver.',
      '• Post your initials to the global top 10. Our server replays every submitted run before it counts.',
      '• Runs finished offline are saved on-device and sync automatically when you reconnect.',
      '',
      'ON IPHONE AND IPAD',
      '• Up to 120 fps on ProMotion displays, with CRT scanlines and three screen colors: full RGB, green phosphor, and amber.',
      '• Haptics on pickups, near misses, missile locks, smashes, shield breaks, and crashes.',
      '• Play with touch, game controller, or hardware keyboard.',
      '• Sound and music start switched off. Tap SFX to turn them on.',
      '• Turn on AI in settings to watch the autopilot fly any cave.',
      '• No ads or in-app purchases, and you never sign in.',
    ].join('\n'),
    keywords: 'turtle,cave,crt,dodge,flying,missile,laser,controller,wifi,hard,reflex,8bit,chiptune,score,indie,sky',
    promotionalText: 'Fly an ASCII turtle up nine caves to open sky. Dodge lasers, bait homing missiles into walls, and smash hazards on turbo. Plays offline, no ads.',
    supportUrl: 'https://terrapin.tyler.link/support',
    marketingUrl: 'https://terrapin.tyler.link',
  },
  reviewDetail: {
    contactFirstName: 'Tyler',
    contactLastName: 'van der Hoeven',
    contactEmail: 'hi@tinyanvil.com',
    demoAccountRequired: false,
    notes: [
      'Guideline 2.1 New App Submission Details:',
      '',
      '1. Physical Device Screen Recording:',
      'Attached in App Review Attachments (terrapin-tunnel-demo.mp4, captured on a physical iPhone running the latest iOS), demonstrating the Game Over / global leaderboard view, starting a new run, real-time touch steering, pickups/shields/combos, and biome progression across caverns. The app has no account registration, login, paid content, or in-app purchases. The only player-entered text is optional 1-3 character arcade initials for top-10 scores, which are filtered against a profanity blocklist server-side and can be moderated/hidden server-side.',
      '',
      '2. Purpose & Target Audience:',
      'Terrapin Tunnel is a free retro CRT-styled ASCII arcade game for casual and arcade players of all ages (4+). Players pilot an ASCII flying turtle up through 9 subterranean caverns (3,780m) to reach the Big Sky, chasing high scores across 14 deterministic cave seeds. It delivers a focused, ad-free, offline-first arcade experience with zero accounts or monetization.',
      '',
      '3. Setup & Accessing Main Features:',
      'No login, demo credentials, or sample files are required. Launch the app and tap the CRT screen (or "[ NEW RUN ]") to fly immediately by dragging on screen, using an MFi/Bluetooth controller, or using a hardware keyboard. Audio/SFX starts OFF by design; tap "[ ] SFX: OFF" on the title screen or toggle SFX inside the top-bar SYS settings sheet to enable sound effects and chiptune music. The top bar provides Pause (||) and SYS (settings sheet for SEED, AI autopilot, CRT color RGB/P31 green/amber, SFX, HAPTIC, and PERF). Qualifying runs on verified seeds prompt for optional 1-3 character initials; offline runs queue locally and sync automatically when back online.',
      '',
      '4. External Services, Tools, & Platforms:',
      'Core gameplay runs 100% locally and offline using native Apple frameworks (Swift, Metal, AVFoundation, CoreHaptics, GameController) with no third-party SDKs, ads, analytics, payment processors, authentication providers, or AI services. The only external service is our first-party leaderboard API (https://terrapin.tyler.link/api/scores) hosted on Cloudflare Pages Functions + Cloudflare D1, which serves the global top-10 arcade board and deterministically replays submitted runs before ranking. Privacy and support pages are hosted on the same domain.',
      '',
      '5. Regional Differences:',
      'None. Terrapin Tunnel functions identically across all regions and territories with no region-specific features, content, or restrictions.',
      '',
      '6. Regulated Industry / Protected Third-Party Material:',
      'Not applicable. Terrapin Tunnel does not operate in a regulated industry and does not include protected third-party IP. All source code, ASCII artwork, sound effects, and soundtrack music tracks are original works with full commercial ownership and distribution rights held by Tiny Anvil, LLC.',
    ].join('\n'),
  },
  betaLocalization: {
    locale: LOCALE,
    feedbackEmail: 'hi@tinyanvil.com',
    marketingUrl: 'https://terrapin.tyler.link',
    privacyPolicyUrl: 'https://terrapin.tyler.link/privacy',
    description: 'Fly an ASCII turtle up nine caves to the 3,780m open sky. Dodge sweeping lasers, bait homing missiles into walls, smash hazards with Turbo Shell, and climb a replay-verified global top 10 across 14 offline seeds. Supports touch, controller, keyboard, haptics, and up to 120 fps.',
  },
};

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
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  return { ok: res.ok, status: res.status, json };
}

function formatErrors(res) {
  const errs = res.json?.errors;
  if (Array.isArray(errs) && errs.length > 0) {
    return errs
      .map((e) => `[${e.status || res.status} ${e.code || 'ERROR'}] ${e.detail || e.title}${e.source?.pointer ? ` (${e.source.pointer})` : ''}`)
      .join('; ');
  }
  return `HTTP ${res.status}: ${JSON.stringify(res.json)}`;
}

function diffFields(current, desired) {
  const patch = {};
  for (const [k, v] of Object.entries(desired)) {
    if (current?.[k] !== v) {
      patch[k] = v;
    }
  }
  return patch;
}

const report = {
  updated: [],
  unchanged: [],
  planned: [],
  warnings: [],
  errors: [],
  webUiRemaining: [],
};

function record(kind, label, detail) {
  report[kind].push(detail ? `${label}: ${detail}` : label);
  const tag = {
    updated: 'UPDATED ',
    unchanged: 'OK      ',
    planned: 'DRY-RUN ',
    warnings: 'WARN    ',
    errors: 'ERROR   ',
  }[kind] || 'INFO    ';
  console.log(`[${tag}] ${label}${detail ? ` — ${detail}` : ''}`);
}

async function step1AppAttributes() {
  console.log('\n--- 1. App Attributes ---');
  const res = await asc('GET', `/v1/apps/${APP_ID}`);
  if (!res.ok) {
    record('errors', 'App lookup', formatErrors(res));
    process.exit(1);
  }
  const app = res.json.data;
  if (app.attributes.bundleId !== BUNDLE_ID) {
    throw new Error(`App ${APP_ID} bundleId mismatch: expected ${BUNDLE_ID}, got ${app.attributes.bundleId}`);
  }
  console.log(`Target app: ${app.attributes.name} (id=${app.id}, bundleId=${app.attributes.bundleId})`);

  const patch = diffFields(app.attributes, TARGET.app);
  if (Object.keys(patch).length === 0) {
    record('unchanged', 'App attributes', `contentRightsDeclaration=${app.attributes.contentRightsDeclaration}`);
    return;
  }
  if (!apply) {
    record('planned', 'PATCH /v1/apps/' + APP_ID, JSON.stringify(patch));
    return;
  }
  const upd = await asc('PATCH', `/v1/apps/${APP_ID}`, {
    data: { type: 'apps', id: APP_ID, attributes: patch },
  });
  if (!upd.ok) {
    record('errors', 'PATCH /v1/apps/' + APP_ID, formatErrors(upd));
  } else {
    record('updated', 'App attributes', JSON.stringify(patch));
  }
}

async function step2AppInfoAndCategories() {
  console.log('\n--- 2. App Info, Categories & en-US Localization ---');
  const [infosRes, subsRes] = await Promise.all([
    asc('GET', `/v1/apps/${APP_ID}/appInfos?include=appInfoLocalizations,ageRatingDeclaration,primaryCategory,primarySubcategoryOne,primarySubcategoryTwo`),
    asc('GET', `/v1/appCategories/${TARGET.categories.primaryCategory}/subcategories?limit=200`),
  ]);

  if (!infosRes.ok) {
    record('errors', 'Fetch appInfos', formatErrors(infosRes));
    return null;
  }
  const validSubIds = new Set((subsRes.json?.data || []).map((c) => c.id));
  const chosenSubs = [];
  for (const sub of TARGET.categories.preferredSubcategories) {
    if (validSubIds.has(sub)) {
      chosenSubs.push(sub);
    } else if (sub === 'GAMES_ARCADE') {
      record('warnings', 'Category GAMES_ARCADE', 'Not a valid ASC category ID under GAMES (404); using next valid subcategory');
    }
    if (chosenSubs.length === 2) break;
  }
  const [subOne, subTwo] = chosenSubs;

  const appInfo = (infosRes.json?.data || []).find((i) => i.attributes?.appStoreState === 'PREPARE_FOR_SUBMISSION')
    || infosRes.json?.data?.[0];
  if (!appInfo) {
    record('errors', 'AppInfo', 'No appInfo found');
    return null;
  }

  const curCat = appInfo.relationships?.primaryCategory?.data?.id || null;
  const curSub1 = appInfo.relationships?.primarySubcategoryOne?.data?.id || null;
  const curSub2 = appInfo.relationships?.primarySubcategoryTwo?.data?.id || null;

  const catNeedsUpdate = curCat !== TARGET.categories.primaryCategory || curSub1 !== subOne || curSub2 !== subTwo;
  if (!catNeedsUpdate) {
    record('unchanged', 'App categories', `${curCat} / ${curSub1} / ${curSub2}`);
  } else if (!apply) {
    record('planned', `PATCH /v1/appInfos/${appInfo.id}`, `primary=${TARGET.categories.primaryCategory}, sub1=${subOne}, sub2=${subTwo}`);
  } else {
    const upd = await asc('PATCH', `/v1/appInfos/${appInfo.id}`, {
      data: {
        type: 'appInfos',
        id: appInfo.id,
        relationships: {
          primaryCategory: { data: { type: 'appCategories', id: TARGET.categories.primaryCategory } },
          primarySubcategoryOne: { data: { type: 'appCategories', id: subOne } },
          primarySubcategoryTwo: { data: { type: 'appCategories', id: subTwo } },
        },
      },
    });
    if (!upd.ok) {
      record('errors', `PATCH /v1/appInfos/${appInfo.id}`, formatErrors(upd));
    } else {
      record('updated', 'App categories', `${TARGET.categories.primaryCategory} / ${subOne} / ${subTwo}`);
    }
  }

  // App Info Localization (en-US) — scoped strictly to the selected appInfo's relationships
  const appInfoLocIds = new Set(
    (appInfo.relationships?.appInfoLocalizations?.data || []).map((x) => x.id)
  );
  const locs = (infosRes.json?.included || []).filter(
    (x) => x.type === 'appInfoLocalizations' && (appInfoLocIds.size === 0 || appInfoLocIds.has(x.id))
  );
  const enLoc = locs.find((l) => l.attributes?.locale === LOCALE);
  if (!enLoc) {
    record('errors', 'AppInfoLocalization', `No ${LOCALE} appInfoLocalization found`);
  } else {
    const editableInfoStates = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED']);
    const infoState = appInfo.attributes?.appStoreState || '';
    const patch = diffFields(enLoc.attributes, TARGET.appInfoLocalization);
    if (patch.subtitle !== undefined && !editableInfoStates.has(infoState)) {
      record('warnings', `AppInfoLocalization (${LOCALE})`, `subtitle cannot be edited in state ${infoState}; staged for next version`);
      delete patch.subtitle;
    }
    if (Object.keys(patch).length === 0) {
      record('unchanged', `AppInfoLocalization (${LOCALE})`, `subtitle="${enLoc.attributes.subtitle}", privacyPolicyUrl=${enLoc.attributes.privacyPolicyUrl}`);
    } else if (!apply) {
      record('planned', `PATCH /v1/appInfoLocalizations/${enLoc.id}`, JSON.stringify(patch));
    } else {
      const upd = await asc('PATCH', `/v1/appInfoLocalizations/${enLoc.id}`, {
        data: { type: 'appInfoLocalizations', id: enLoc.id, attributes: patch },
      });
      if (!upd.ok) {
        record('errors', `PATCH /v1/appInfoLocalizations/${enLoc.id}`, formatErrors(upd));
      } else {
        record('updated', `AppInfoLocalization (${LOCALE})`, JSON.stringify(patch));
      }
    }
  }

  return appInfo;
}

async function step3AgeRating(appInfo) {
  console.log('\n--- 3. Age Rating Declaration (4+) ---');
  if (!appInfo) return;
  const ageRes = await asc('GET', `/v1/appInfos/${appInfo.id}/ageRatingDeclaration`);
  if (!ageRes.ok) {
    record('errors', 'Fetch ageRatingDeclaration', formatErrors(ageRes));
    return;
  }
  const decl = ageRes.json.data;
  const current = decl.attributes || {};

  // Build desired attribute map filtered strictly to keys supported by the live ASC schema
  const desired = {};
  for (const [k, v] of Object.entries({
    ...TARGET.ageRating.enums,
    ...TARGET.ageRating.booleans,
    ...TARGET.ageRating.overrides,
  })) {
    if (Object.prototype.hasOwnProperty.call(current, k)) {
      desired[k] = v;
    }
  }

  // Note any unknown null fields so new iOS 26/27 questionnaire keys never go unnoticed
  const knownIgnored = new Set(['kidsAgeBand', 'gracRatingClassificationNumber', 'developerAgeRatingInfoUrl', 'socialMediaAgeRestricted']);
  const unhandledNulls = Object.keys(current).filter(
    (k) => !Object.prototype.hasOwnProperty.call(desired, k) && !knownIgnored.has(k) && current[k] === null
  );
  if (unhandledNulls.length > 0) {
    record('warnings', 'AgeRating unhandled schema fields', unhandledNulls.join(', '));
  }

  const patch = diffFields(current, desired);
  const computedRating = appInfo.attributes?.appStoreAgeRating || 'unknown';
  if (Object.keys(patch).length === 0) {
    record('unchanged', 'AgeRatingDeclaration', `All ${Object.keys(desired).length} flags set for 4+ (computed=${computedRating})`);
    return;
  }
  if (!apply) {
    record('planned', `PATCH /v1/ageRatingDeclarations/${decl.id}`, `${Object.keys(patch).length} fields -> NONE/false`);
    return;
  }

  const upd = await asc('PATCH', `/v1/ageRatingDeclarations/${decl.id}`, {
    data: { type: 'ageRatingDeclarations', id: decl.id, attributes: patch },
  });
  if (!upd.ok) {
    record('errors', `PATCH /v1/ageRatingDeclarations/${decl.id}`, formatErrors(upd));
  } else {
    record('updated', 'AgeRatingDeclaration (4+)', `${Object.keys(patch).length} attributes updated (${Object.keys(patch).join(', ')})`);
  }
}

async function step4And5VersionAndLocalization() {
  console.log('\n--- 4 & 5. App Store Version & en-US Localization ---');
  const versRes = await asc('GET', `/v1/apps/${APP_ID}/appStoreVersions?filter[platform]=IOS&include=appStoreVersionLocalizations,appStoreReviewDetail`);
  if (!versRes.ok) {
    record('errors', 'Fetch appStoreVersions', formatErrors(versRes));
    return null;
  }

  const EDITABLE_STATES = new Set([
    'PREPARE_FOR_SUBMISSION',
    'DEVELOPER_REJECTED',
    'REJECTED',
    'METADATA_REJECTED',
  ]);
  const versions = versRes.json?.data || [];
  const version = versions.find((v) => EDITABLE_STATES.has(v.attributes?.appStoreState));
  if (!version) {
    const states = versions.map((v) => `${v.attributes?.versionString}(${v.attributes?.appStoreState})`).join(', ') || 'none';
    record('warnings', 'AppStoreVersion', `No editable iOS appStoreVersion found (existing: ${states}); skipping version metadata`);
    return null;
  }
  console.log(`Editable iOS version: id=${version.id}, current versionString=${version.attributes.versionString}, state=${version.attributes.appStoreState}`);

  // 4. Version attributes
  const verPatch = diffFields(version.attributes, TARGET.version);
  if (Object.keys(verPatch).length === 0) {
    record('unchanged', 'AppStoreVersion', `versionString=${version.attributes.versionString}, copyright="${version.attributes.copyright}"`);
  } else if (!apply) {
    record('planned', `PATCH /v1/appStoreVersions/${version.id}`, JSON.stringify(verPatch));
  } else {
    const upd = await asc('PATCH', `/v1/appStoreVersions/${version.id}`, {
      data: { type: 'appStoreVersions', id: version.id, attributes: verPatch },
    });
    if (!upd.ok) {
      record('errors', `PATCH /v1/appStoreVersions/${version.id}`, formatErrors(upd));
    } else {
      record('updated', 'AppStoreVersion', JSON.stringify(verPatch));
    }
  }

  // 5. Version Localization (en-US) — scoped strictly to the selected version's relationships
  const verLocIds = new Set(
    (version.relationships?.appStoreVersionLocalizations?.data || []).map((x) => x.id)
  );
  const locs = (versRes.json?.included || []).filter(
    (x) => x.type === 'appStoreVersionLocalizations' && (verLocIds.size === 0 || verLocIds.has(x.id))
  );
  const enLoc = locs.find((l) => l.attributes?.locale === LOCALE);
  if (!enLoc) {
    record('errors', 'AppStoreVersionLocalization', `No ${LOCALE} localization found`);
  } else {
    if (TARGET.versionLocalization.keywords.length > 100) {
      throw new Error(`keywords exceed 100 chars (${TARGET.versionLocalization.keywords.length})`);
    }
    const locPatch = diffFields(enLoc.attributes, TARGET.versionLocalization);
    if (Object.keys(locPatch).length === 0) {
      record('unchanged', `AppStoreVersionLocalization (${LOCALE})`, 'description, keywords, promotionalText, supportUrl, marketingUrl already match');
    } else if (!apply) {
      record('planned', `PATCH /v1/appStoreVersionLocalizations/${enLoc.id}`, `fields: ${Object.keys(locPatch).join(', ')} (keywords=${TARGET.versionLocalization.keywords.length} chars)`);
    } else {
      const upd = await asc('PATCH', `/v1/appStoreVersionLocalizations/${enLoc.id}`, {
        data: { type: 'appStoreVersionLocalizations', id: enLoc.id, attributes: locPatch },
      });
      if (!upd.ok) {
        record('errors', `PATCH /v1/appStoreVersionLocalizations/${enLoc.id}`, formatErrors(upd));
      } else {
        record('updated', `AppStoreVersionLocalization (${LOCALE})`, `fields: ${Object.keys(locPatch).join(', ')} (keywords=${TARGET.versionLocalization.keywords.length} chars)`);
      }
    }
  }

  const reviewDetailId = version.relationships?.appStoreReviewDetail?.data?.id;
  const reviewDetail =
    (versRes.json?.included || []).find(
      (x) => x.type === 'appStoreReviewDetails' && (!reviewDetailId || x.id === reviewDetailId)
    ) || null;
  return { version, enLoc, reviewDetail };
}

async function step6PricingAndAvailability() {
  console.log('\n--- 6. Pricing (Free / $0) & Territory Availability ---');

  // 6a. Price Schedule
  const psRes = await asc('GET', `/v1/apps/${APP_ID}/appPriceSchedule?include=baseTerritory,manualPrices`);
  if (psRes.ok && psRes.json?.data) {
    const manualPrices = (psRes.json.included || []).filter((x) => x.type === 'appPrices');
    const baseTerritory = (psRes.json.included || []).find((x) => x.type === 'territories')?.id || 'unknown';
    record('unchanged', 'AppPriceSchedule', `id=${psRes.json.data.id}, baseTerritory=${baseTerritory}, manualPrices=${manualPrices.length}`);
  } else if (psRes.status === 404) {
    const ppRes = await asc('GET', `/v1/apps/${APP_ID}/appPricePoints?filter[territory]=USA&limit=200`);
    const freePoint = (ppRes.json?.data || []).find((p) => Number(p.attributes?.customerPrice) === 0);
    if (!freePoint) {
      record('errors', 'Free price point lookup', 'Could not locate $0.00 USA price point');
    } else if (!apply) {
      record('planned', 'POST /v1/appPriceSchedules', `baseTerritory=USA, freePricePoint=${freePoint.id} ($${freePoint.attributes.customerPrice})`);
    } else {
      const createPs = await asc('POST', '/v1/appPriceSchedules', {
        data: {
          type: 'appPriceSchedules',
          relationships: {
            app: { data: { type: 'apps', id: APP_ID } },
            baseTerritory: { data: { type: 'territories', id: 'USA' } },
            manualPrices: { data: [{ type: 'appPrices', id: '${price-free}' }] },
          },
        },
        included: [
          {
            type: 'appPrices',
            id: '${price-free}',
            attributes: { startDate: null },
            relationships: {
              appPricePoint: { data: { type: 'appPricePoints', id: freePoint.id } },
            },
          },
        ],
      });
      if (!createPs.ok) {
        record('errors', 'POST /v1/appPriceSchedules', formatErrors(createPs));
        report.webUiRemaining.push('Pricing: Set Price Schedule to Free ($0.00) in ASC web UI (API returned error)');
      } else {
        record('updated', 'AppPriceSchedule', `Created Free ($0.00) schedule (baseTerritory=USA, id=${createPs.json?.data?.id})`);
      }
    }
  } else {
    record('errors', 'Inspect appPriceSchedule', formatErrors(psRes));
  }

  // 6b. Territory Availability v2
  const avRes = await asc('GET', `/v1/apps/${APP_ID}/appAvailabilityV2`);
  if (avRes.ok && avRes.json?.data) {
    const taRes = await asc('GET', `/v2/appAvailabilities/${avRes.json.data.id}/territoryAvailabilities?limit=200`);
    const availableCount = (taRes.json?.data || []).filter((t) => t.attributes?.available).length;
    record('unchanged', 'AppAvailabilityV2', `availableInNewTerritories=${avRes.json.data.attributes?.availableInNewTerritories}, availableTerritories=${availableCount}/${taRes.json?.data?.length || 0}`);
  } else if (avRes.status === 404) {
    const terrRes = await asc('GET', '/v1/territories?limit=200');
    const territories = terrRes.json?.data || [];
    if (territories.length === 0) {
      record('errors', 'Fetch territories', formatErrors(terrRes));
    } else if (!apply) {
      record('planned', 'POST /v2/appAvailabilities', `availableInNewTerritories=true across all ${territories.length} territories`);
    } else {
      const createAv = await asc('POST', '/v2/appAvailabilities', {
        data: {
          type: 'appAvailabilities',
          attributes: {
            availableInNewTerritories: true,
          },
          relationships: {
            app: { data: { type: 'apps', id: APP_ID } },
            territoryAvailabilities: {
              data: territories.map((t) => ({ type: 'territoryAvailabilities', id: `\${ta-${t.id}}` })),
            },
          },
        },
        included: territories.map((t) => ({
          type: 'territoryAvailabilities',
          id: `\${ta-${t.id}}`,
          attributes: {
            available: true,
            releaseDate: null,
            preOrderEnabled: false,
          },
          relationships: {
            territory: { data: { type: 'territories', id: t.id } },
          },
        })),
      });
      if (!createAv.ok) {
        record('errors', 'POST /v2/appAvailabilities', formatErrors(createAv));
        report.webUiRemaining.push('Availability: Set territory availability (all territories) in ASC web UI (API returned error)');
      } else {
        record('updated', 'AppAvailabilityV2', `Enabled availability across all ${territories.length} territories + new territories`);
      }
    }
  } else {
    record('errors', 'Inspect appAvailabilityV2', formatErrors(avRes));
  }
}

async function step7ReviewAndBetaDetails(versionCtx) {
  console.log('\n--- 7. App Review Detail, Beta App Review Detail & Beta Localization ---');
  const desiredReview = {
    ...TARGET.reviewDetail,
    ...(contactPhone ? { contactPhone } : {}),
  };

  // 7a. App Store Review Detail
  if (versionCtx?.version) {
    const existing = versionCtx.reviewDetail;
    if (existing) {
      const patch = diffFields(existing.attributes, desiredReview);
      if (Object.keys(patch).length === 0) {
        record('unchanged', 'AppStoreReviewDetail', `contact=${existing.attributes.contactEmail}, phone=${existing.attributes.contactPhone ? 'present' : 'missing'}`);
      } else if (!existing.attributes?.contactPhone && !contactPhone) {
        record('warnings', 'AppStoreReviewDetail', 'ASC requires contactPhone (E.164, e.g. +1 ...) to update review contact fields');
        report.webUiRemaining.push('App Review Detail: fill contactPhone (and review notes/contact info) in ASC web UI, or re-run with --contact-phone "+1 ..."');
      } else if (!apply) {
        record('planned', `PATCH /v1/appStoreReviewDetails/${existing.id}`, `fields: ${Object.keys(patch).join(', ')}`);
      } else {
        const upd = await asc('PATCH', `/v1/appStoreReviewDetails/${existing.id}`, {
          data: { type: 'appStoreReviewDetails', id: existing.id, attributes: patch },
        });
        if (!upd.ok) {
          record('errors', `PATCH /v1/appStoreReviewDetails/${existing.id}`, formatErrors(upd));
        } else {
          record('updated', 'AppStoreReviewDetail', `fields: ${Object.keys(patch).join(', ')}`);
        }
      }
    } else if (!contactPhone) {
      record('warnings', 'AppStoreReviewDetail', 'Not created yet — ASC requires contactPhone (E.164, e.g. +1 ...) on POST /v1/appStoreReviewDetails');
      report.webUiRemaining.push('App Review Detail: provide contactPhone (plus contact info & review notes) in ASC web UI, or re-run with --apply --contact-phone "+1 ..."');
    } else if (!apply) {
      record('planned', 'POST /v1/appStoreReviewDetails', `contact=${desiredReview.contactEmail}, demoAccountRequired=false, contactPhone=provided`);
    } else {
      const createRd = await asc('POST', '/v1/appStoreReviewDetails', {
        data: {
          type: 'appStoreReviewDetails',
          attributes: desiredReview,
          relationships: {
            appStoreVersion: { data: { type: 'appStoreVersions', id: versionCtx.version.id } },
          },
        },
      });
      if (!createRd.ok) {
        record('errors', 'POST /v1/appStoreReviewDetails', formatErrors(createRd));
      } else {
        record('updated', 'AppStoreReviewDetail', `Created (id=${createRd.json?.data?.id}, contact=${desiredReview.contactEmail})`);
      }
    }
  }

  // 7b. Beta App Review Detail
  const betaRdRes = await asc('GET', `/v1/apps/${APP_ID}/betaAppReviewDetail`);
  if (betaRdRes.ok && betaRdRes.json?.data) {
    const betaRd = betaRdRes.json.data;
    const hasPhone = Boolean(betaRd.attributes?.contactPhone || contactPhone);
    const patch = diffFields(betaRd.attributes, desiredReview);
    if (Object.keys(patch).length === 0) {
      record('unchanged', 'BetaAppReviewDetail', `contact=${betaRd.attributes.contactEmail}, phone=${betaRd.attributes.contactPhone ? 'present' : 'missing'}`);
    } else if (!hasPhone) {
      record('warnings', 'BetaAppReviewDetail', 'ASC requires contactPhone (E.164, e.g. +1 ...) along with name/email on PATCH /v1/betaAppReviewDetails');
      report.webUiRemaining.push('Beta App Review Detail: fill contactPhone (plus contact info & review notes) in ASC web UI, or re-run with --apply --contact-phone "+1 ..."');
    } else if (!apply) {
      record('planned', `PATCH /v1/betaAppReviewDetails/${betaRd.id}`, `fields: ${Object.keys(patch).join(', ')}`);
    } else {
      const upd = await asc('PATCH', `/v1/betaAppReviewDetails/${betaRd.id}`, {
        data: { type: 'betaAppReviewDetails', id: betaRd.id, attributes: patch },
      });
      if (!upd.ok) {
        record('errors', `PATCH /v1/betaAppReviewDetails/${betaRd.id}`, formatErrors(upd));
      } else {
        record('updated', 'BetaAppReviewDetail', `fields: ${Object.keys(patch).join(', ')}`);
      }
    }
  } else {
    record('errors', 'Fetch betaAppReviewDetail', formatErrors(betaRdRes));
  }

  // 7c. Beta App Localization (en-US)
  const betaLocsRes = await asc('GET', `/v1/apps/${APP_ID}/betaAppLocalizations`);
  if (!betaLocsRes.ok) {
    record('errors', 'Fetch betaAppLocalizations', formatErrors(betaLocsRes));
    return;
  }
  const existingBetaLoc = (betaLocsRes.json?.data || []).find((l) => l.attributes?.locale === LOCALE);
  if (existingBetaLoc) {
    const { locale: _omit, ...desiredWithoutLocale } = TARGET.betaLocalization;
    const patch = diffFields(existingBetaLoc.attributes, desiredWithoutLocale);
    if (Object.keys(patch).length === 0) {
      record('unchanged', `BetaAppLocalization (${LOCALE})`, `feedbackEmail=${existingBetaLoc.attributes.feedbackEmail}`);
    } else if (!apply) {
      record('planned', `PATCH /v1/betaAppLocalizations/${existingBetaLoc.id}`, `fields: ${Object.keys(patch).join(', ')}`);
    } else {
      const upd = await asc('PATCH', `/v1/betaAppLocalizations/${existingBetaLoc.id}`, {
        data: { type: 'betaAppLocalizations', id: existingBetaLoc.id, attributes: patch },
      });
      if (!upd.ok) {
        record('errors', `PATCH /v1/betaAppLocalizations/${existingBetaLoc.id}`, formatErrors(upd));
      } else {
        record('updated', `BetaAppLocalization (${LOCALE})`, `fields: ${Object.keys(patch).join(', ')}`);
      }
    }
  } else if (!apply) {
    record('planned', 'POST /v1/betaAppLocalizations', `locale=${LOCALE}, feedbackEmail=${TARGET.betaLocalization.feedbackEmail}`);
  } else {
    const createBl = await asc('POST', '/v1/betaAppLocalizations', {
      data: {
        type: 'betaAppLocalizations',
        attributes: TARGET.betaLocalization,
        relationships: {
          app: { data: { type: 'apps', id: APP_ID } },
        },
      },
    });
    if (!createBl.ok) {
      record('errors', 'POST /v1/betaAppLocalizations', formatErrors(createBl));
    } else {
      record('updated', `BetaAppLocalization (${LOCALE})`, `Created (id=${createBl.json?.data?.id}, feedbackEmail=${TARGET.betaLocalization.feedbackEmail})`);
    }
  }
}

async function step8AuditScreenshotsAndPrivacy() {
  console.log('\n--- 8. Screenshot Display Types & App Privacy Audit (read-only) ---');
  const refRes = await asc('GET', '/v1/appAssetLibraryRefData');
  if (!refRes.ok) {
    record('warnings', 'AppAssetLibraryRefData', formatErrors(refRes));
  } else {
    const attrs = refRes.json?.data?.[0]?.attributes || {};
    const specsById = new Map((attrs.imageSpecs || []).map((s) => [s.specId, s]));
    const appShot = (attrs.placementTypes || []).find((p) => p.placementTypeId === 'APP_SCREENSHOT');
    const checks = [
      { label: 'iPhone 18 Pro (1206x2622)', w: 1206, h: 2622, legacyEnum: 'APP_IPHONE_61' },
      { label: 'iPad Pro 13-inch (2064x2752)', w: 2064, h: 2752, legacyEnum: 'APP_IPAD_PRO_3GEN_129' },
      { label: 'iPhone Duo Outer (1398x2034)', w: 1398, h: 2034, legacyEnum: 'APP_IPHONE_DUO' },
    ];
    for (const c of checks) {
      const matchedGroups = [];
      for (const mapping of (appShot?.specMappings || [])) {
        for (const sid of (mapping.specs || [])) {
          const spec = specsById.get(sid);
          if (spec?.dimensions?.minWidth === c.w && spec?.dimensions?.minHeight === c.h) {
            matchedGroups.push(`${mapping.placementGroupId} (${spec.shortName}, alphaAllowed=${spec.alphaAllowed})`);
          }
        }
      }
      console.log(`  ${c.label}: legacy=${c.legacyEnum} | AssetLibrary=${matchedGroups.join(', ') || 'none'}`);
    }
  }

  report.webUiRemaining.push('App Privacy (Nutrition Labels): no public ASC REST API endpoint exists; must be completed in ASC web UI');
  console.log('  App Privacy (Nutrition Labels): No public ASC REST API endpoint — must be completed in ASC web UI.');
}

async function main() {
  console.log(`Terrapin Tunnel ASC Release Metadata (${apply ? 'APPLY' : 'DRY-RUN'})`);
  await step1AppAttributes();
  const appInfo = await step2AppInfoAndCategories();
  await step3AgeRating(appInfo);
  const versionCtx = await step4And5VersionAndLocalization();
  await step6PricingAndAvailability();
  await step7ReviewAndBetaDetails(versionCtx);
  await step8AuditScreenshotsAndPrivacy();

  console.log('\n=== SUMMARY ===');
  console.log(`Updated:   ${report.updated.length}`);
  console.log(`Unchanged: ${report.unchanged.length}`);
  console.log(`Planned:   ${report.planned.length}`);
  console.log(`Warnings:  ${report.warnings.length}`);
  console.log(`Errors:    ${report.errors.length}`);
  if (report.webUiRemaining.length > 0) {
    console.log('\nRemaining for ASC Web UI:');
    for (const item of report.webUiRemaining) {
      console.log(`  - ${item}`);
    }
  }
  if (report.errors.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
