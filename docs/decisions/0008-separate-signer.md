# 0008: A separate signer, with tools in throwaway containers

**Decision.** Builds produce unsigned APKs. A signer process, the only one given the master key, signs them. Keys are per user and package name, stored encrypted (AES-256-GCM) in Postgres. Android tools run in containers with no network: one reads and aligns the APK with no key present, a second signs.

**Why.** Build containers run hostile code and must never be able to reach a key. A stable key per package lets app updates install.

**Cost.** A third process to run, several containers per APK, and a master key the operator must back up.

**Rejected.** Signing in the build container (the build could read the key); signing in the worker or API (more code with access to keys); a cloud key service or hardware module (costs money, and would not work offline).
