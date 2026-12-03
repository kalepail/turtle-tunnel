#!/bin/bash
# Internal TestFlight build for Terrapin Tunnel. Archives Release, exports an
# App Store Connect .ipa, verifies its metadata/resources/entitlements, and uploads it.
#
# Usage:
#   ios/tools/testflight.sh [--no-upload] [--build N] [--allow-branch] [--local] [--external]
#
# Build number rule: CFBundleVersion = the git commit count of HEAD on main
# (`git rev-list --count HEAD`). Main only grows, so every upload has a strictly
# higher build number than the last; App Store Connect rejects duplicates.
#   --no-upload     stop after the export and checks (the .ipa stays in $OUT/export).
#   --build N       build number override (must be higher than the last upload).
#   --allow-branch  archive from a branch other than main.
#   --external      omit testFlightInternalTestingOnly (for external beta / App Review).
#   --local         no API key: development signing, export method "debugging".
#                   Proves archive/export/checks without a distribution cert. Never uploads.
#
# Credentials (kept outside git):
#   Looks for $ASC_ENV_FILE, then ~/.appstoreconnect/terrapintunnel.env,
#   ~/.appstoreconnect/tinyanvil.env, or ~/.appstoreconnect/bubbabird.env with:
#     ASC_KEY_ID=<key id>
#     ASC_ISSUER_ID=<issuer id>
#   and ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8 (Admin role required
#   for Apple cloud-managed distribution signing when no local Apple Distribution cert
#   is in the keychain). Key values are never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(cd .. && pwd)

UPLOAD=1 LOCAL=0 EXTERNAL=0 BUILD="" ALLOW_BRANCH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-upload) UPLOAD=0 ;;
    --local) LOCAL=1 UPLOAD=0 ;;
    --external) EXTERNAL=1 ;;
    --build) BUILD=${2:?--build needs a number}; shift ;;
    --allow-branch) ALLOW_BRANCH=1 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

TEAM=T4GBHCYB7P
BUNDLE_ID=com.tinyanvil.terrapintunnel

if [ "$LOCAL" = 0 ] && [ -n "$(git -C "$ROOT" status --porcelain)" ]; then
  echo "the worktree has uncommitted changes; commit them so the build number names one commit" >&2
  exit 1
fi

BRANCH=$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)
if [ "$LOCAL" = 0 ] && [ "$BRANCH" != main ] && [ "$ALLOW_BRANCH" = 0 ]; then
  echo "on branch '$BRANCH', not main: the build number (commit count) can collide with main's." >&2
  echo "Archive from main, or pass --allow-branch (and --build N higher than the last upload)." >&2
  exit 1
fi

BUILD=${BUILD:-$(git -C "$ROOT" rev-list --count HEAD)}
[[ "$BUILD" =~ ^[0-9]+$ ]] || { echo "build number must be a whole number: $BUILD" >&2; exit 2; }
VERSION=$(sed -nE 's/^ *MARKETING_VERSION: *"?([0-9.]+)"?.*/\1/p' project.yml | head -1)
SUFFIX=""; [ "$LOCAL" = 0 ] || SUFFIX=-local
OUT=${OUT:-$PWD/build/testflight/$VERSION-$BUILD$SUFFIX}
ARCHIVE=$OUT/TerrapinTunnel.xcarchive
mkdir -p "$OUT"

echo "==> Terrapin Tunnel $VERSION ($BUILD), $BRANCH at $(git -C "$ROOT" rev-parse --short HEAD), out $OUT"

