# 0002: Use the image's Gradle, not the project's wrapper

**Decision.** `gradlew` and `gradle-wrapper.properties` in a submission are ignored.

**Why.** The wrapper is submitted code that downloads a distribution from a submitted URL. Pinning Gradle in the image, with a checksum, is predictable and works offline.

**Cost.** Projects that need an older Gradle or Android Gradle plugin can fail. A later milestone can offer several toolchain images.
