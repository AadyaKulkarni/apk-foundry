# Threat model

## Assumption

Every submitted project is hostile. Gradle build scripts are arbitrary code, so "building" means running a stranger's program.

## What we protect

The host, other users' builds, the network around the host, the dependency cache, and (from Milestone 4) signing keys.

## Trust boundaries

| Trusted | Not trusted |
|---|---|
| Runner script, Docker daemon, egress proxy, image build | Submitted source, everything that runs in the build container, every file and status it reports |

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
