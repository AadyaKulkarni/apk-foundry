# 0010: A third image for Flet builds, filled by a warm-up build

**Decision.** Flet (Python) projects build in a third image: the Android image plus Flutter 3.50.4, JDK 21 and Flet 1.2.2. While the image is made, it builds the sample app once, and what that build downloaded is kept as a seed. Each real build fills its empty home directory from the seed: links for large files, copies for small ones. APKs contain `arm64-v8a` code only, with Python 3.14.

The egress proxy has a second configuration that adds PyPI, pub.dev and Flet's package index. Only Flet builds get it.

**Why.** Without the seed, a build would download Flutter and more from hosts that are not package registries. Flet's Python plugin also asks GitHub for its runtime on every build, even when a copy is cached, so the build points it at the copy in the image and GitHub stays blocked.

**Cost.** The largest image by far. Three more registries are reachable by Flet builds. The seed has to be rebuilt for every Flet or Flutter upgrade, and a plugin that writes somewhere new can break it.

**Rejected.** Allowing GitHub and Google's download hosts (anyone can publish to GitHub, so that is an open door out); a writable cache shared between builds (one build could poison the next); running `flet build` outside the sandbox.

**Not done.** Python and Dart packages the sample does not use are downloaded by every build.
