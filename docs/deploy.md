# Deploying apk-foundry

This describes a single-host deployment on x86_64 Linux. Everything below has been
written against Ubuntu 24.04; nothing here has been run on a rented server yet, so
treat it as the intended procedure rather than a tested one. Where a step has been
exercised in CI, it says so.

> Build hosts must be x86_64 Linux. The Android, Expo and Flet toolchains have no
> ARM Linux builds, and gVisor needs a Linux kernel. Windows and macOS can run the
> command-line script for your own code, not a public service.

## What the host needs

| | Why |
|---|---|
| 4 vCPU or more | A Flet build is given 4 |
| 16 GB RAM | One Flet build is allowed 12 GB, and Postgres, Redis and the APK tools need the rest |
| 120 GB disk | The three build images are about 13 GB together, plus caches, APKs and logs |
| x86_64, Linux, KVM not required | gVisor runs in userspace |

One build at a time is the default. Two concurrent Flet builds need 24 GB.

## Software

```bash
# Docker Engine 28 or newer (28 is the first with isolated gateway mode, which the
# per-build network relies on).
curl -fsSL https://get.docker.com | sudo sh
docker version --format '{{.Server.Version}}'

# gVisor, which is what keeps a hostile build off the host kernel.
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=amd64 signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  | sudo tee /etc/apt/sources.list.d/gvisor.list
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install && sudo systemctl restart docker

# Node 26, Postgres, Redis.
sudo apt-get install -y nodejs npm postgresql redis-server

# PowerShell: the worker runs the same build script here as on Windows.
# Official guide: https://learn.microsoft.com/powershell/scripting/install/install-ubuntu
source /etc/os-release
wget -q "https://packages.microsoft.com/config/ubuntu/$VERSION_ID/packages-microsoft-prod.deb"
sudo dpkg -i packages-microsoft-prod.deb && rm packages-microsoft-prod.deb
sudo apt-get update && sudo apt-get install -y powershell
pwsh -NoProfile -Command '$PSVersionTable.PSVersion'
```

CI pins a dated gVisor snapshot instead of `release`, so that a bad upstream release
cannot break the build overnight. A deployment may prefer the same.

## The application

```bash
sudo useradd --system --create-home --home-dir /var/lib/apk-foundry apkf
sudo usermod -aG docker apkf          # equivalent to root on this host: see below
sudo git clone https://github.com/AadyaKulkarni/apk-foundry /opt/apk-foundry
cd /opt/apk-foundry/platform && sudo npm ci --omit=dev

sudo -u postgres createuser apkf --pwprompt
sudo -u postgres createdb apkf --owner apkf

sudo mkdir -p /etc/apk-foundry
sudo install -m 0640 -o root -g apkf deploy/env.example /etc/apk-foundry/apkf.env
sudo install -m 0600 -o root -g root deploy/signer.env.example /etc/apk-foundry/signer.env
sudoedit /etc/apk-foundry/apkf.env        # tokens, database password, cookie secret
sudoedit /etc/apk-foundry/signer.env      # openssl rand -hex 32
```

Build the three images once, as the `apkf` user. This downloads several gigabytes and
takes about half an hour:

```bash
cd /opt/apk-foundry
sudo -u apkf pwsh ./scripts/build-apk.ps1 -Project ./samples/hello-java -UseRegistries -AcceptAndroidSdkLicense -Runtime runsc
sudo -u apkf pwsh ./scripts/build-apk.ps1 -Project ./samples/hello-expo -UseRegistries -AcceptAndroidSdkLicense -Runtime runsc
sudo -u apkf pwsh ./scripts/build-apk.ps1 -Project ./samples/hello-flet -UseRegistries -AcceptAndroidSdkLicense -Runtime runsc
```

Then the three services:

```bash
sudo cp deploy/apkf-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now apkf-api apkf-worker apkf-signer
curl -s localhost:8090/healthz
```

## TLS and the public name

`deploy/Caddyfile` is a starting point: Caddy gets its own certificate, proxies to the
API and does not buffer, which live logs need. Set `APKF_SECURE_COOKIE=1` once the site
is on HTTPS. The API itself should stay bound to `127.0.0.1`.

The free alternative to a rented server is your own machine plus a tunnel
(Cloudflare Tunnel, Tailscale Funnel). The warnings below apply either way, and more so:
a build then runs on hardware you care about.

## Invitations

There is no sign-up. `APKF_TOKENS` is a list of `owner:token` pairs; a person who has a
token can submit builds, and their APKs and signing keys are theirs alone. Generate one
per person with `openssl rand -hex 24`, and restart the API to apply. Removing a token
ends that person's sessions at once.

## The signing key

`APKF_MASTER_KEY` encrypts every stored keystore. If it is lost, no app signed by this
server can ever be updated again, because Android will refuse an APK signed with a
different key. Back it up offline, before the first build. `npm run keys -- export
<owner> <package> <file.p12>` writes a user's keystore out so they can keep their own
copy or register the package name for
[Android developer verification](architecture.md#android-developer-verification).

## Watching it

- `GET /healthz` checks Postgres and Redis.
- `GET /metrics` is the Prometheus format: queue wait, build time by project kind,
  dependency cache hit rate, registry requests allowed and refused, and failure reasons.
  Set `APKF_METRICS_TOKEN` for a scraper, or sign in and read the same numbers on the page.
- `journalctl -u apkf-worker -f` for what the worker is doing.
- Each job keeps its scrubbed log; `APKF_RETENTION_HOURS` decides for how long.

## What this deployment still exposes

- The worker and signer are in the `docker` group, which is equivalent to root on this
  host. A deployment that matters should put the signer on a machine of its own.
- Allowed registries accept requests from anyone, so a build can post small amounts of
  its own data to them. The proxy log records every request it allowed or refused.
- `APKF_RUNTIME=runsc` is the line that matters most in the configuration file. Without
  it, every build shares the host kernel. The attack tests in `tests/attacks/` run in CI
  under both, and are the evidence for what the sandbox holds.

## Upgrading

```bash
cd /opt/apk-foundry && sudo git pull
cd platform && sudo npm ci --omit=dev
sudo systemctl restart apkf-api apkf-worker apkf-signer   # migrations run at startup
```

Image names carry the milestone (`:m5`), so an upgrade that changes them needs the
images rebuilt before the worker will start.
