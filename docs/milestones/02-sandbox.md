# Milestone 2: sandbox hardening and attack tests

## Commands (PowerShell)

```powershell
cd apk-foundry
git pull

# Images are new in this milestone, so accept the licence once more
.\tests\milestone2.ps1 -AcceptAndroidSdkLicense
.\tests\milestone1.ps1

# A project with dependencies that are not cached
.\scripts\build-apk.ps1 -Project C:\path\to\project -UseRegistries

# Linux hosts with gVisor installed
.\tests\milestone2.ps1 -Runtime runsc
```

gVisor needs a Linux host ([install guide](https://gvisor.dev/docs/user_guide/install/)). On Windows, skip the last command.

## Done when

- `Milestone 1: all checks passed`
- `Milestone 2: all attacks were contained`

CI does both on Linux, under plain Docker and under gVisor. Neither has been run on Windows.

## Measured build times

Sample Java app, offline, on GitHub `ubuntu-24.04` runners.

| CI run | runc | gVisor |
|---|---|---|
| 1 | 60 s | 169 s |
| 2 | 63 s | 104 s |
| 3 | 94 s | 100 s |

The two runtimes ran on different machines and the spread is large, so this does **not** establish what gVisor costs. A fair comparison needs both on the same machine, repeated; that is Milestone 6 work.

## Likely errors

| You see | Cause and fix |
|---|---|
| `-UseRegistries needs Docker Engine 28` | Update Docker Desktop |
| Windows Firewall asks about PowerShell | The attack test opens a temporary local port. You can press Cancel |
| Exit 70 | The sandbox died, usually from hitting a limit under gVisor. Check `build.log` |
| Exit 137 or `No space left on device` | Raise `-Memory`, `-WorkSize` or `-HomeSize` |
| `TCP_DENIED` in `egress.log` | The build asked for a host that is not in `docker/proxy/allowed-domains.txt` |
| `unknown or invalid runtime name: runsc` | gVisor is not installed or not registered with Docker |

## Interview questions

1. **Why is a container not enough, and what does gVisor add?** Cover: shared kernel, system call interception, the speed cost.
2. **A build ignores the proxy and opens a socket itself. What happens?** Cover: the internal network has no route out, and why the proxy is per build.
3. **Which parts of the result do you not trust, and why?** Cover: status file, artifact names, symlinks, and what the signer must verify.
