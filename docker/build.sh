#!/usr/bin/env bash
# Runs inside the build container.
# Exit codes: 0 ok, 64 unbuildable input, 65 build failed.
set -Eeuo pipefail

INPUT=/input
WORK=/work/project
OUT=/out
STATUS=/tmp/apkf.status

# The work directories live in memory and vanish when the container stops. With
# HOLD=1 the container stays up after finishing so the runner can read results.
finish() {
  local code=$?
  echo "$code" > "$STATUS"
  if [[ ${HOLD:-0} == 1 ]]; then exec sleep infinity; fi
  exit "$code"
}
trap finish EXIT

fail() { echo "error: $1" >&2; exit "$2"; }

# An Expo project has no Gradle files until `expo prebuild` writes them.
if [[ -f $INPUT/settings.gradle || -f $INPUT/settings.gradle.kts ]]; then
  kind=gradle
elif [[ -f $INPUT/package.json ]] && command -v node > /dev/null \
  && node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "")); process.exit(p.dependencies?.expo ? 0 : 1)' "$INPUT/package.json"; then
  kind=expo
elif command -v flet > /dev/null || [[ -x /opt/flet-venv/bin/flet ]] \
  && grep -qsiE '(^|["'"'"'[:space:]])flet([^a-z0-9_-]|$)' "$INPUT/pyproject.toml" "$INPUT/requirements.txt"; then
  kind=flet
else
  fail "no settings.gradle or settings.gradle.kts at the project root" 64
fi
[[ $kind == gradle || ${OFFLINE:-1} == 0 ]] \
  || fail "Expo and Flet projects need access to the package registries" 64

echo "project kind: $kind"

mkdir -p "$WORK" "$GRADLE_USER_HOME"
# Copy the source, leaving out local build output and machine-specific files.
if [[ $kind == gradle ]]; then
  skip=(--exclude=./.git --exclude=./.gradle --exclude=./local.properties
    --exclude=./build --exclude='./*/build')
elif [[ $kind == flet ]]; then
  skip=(--exclude=./.git --exclude=./build --exclude=./.venv --exclude=./venv)
else
  skip=(--exclude=./.git --exclude=./node_modules --exclude='./*/node_modules' --exclude=./.expo
    --exclude=./android/.gradle --exclude=./android/build --exclude=./android/local.properties
    --exclude=./android/app/build --exclude=./android/app/.cxx)
fi
tar -C "$INPUT" --anchored --no-wildcards-match-slash "${skip[@]}" -cf - . | tar -C "$WORK" -xf -

if [[ $kind == gradle ]]; then
  workers=2 heap=2g metaspace=768m
else
  workers=${CPUS:-2} heap=3g metaspace=1g
fi

# The user-home properties file overrides the project's own settings.
cat > "$GRADLE_USER_HOME/gradle.properties" <<PROPS
org.gradle.daemon=false
org.gradle.workers.max=$workers
org.gradle.jvmargs=-Xmx$heap -XX:MaxMetaspaceSize=$metaspace
kotlin.compiler.execution.strategy=in-process
android.builder.sdkDownload=false
PROPS

if [[ -n ${PROXY_HOST:-} ]]; then
  cat >> "$GRADLE_USER_HOME/gradle.properties" <<PROPS
systemProp.http.proxyHost=$PROXY_HOST
systemProp.http.proxyPort=3128
systemProp.https.proxyHost=$PROXY_HOST
systemProp.https.proxyPort=3128
PROPS
fi

# The submitted Gradle wrapper is deliberately ignored (docs/decisions/0002).
if [[ $kind == gradle ]]; then
  # release APKs come out unsigned; the signer adds the signature outside the sandbox.
  case ${VARIANT:-debug} in
    debug) task=assembleDebug ;;
    release) task=assembleRelease ;;
    *) fail "unknown build variant" 64 ;;
  esac
  project=$WORK
  run_gradle=(gradle)
