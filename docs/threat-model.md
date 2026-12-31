# Threat model

## Assumption

Every submitted project is hostile. Gradle build scripts and npm lifecycle scripts are arbitrary code, so "building" means running a stranger's program.

## What we protect

The host, other users' builds, the network around the host, the dependency cache, and signing keys.

## Trust boundaries

| Trusted | Not trusted |
|---|---|
| API, worker, Postgres, Redis, runner script, Docker daemon, egress proxy, image build | Submitted source, everything that runs in the build container, every file and status it reports |

## Threats, controls and evidence

Each row marked "attack test" is run by `tests/milestone2.ps1` from inside a real Gradle build.

| Threat | Control | Evidence |
|---|---|---|
| Modify the system, SDK, source or cache | Read-only root and input, root-owned cache | Attack test |
| Gain privileges | Non-root, no capabilities, `no-new-privileges`, no Docker socket | Attack test |
| Kernel escape | gVisor (`-Runtime runsc`) | Suite runs under gVisor; no kernel exploit is attempted |
| Fill the disk | Size-capped in-memory filesystems | Attack test |
| Fill the disk with logs | Docker log rotation, 10 MB | Attack test |
| Exhaust memory | Memory limit, no swap | Attack test |
| Fork bomb | Process limit | Attack test |
| Never finish | Host-side timeout | Attack test |
| Exhaust CPU | CPU limit | Configured, **not attack-tested** |
| Reach the internet, cloud metadata or host services | No network, or a private network with a registry-only proxy | Attack test |
| Smuggle files out as artifacts | Only regular `.apk` files with plain names are copied, then hash-checked | Attack test |

## The platform (API and worker)

| Threat | Control | Evidence |
|---|---|---|
| Zip path traversal, links, zip bombs | Names validated, links refused, real bytes counted against a cap | Unit tests |
| Commas in a folder name changing Docker mount options | Refused by the API and the runner | Unit test (API) |
| Making the server fetch internal addresses | Only `https://github.com/owner/repo`, downloaded from a fixed host, no redirects | Unit tests |
| Reading another user's job | Every route checks the owner and answers 404 | Integration test |
| Cross-site requests | `SameSite=Strict`, `HttpOnly` cookie and an `Origin` check | Integration test |
| Flooding the queue | Limit of unfinished builds per user; upload size limit | Integration test |
| Secrets printed by a build | Common patterns removed before storing; the runner's raw logs are deleted | Unit and integration tests. **Pattern matching misses things** |
| Script injection from log text | Inserted as text only, plus a Content Security Policy | Code review; **no hostile-log browser test** |
| Running without gVisor on a network | The API refuses to listen beyond this machine unless overridden | **Not tested** |
| Guessing tokens | Long tokens; sign-in attempts limited | **Not tested**; bearer requests are not rate limited |

The API serves plain HTTP. Put TLS in front of it before anything but `localhost`, and set `APKF_SECURE_COOKIE=1`.

## Signing

| Threat | Control | Evidence |
|---|---|---|
| A build reads a signing key | Keys never enter build containers; the runner is not given the master key | End-to-end test: a build script prints its environment |
| Keys read from the database | AES-256-GCM, with the master key kept in the signer's own file | Unit test |
| One user's key row used for another | Owner and package are bound into the encryption | Unit and integration tests |
| A hostile APK attacks a tool while the key is loaded | The manifest is read and the file aligned in a container without the key; both containers have no network | Design; **no hostile APK is tried** |
| A user obtains another's signature | Keys are chosen by owner and package name | Integration test |
| Unsigned output downloaded as if finished | Only `COMPLETED` jobs list or serve files | Integration test |

Limits: the signer, worker and API run on one machine as one operating system user. Anyone who controls that user, or the Docker daemon, can read `.env.signer` or a key while it is in use. A real deployment should put the signer on its own host.

## Behaviour differences under gVisor

- The process limit covers the whole sandbox, so a fork bomb kills the sandbox (exit 70) instead of being refused fork by fork.
- Running out of memory may kill only the offending process or the whole sandbox (exit 137).
- Docker's DNS is unreachable, so builds are given the proxy's IP address.

## Remaining risks

- **Without gVisor the host kernel is shared.** This includes Docker Desktop on Windows as used here. Do not build strangers' code there.
- A build can lie about its own result, because the exit status is written inside the sandbox. It cannot affect other builds. The signer reads each APK's package name itself.
- Allowed registries accept requests from anyone, so a build can leak small amounts of its own data in request paths.
- Packages from public registries are not vetted.
- The npm registry is on the allow-list for every build. A build holding its own npm token could publish data there.
- Flet builds can also reach PyPI, its file host, Flet's package index (with the storage host behind it) and pub.dev. Each accepts uploads from its own account holders, so a build carrying a token could publish data there. A test checks that other builds cannot reach them.
- Flet installs Python packages during the build, and a package may run code while installing. It runs inside the same sandbox.
- Expo and Flet builds get more memory (10 and 12 GB), disk and processes. The same sandbox rules apply, but the attack tests run only in the Android image with its smaller limits.
- The Docker daemon and host operating system are outside this model. Keep them patched.
- These tests cover a fixed list of attacks. Passing them is not proof of security.
