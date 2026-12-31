# 0009: A separate image for Expo builds

**Decision.** Expo projects build in a second image that adds Node, the NDK, CMake and the Gradle version React Native uses, to the Android image. The build installs npm packages, runs `expo prebuild` from a template baked into the image, then runs Gradle. APKs contain ARM code only (`arm64-v8a`, `armeabi-v7a`). Only Expo SDK 58 is accepted.

**Why.** The native toolchain is several gigabytes that Android-only users do not need. One SDK version means the image holds exactly the tools that were tested. A pinned template makes the generated Android project repeatable.

**Cost.** A second large image to build and keep current. x86 emulators cannot run these APKs. Older Expo projects are refused until the image supports them.

**Rejected.** One image for everything; installing the NDK during a build (slow, and it would open the network to more hosts); running the project's own Gradle wrapper (see 0002).

**Not done.** npm packages are not cached between builds, so each build downloads them again. A shared npm cache that one build cannot poison would need its own design.