elif [[ $kind == expo ]]; then
  export CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 \
    npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false \
    npm_config_cache="$HOME/.npm" \
    npm_config_proxy="http://$PROXY_HOST:3128" npm_config_https_proxy="http://$PROXY_HOST:3128"

  cd "$WORK"
  if [[ -f package-lock.json || -f npm-shrinkwrap.json ]]; then
    install=(npm ci)
  elif [[ -f yarn.lock || -f pnpm-lock.yaml || -f bun.lock || -f bun.lockb ]]; then
    fail "only npm is supported: add a package-lock.json" 64
  else
    install=(npm install)
  fi
  "${install[@]}" || fail "npm could not install the dependencies" 65

  # A committed android folder is built as it is.
  if [[ ! -f android/settings.gradle && ! -f android/settings.gradle.kts ]]; then
    npx --no-install expo prebuild --platform android --no-install --template /opt/expo/template.tgz \
      || fail "expo prebuild failed" 65
  fi

  # A debug build would need a development server, so Expo apps are always release builds.
  task=assembleRelease
  project=$WORK/android
  # Phone processors only; this also halves the native compile time.
  run_gradle=(/opt/gradle-expo/bin/gradle '-PreactNativeArchitectures=arm64-v8a,armeabi-v7a')
  export NODE_ENV=production
  # Native compilers start one job per visible processor, and each needs memory.
  if (( $(nproc) > ${CPUS:-2} )) && taskset -c "0-$(( ${CPUS:-2} - 1 ))" true 2> /dev/null; then
    run_gradle=(taskset -c "0-$(( ${CPUS:-2} - 1 ))" "${run_gradle[@]}")
  fi
fi

if [[ $kind == flet ]]; then
  # Flutter and its tools write into their own folders, so the home directory is
  # filled from the image's seed: links for the big files, which are only read, and
  # real copies of the small ones, which get rewritten.
  cp -as /opt/flet-seed/. "$HOME/"
  (cd /opt/flet-seed && find . -type f -size -1024k -print0 | xargs -0 cp --parents --remove-destination -t "$HOME/")
  echo "home folder prepared: $(du -sm "$HOME" | cut -f1) MB"

  # The Python plugin would ask GitHub for its runtime on every build, even with a cached
  # copy. Pointing it at the copies in the image skips that, so GitHub stays blocked.
  dist=$(find /opt/flet-seed -name 'python-android-dart-*-arm64-v8a.tar.gz' -print -quit)
  bridge=$(find /opt/flet-seed -name 'libdart_bridge-android-arm64-v8a-py*.so' -print -quit)
  [[ -n $dist && -n $bridge ]] || fail "the build image is missing the Python runtime for Android" 70
  export SERIOUS_PYTHON_BUILD_DIST=${dist%/*} SERIOUS_PYTHON_DART_BRIDGE_DIST=${bridge%/*}

  flutter=("$HOME"/flutter/*)
  export PATH="${flutter[0]}/bin:$PATH" JAVA_HOME=/opt/jdk21 PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 \
    HTTP_PROXY="http://$PROXY_HOST:3128" HTTPS_PROXY="http://$PROXY_HOST:3128" \
    http_proxy="http://$PROXY_HOST:3128" https_proxy="http://$PROXY_HOST:3128"
  git config --global --add safe.directory '*'
  cd "$WORK"
  /opt/flet-venv/bin/flet build apk --yes --no-rich-output --arch arm64-v8a || fail "flet build failed" 65
  project=$WORK
  task=flet
else
  args=(-p "$project" --no-daemon --console=plain)
  [[ ${OFFLINE:-1} == 1 ]] && args+=(--offline)

  "${run_gradle[@]}" "${args[@]}" "$task" || fail "Gradle build failed" 65
fi

# Includes memory-backed files. Not available in every sandbox.
if peak=$(cat /sys/fs/cgroup/memory.peak 2> /dev/null); then
  echo "peak memory: $(( peak / 1048576 )) MiB"
fi

# Flet puts its own copy of the APK in build/apk.
output='*/build/outputs/apk/*'
[[ $kind == flet ]] && output="$WORK/build/apk/*"
mapfile -t apks < <(find "$project" -type f -path "$output" -not -path '*/node_modules/*' -name '*.apk')
(( ${#apks[@]} > 0 )) || fail "build succeeded but produced no APK" 65

for apk in "${apks[@]}"; do
  if [[ $task == assembleDebug ]]; then
    "$ANDROID_HOME/build-tools/36.0.0/apksigner" verify "$apk" || fail "APK signature check failed" 65
  fi
  cp "$apk" "$OUT/"
done
