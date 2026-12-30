# Threat model

## Assumption

Every submitted project is hostile. Gradle build scripts are arbitrary code, so "building" means running a stranger's program.

## What we protect

The host, other users' builds, the network around the host, the dependency cache, and (from Milestone 4) signing keys.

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

## Behaviour differences under gVisor

- The process limit covers the whole sandbox, so a fork bomb kills the sandbox (exit 70) instead of being refused fork by fork.
- Running out of memory may kill only the offending process or the whole sandbox (exit 137).
- Docker's DNS is unreachable, so builds are given the proxy's IP address.

## Remaining risks

- **Without gVisor the host kernel is shared.** This includes Docker Desktop on Windows as used here. Do not build strangers' code there.
- A build can lie about its own result, because the exit status is written inside the sandbox. It cannot affect other builds. The signer must inspect each APK itself (Milestone 4).
- Allowed registries accept requests from anyone, so a build can leak small amounts of its own data in request paths.
- Packages from public registries are not vetted.
- The Docker daemon and host operating system are outside this model. Keep them patched.
- These tests cover a fixed list of attacks. Passing them is not proof of security.
