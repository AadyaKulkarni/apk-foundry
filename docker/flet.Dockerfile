# syntax=docker/dockerfile:1
# Build image for Flet (Python) projects: the Android image plus Flutter, a second JDK
# and everything `flet build apk` would otherwise download.
#
#   docker build -f docker/flet.Dockerfile --build-context sample=samples/hello-flet \
#     -t apk-foundry/flet-builder:m5 docker

ARG BASE=apk-foundry/android-builder:m5

FROM eclipse-temurin:21-jdk-noble@sha256:94b1944cddd1829ecf6adec6f7b0dd9eb8727320d91309cf053ee9429baf5630 AS jdk21

FROM ${BASE} AS tools
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 python3-venv xz-utils \
 && rm -rf /var/lib/apt/lists/*
# Flet insists on JDK 21; the Android image keeps 17 for everything else.
COPY --from=jdk21 /opt/java/openjdk /opt/jdk21

# What Flutter 3.50 and Flet 1.2 ask the SDK for.
RUN yes | sdkmanager --licenses > /dev/null \
 && sdkmanager "platforms;android-34" "platforms;android-35" "build-tools;34.0.0" "ndk;28.2.13676358" "cmake;3.22.1" \
 && chmod -R a+rX "$ANDROID_HOME"

RUN python3 -m venv /opt/flet-venv \
 && /opt/flet-venv/bin/pip install --no-cache-dir flet-cli==1.2.2 flet==1.2.2

# Build the sample once as the build user, so Flutter, the Python runtime for Android,
# the pub packages and the Gradle distribution end up in its home directory.
FROM tools AS warmup
ARG FLUTTER_VERSION=3.50.4
ARG FLUTTER_SHA256=42e2c5ae1fb14b1653570b17d5f7b30d11cc3fb412d03e695ef8150bb8abf468
RUN curl -fsSL -o /tmp/flutter.tar.xz \
      "https://storage.googleapis.com/flutter_infra_release/releases/stable/linux/flutter_linux_${FLUTTER_VERSION}-stable.tar.xz" \
 && echo "${FLUTTER_SHA256}  /tmp/flutter.tar.xz" | sha256sum -c - \
 && mkdir -p /home/builder/flutter \
 && tar -xf /tmp/flutter.tar.xz -C /home/builder/flutter \
 && mv /home/builder/flutter/flutter "/home/builder/flutter/${FLUTTER_VERSION}" \
 && rm /tmp/flutter.tar.xz \
 && chown -R builder:builder /home/builder
COPY --from=sample --chown=10001:10001 . /tmp/sample
USER 10001:10001
RUN export HOME=/home/builder JAVA_HOME=/opt/jdk21 PATH=/home/builder/flutter/${FLUTTER_VERSION}/bin:$PATH \
 && unset GRADLE_RO_DEP_CACHE \
 && mkdir -p "$GRADLE_USER_HOME" \
 && printf 'org.gradle.daemon=false\norg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g\n' > "$GRADLE_USER_HOME/gradle.properties" \
 && git config --global --add safe.directory '*' \
 && cd /tmp/sample \
 && n=0; until timeout -k 30 1800 /opt/flet-venv/bin/flet build apk --yes --no-rich-output --arch arm64-v8a; do \
      n=$((n+1)); [ "$n" -ge 3 ] && exit 1; \
      echo "warm-up build failed (attempt $n). A package registry may be unreachable; retrying in 60s."; \
      sleep 60; \
    done
USER root
# The dependency cache is shared and read-only. The rest of the home directory is kept
# as a seed that each build links into its own empty home, at the same paths.
RUN mkdir -p /opt/flet-cache \
 && cp -a /home/builder/.gradle/caches/modules-2 /opt/flet-cache/ \
 && find /opt/flet-cache -name '*.lock' -delete \
 && rm -f /opt/flet-cache/modules-2/gc.properties \
 && rm -rf /home/builder/.gradle/caches /home/builder/.gradle/daemon /home/builder/.gradle/gradle.properties \
      /home/builder/java /home/builder/flutter/*/bin/cache/lockfile \
 && find /home/builder/.gradle/wrapper -name '*.lck' -delete \
 && find /home/builder/.gradle/wrapper -name '*.zip' -delete \
 && rm -rf /home/builder/.pub-cache/hosted/pub.dev/serious_python_android-*/android/src/main/assets \
      /home/builder/.pub-cache/hosted/pub.dev/serious_python_android-*/android/src/main/jniLibs \
 && rm -rf /home/builder/flutter/*/packages/flutter_tools/gradle/build \
      /home/builder/flutter/*/packages/flutter_tools/gradle/.gradle /home/builder/flutter/*/packages/flutter_tools/gradle/.kotlin \
 && mv /home/builder /opt/flet-seed \
 && chown -R root:root /opt/flet-seed \
 && chmod -R a+rX /opt/flet-seed \
 && test -n "$(find /opt/flet-seed -name 'python-android-dart-*-arm64-v8a.tar.gz')" \
 && test -n "$(find /opt/flet-seed -name 'libdart_bridge-android-arm64-v8a-py*.so')" \
 && du -sh /opt/flet-seed /opt/flet-cache

FROM tools
RUN rm -rf /opt/dep-cache
COPY --from=warmup /opt/flet-cache /opt/dep-cache
COPY --from=warmup /opt/flet-seed /opt/flet-seed
USER 10001:10001
