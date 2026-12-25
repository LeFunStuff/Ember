#!/usr/bin/env bash
# Build Ember APK on this VM. No Gradle: aapt2 + javac + d8 + zipalign +
# apksigner, same proven route as ~/workspace/tools/muse-panel/build.sh.
# Delivers to ~/workspace/your_files/ember/ember.apk
set -euo pipefail
cd "$(dirname "$0")"
export JAVA_HOME="$HOME/workspace/tools/jdk"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$HOME/workspace/tools/android-sdk/build-tools/34.0.0"
JAR="$HOME/workspace/tools/android-sdk/platforms/android-34/android.jar"
OUT_DIR="$HOME/workspace/your_files/ember"
mkdir -p "$OUT_DIR" build/classes build/dex build/res-compiled

# JS syntax check before packaging anything.
if command -v node >/dev/null 2>&1; then
  node --check assets/app.js
  echo "app.js syntax OK"
fi

# Compile resources (launcher icon) and link manifest + assets.
"$BT/aapt2" compile --dir res -o build/res-compiled/res.zip
"$BT/aapt2" link -o build/unsigned.apk -I "$JAR" \
  --manifest AndroidManifest.xml \
  -A assets \
  build/res-compiled/res.zip \
  --min-sdk-version 26 --target-sdk-version 34

"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 8 -target 8 -cp "$JAR" \
  -d build/classes \
  src/com/azure/ember/MainActivity.java

"$BT/d8" --lib "$JAR" --min-api 26 --output build/dex \
  $(find build/classes -name '*.class')
cd build/dex && zip -q ../unsigned.apk classes.dex && cd ../..

"$BT/zipalign" -f 4 build/unsigned.apk build/aligned.apk

# STABLE signing keystore: ember.keystore (local only, gitignored, never
# commit). It holds the SAME key as the original debug.keystore, so the
# cert fingerprint is unchanged and updates install over old builds.
# NEVER regenerate it — a new key means every phone must uninstall first.
# If missing, restore from backup; build refuses to silently make a new one.
KS="${EMBER_KEYSTORE:-ember.keystore}"
if [ ! -f "$KS" ]; then
  echo "ERROR: $KS missing. Restore the Ember signing keystore backup;" >&2
  echo "refusing to generate a new key (would break in-place updates)." >&2
  exit 1
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass "pass:${EMBER_KEYSTORE_PASS:-android}" \
  --out "$OUT_DIR/ember.apk" build/aligned.apk

"$BT/apksigner" verify --verbose "$OUT_DIR/ember.apk"
"$BT/aapt2" dump badging "$OUT_DIR/ember.apk" | sed -n '1,6p'
"$BT/aapt2" dump permissions "$OUT_DIR/ember.apk"
sha256sum "$OUT_DIR/ember.apk"
ls -lh "$OUT_DIR/ember.apk"