AUTH=()
if [ "$LOCAL" = 0 ]; then
  ENV_FILE=""
  for candidate in "${ASC_ENV_FILE:-}" \
      "$HOME/.appstoreconnect/terrapintunnel.env" \
      "$HOME/.appstoreconnect/tinyanvil.env" \
      "$HOME/.appstoreconnect/bubbabird.env"; do
    if [ -n "$candidate" ] && [ -f "$candidate" ]; then
      ENV_FILE="$candidate"
      break
    fi
  done
  [ -n "$ENV_FILE" ] || {
    echo "missing App Store Connect env file (ASC_KEY_ID, ASC_ISSUER_ID) in ~/.appstoreconnect/" >&2
    exit 1
  }
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  : "${ASC_KEY_ID:?ASC_KEY_ID is not set in $ENV_FILE}" "${ASC_ISSUER_ID:?ASC_ISSUER_ID is not set in $ENV_FILE}"
  KEY="$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8"
  [ -f "$KEY" ] || { echo "missing key file ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8" >&2; exit 1; }
  AUTH=(-authenticationKeyPath "$KEY" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi

/opt/homebrew/bin/xcodegen generate --quiet

echo "==> archive (Release)"
rm -rf "${ARCHIVE:?}"
if ! xcodebuild archive \
    -project TerrapinTunnel.xcodeproj \
    -scheme TerrapinTunnel \
    -configuration Release \
    -destination generic/platform=iOS \
    -archivePath "$ARCHIVE" \
    -derivedDataPath "$OUT/dd" \
    -allowProvisioningUpdates \
    ${AUTH[@]+"${AUTH[@]}"} \
    CURRENT_PROJECT_VERSION="$BUILD" \
    > "$OUT/archive.log" 2>&1; then
  grep -E "error:" "$OUT/archive.log" | sort -u | head -20 >&2
  echo "archive failed; log: $OUT/archive.log" >&2
  exit 1
fi

echo "==> export ($([ "$LOCAL" = 1 ] && echo debugging || echo app-store-connect))"
OPTS=$OUT/ExportOptions.plist
if [ "$LOCAL" = 1 ]; then
  METHOD=debugging
  INTERNAL=""
else
  METHOD=app-store-connect
  if [ "$EXTERNAL" = 1 ]; then
    INTERNAL=""
  else
    INTERNAL="<key>testFlightInternalTestingOnly</key><true/>"
  fi
fi

cat > "$OPTS" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>$METHOD</string>
  <key>destination</key><string>export</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>$TEAM</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
  $INTERNAL
</dict>
</plist>
EOF

rm -rf "${OUT:?}/export"
if ! xcodebuild -exportArchive \
    -archivePath "$ARCHIVE" \
    -exportPath "$OUT/export" \
    -exportOptionsPlist "$OPTS" \
    -allowProvisioningUpdates \
    ${AUTH[@]+"${AUTH[@]}"} \
    > "$OUT/export.log" 2>&1; then
  grep -E "error" "$OUT/export.log" | sort -u | head -20 >&2
  echo "export failed; log: $OUT/export.log" >&2
  exit 1
fi
IPA=$(ls "$OUT"/export/*.ipa)

echo "==> check the .ipa"
CHECK=$OUT/check
rm -rf "${CHECK:?}"
mkdir -p "$CHECK"
unzip -q "$IPA" -d "$CHECK"
APP=$(ls -d "$CHECK"/Payload/*.app)
fail=0
expect() { # expect <what> <actual> <wanted>
  if [ "$2" = "$3" ]; then
    echo "  ok   $1 = $2"
  else
    echo "  FAIL $1 = '$2' (want '$3')"
    fail=1
  fi
}
info() { /usr/libexec/PlistBuddy -c "Print :$2" "$1/Info.plist" 2>/dev/null || true; }
ent() {
  codesign -d --entitlements - --xml "$1" > "$CHECK/ent.plist" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Print :$2" "$CHECK/ent.plist" 2>/dev/null || echo "(none)"
}

expect "app version" "$(info "$APP" CFBundleShortVersionString)" "$VERSION"
expect "app build" "$(info "$APP" CFBundleVersion)" "$BUILD"
expect "app bundle id" "$(info "$APP" CFBundleIdentifier)" "$BUNDLE_ID"
expect "app display name" "$(info "$APP" CFBundleDisplayName)" "Terrapin"
expect "ITSAppUsesNonExemptEncryption" "$(info "$APP" ITSAppUsesNonExemptEncryption)" "false"
expect "CADisableMinimumFrameDuration" "$(info "$APP" CADisableMinimumFrameDuration)" "true"
expect "CADisableMinimumFrameDurationOnPhone" "$(info "$APP" CADisableMinimumFrameDurationOnPhone)" "true"
expect "PrivacyInfo.xcprivacy" "$([ -f "$APP/PrivacyInfo.xcprivacy" ] && echo present || echo missing)" "present"
expect "seeds.json" "$([ -f "$APP/seeds.json" ] && echo present || echo missing)" "present"
expect "theme-1 m4a" "$([ -f "$APP/theme-1-endless-bit-runner-v1.m4a" ] && echo present || echo missing)" "present"
expect "theme-2 m4a" "$([ -f "$APP/theme-2-magenta-panic-runner-v1.m4a" ] && echo present || echo missing)" "present"
expect "Assets.car" "$([ -f "$APP/Assets.car" ] && echo present || echo missing)" "present"

# Check required-reason APIs referenced by the binary (all must be declared in PrivacyInfo.xcprivacy).
REQ_APIS=$({ nm -u "$APP/TerrapinTunnel"; strings -a "$APP/TerrapinTunnel"; } \
  | grep -oE 'NSUserDefaults|NSURL[A-Za-z]*DateKey|NSFile[A-Za-z]*Date|systemUptime|_mach_absolute_time|_stat\$|_fstat|_getattrlist|_statfs|NSURLVolumeAvailableCapacity[A-Za-z]*|NSFileSystem[A-Za-z]*Size|activeInputModes' \
  | sort -u | tr '\n' ' ' | sed 's/ $//' || true)
echo "  info required-reason API symbols: ${REQ_APIS:-none}"

if [ "$LOCAL" = 0 ]; then
  expect "get-task-allow" "$(ent "$APP" get-task-allow)" "false"
  expect "beta-reports-active" "$(ent "$APP" beta-reports-active)" "true"
fi

[ "$fail" = 0 ] || { echo "the .ipa failed its checks; not uploading" >&2; exit 1; }
shasum -a 256 "$IPA" | tee "$OUT/ipa.sha256"

if [ "$UPLOAD" = 0 ]; then
  echo "==> stopped before upload: $IPA"
  exit 0
fi

echo "==> upload to App Store Connect"
if ! xcrun altool --upload-app -f "$IPA" -t ios \
    --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" --p8-file-path "$KEY" \
    --output-format normal > "$OUT/upload.log" 2>&1; then
  tail -25 "$OUT/upload.log" >&2
  echo "upload failed; log: $OUT/upload.log" >&2
  exit 1
fi
tail -5 "$OUT/upload.log"
echo "==> uploaded Terrapin Tunnel $VERSION ($BUILD). It shows in TestFlight after Apple's processing (about 5-30 min)."
