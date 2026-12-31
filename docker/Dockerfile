# syntax=docker/dockerfile:1
# Android build image. x86_64 only: Google's aapt2 is not published for arm64 Linux.

FROM eclipse-temurin:17-jdk-noble@sha256:e1023fefc4dc08fe5d48911edd23a43534c131cd06565857761a6485c59066c4 AS sdk

ARG ACCEPT_ANDROID_SDK_LICENSE=no
ARG GRADLE_VERSION=9.9.4
ARG GRADLE_SHA256=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b
ARG CMDLINE_TOOLS_BUILD=17093898
ARG CMDLINE_TOOLS_SHA1=004febf4fc1c08a429c3a8bb9811ce5b48c69652

ENV ANDROID_HOME=/opt/android-sdk
ENV PATH=/opt/gradle/bin:/opt/android-sdk/cmdline-tools/latest/bin:$PATH

RUN test "$ACCEPT_ANDROID_SDK_LICENSE" = "yes" || { \
      echo "Read https://developer.android.com/studio/terms and, if you agree, pass --build-arg ACCEPT_ANDROID_SDK_LICENSE=yes"; \
      exit 1; }

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl unzip \
 && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL -o /tmp/gradle.zip "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
 && echo "${GRADLE_SHA256}  /tmp/gradle.zip" | sha256sum -c - \
 && unzip -q /tmp/gradle.zip -d /opt \
 && mv "/opt/gradle-${GRADLE_VERSION}" /opt/gradle \
 && rm /tmp/gradle.zip

RUN curl -fsSL -o /tmp/tools.zip "https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_BUILD}_latest.zip" \
 && echo "${CMDLINE_TOOLS_SHA1}  /tmp/tools.zip" | sha1sum -c - \
 && mkdir -p "$ANDROID_HOME/cmdline-tools" \
 && unzip -q /tmp/tools.zip -d "$ANDROID_HOME/cmdline-tools" \
 && mv "$ANDROID_HOME/cmdline-tools/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest" \
 && rm /tmp/tools.zip

RUN yes | sdkmanager --licenses > /dev/null \
 && sdkmanager "platform-tools" "platforms;android-36" "platforms;android-37.0" "build-tools;36.0.0" \
 && chmod -R a+rX "$ANDROID_HOME"

# Build a throwaway project once so common dependencies are already on disk. The heap is
# pinned: Gradle otherwise takes a quarter of the container's memory, and lint analysis
# runs out of heap on a machine that has given Docker only a gigabyte or two.
FROM sdk AS warmup
COPY warmup /tmp/warmup
# Retried, with a time limit on each attempt: this step depends on Maven Central and
# Google's repository being up. An outage lasting a minute should not fail the image
# build, and a connection that hangs should not hold the whole job until it is killed.
RUN n=0; until timeout -k 30 900 gradle -p /tmp/warmup -g /tmp/gradle-home --no-daemon --console=plain \
      '-Dorg.gradle.jvmargs=-Xmx3g -XX:MaxMetaspaceSize=768m' assembleDebug assembleRelease; do \
      n=$((n+1)); [ "$n" -ge 3 ] && exit 1; \
      echo "warm-up build failed (attempt $n). A package registry may be unreachable; retrying in 60s."; \
      sleep 60; \
    done \
 && mkdir -p /opt/dep-cache \
 && cp -a /tmp/gradle-home/caches/modules-2 /opt/dep-cache/ \
 && find /opt/dep-cache -name '*.lock' -delete \
 && rm -f /opt/dep-cache/modules-2/gc.properties

FROM sdk
# Root-owned, so a build (running as uid 10001) cannot poison it for the next one.
COPY --from=warmup /opt/dep-cache /opt/dep-cache
RUN useradd --uid 10001 --create-home builder \
 && mkdir -p /work /out \
 && chown builder:builder /work /out
COPY --chmod=0755 build.sh /usr/local/bin/apk-build
ENV GRADLE_RO_DEP_CACHE=/opt/dep-cache
ENV GRADLE_USER_HOME=/home/builder/.gradle
ENV ANDROID_USER_HOME=/home/builder/.android
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/apk-build"]
