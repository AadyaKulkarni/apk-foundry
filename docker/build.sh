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

[[ -f $INPUT/settings.gradle || -f $INPUT/settings.gradle.kts ]] \
  || fail "no settings.gradle or settings.gradle.kts at the project root" 64

mkdir -p "$WORK" "$GRADLE_USER_HOME"
# Copy the source, leaving out local build output and machine-specific files.
tar -C "$INPUT" --anchored --no-wildcards-match-slash \
    --exclude=./.git --exclude=./.gradle --exclude=./local.properties \
    --exclude=./build --exclude='./*/build' \
    -cf - . | tar -C "$WORK" -xf -

# The user-home properties file overrides the project's own settings.
cat > "$GRADLE_USER_HOME/gradle.properties" <<PROPS
org.gradle.daemon=false
org.gradle.workers.max=2
org.gradle.jvmargs=-Xmx2g -XX:MaxMetaspaceSize=768m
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

# release APKs come out unsigned; the signer adds the signature outside the sandbox.
case ${VARIANT:-debug} in
  debug) task=assembleDebug ;;
  release) task=assembleRelease ;;
  *) fail "unknown build variant" 64 ;;
esac

args=(-p "$WORK" --no-daemon --console=plain)
[[ ${OFFLINE:-1} == 1 ]] && args+=(--offline)

# The submitted Gradle wrapper is deliberately ignored (docs/decisions/0002).
gradle "${args[@]}" "$task" || fail "Gradle build failed" 65

mapfile -t apks < <(find "$WORK" -type f -path '*/build/outputs/apk/*' -name '*.apk')
(( ${#apks[@]} > 0 )) || fail "build succeeded but produced no APK" 65

for apk in "${apks[@]}"; do
  if [[ $task == assembleDebug ]]; then
    "$ANDROID_HOME/build-tools/36.0.0/apksigner" verify "$apk" || fail "APK signature check failed" 65
  fi
  cp "$apk" "$OUT/"
done
