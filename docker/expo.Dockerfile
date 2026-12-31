# syntax=docker/dockerfile:1
# Build image for Expo projects: the Android image plus Node and the native toolchain.
# Versions are the ones Expo SDK 58 (React Native 0.88) is built with.
#
#   docker build -f docker/expo.Dockerfile --build-context sample=samples/hello-expo \
#     -t apk-foundry/expo-builder:m5 docker

ARG BASE=apk-foundry/android-builder:m5

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node

FROM ${BASE} AS tools
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN yes | sdkmanager --licenses > /dev/null \
 && sdkmanager "build-tools;37.0.0" "ndk;27.1.12297006" "cmake;3.22.1" "cmake;3.30.5" \
 && chmod -R a+rX "$ANDROID_HOME"

# React Native is tested with this Gradle, so Expo builds use it instead of the image's newer one.
ARG EXPO_GRADLE_VERSION=9.4.1
ARG EXPO_GRADLE_SHA256=2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb
RUN curl -fsSL -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-${EXPO_GRADLE_VERSION}-bin.zip" \
 && echo "${EXPO_GRADLE_SHA256}  /tmp/gradle.zip" | sha256sum -c - \
 && unzip -q /tmp/gradle.zip -d /opt \
 && mv "/opt/gradle-${EXPO_GRADLE_VERSION}" /opt/gradle-expo \
 && rm /tmp/gradle.zip

# The template `expo prebuild` copies, pinned so that a build does not download it.
ARG EXPO_TEMPLATE_VERSION=58.0.41
ARG EXPO_TEMPLATE_SHA512=9ad73c57dcbe0ad0069d3bcba49621b110adee71ea4fc4651649ce193aa65a07b6949cb3eb458668068b40cf7b2b22a10f8cb2eb7a849df188a24f04c84063e6
RUN mkdir /opt/expo \
 && cd /opt/expo \
 && npm pack "expo-template-bare-minimum@${EXPO_TEMPLATE_VERSION}" \
 && mv expo-template-bare-minimum-*.tgz template.tgz \
 && echo "${EXPO_TEMPLATE_SHA512}  template.tgz" | sha512sum -c - \
 && rm -rf /root/.npm

# Build the sample app once so the common Gradle dependencies are already on disk.
FROM tools AS warmup
COPY --from=sample . /tmp/sample
RUN cd /tmp/sample \
 && export CI=1 EXPO_NO_TELEMETRY=1 \
 && n=0; until timeout -k 30 900 npm ci --no-audit --no-fund; do \
      n=$((n+1)); [ "$n" -ge 3 ] && exit 1; \
      echo "npm ci failed (attempt $n); retrying in 60s."; sleep 60; \
    done \
 && EXPO_OFFLINE=1 npx --no-install expo prebuild --platform android --no-install --template /opt/expo/template.tgz \
 && n=0; until timeout -k 30 1800 env -u GRADLE_RO_DEP_CACHE NODE_ENV=production /opt/gradle-expo/bin/gradle -p android -g /tmp/gradle-home \
      --no-daemon --console=plain '-Dorg.gradle.jvmargs=-Xmx3g -XX:MaxMetaspaceSize=1g' -PreactNativeArchitectures=arm64-v8a,armeabi-v7a assembleRelease; do \
      n=$((n+1)); [ "$n" -ge 3 ] && exit 1; \
      echo "warm-up build failed (attempt $n). A package registry may be unreachable; retrying in 60s."; \
      sleep 60; \
    done \
 && mkdir -p /opt/expo-cache \
 && cp -a /tmp/gradle-home/caches/modules-2 /opt/expo-cache/ \
 && find /opt/expo-cache -name '*.lock' -delete \
 && rm -f /opt/expo-cache/modules-2/gc.properties

FROM tools
# Root-owned, so a build (running as uid 10001) cannot poison it for the next one.
RUN rm -rf /opt/dep-cache
COPY --from=warmup /opt/expo-cache /opt/dep-cache
USER 10001:10001
