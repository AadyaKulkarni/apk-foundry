# Milestone 3: API, queue, worker and live logs

> Since Milestone 4 a signer must run too. Use the [Milestone 4 guide](04-signing.md) for current commands.

You need Docker Desktop (Engine 28 or newer) and Node 22.12 or newer.

## Commands (PowerShell)

First time:

```powershell
# Lets this window run the scripts and npm; needed in each new window
Set-ExecutionPolicy -Scope Process RemoteSigned
cd apk-foundry
git pull
docker version --format '{{.Server.Version}}'
node -v

# Build both images (skip if Milestone 2 already did)
.\scripts\build-apk.ps1 -Project .\samples\hello-java -UseRegistries -AcceptAndroidSdkLicense

docker compose up -d --wait
cd platform
npm ci

# Make your own sign-in token
$token = node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
Set-Content .env "APKF_TOKENS=me:$token" -Encoding ascii
$token

npm run api
```

In a second PowerShell window:

```powershell
Set-ExecutionPolicy -Scope Process RemoteSigned
cd apk-foundry\platform
npm run worker
```

Open http://127.0.0.1:8090 and sign in with the token. To use another port, add `APKF_PORT=...` to `.env`.

Tests (with `docker compose up -d` running):

```powershell
npm test
npm run e2e    # real builds, several minutes
```

## Done when

1. Zip a sample: `Compress-Archive .\samples\hello-kotlin\* $env:TEMP\hello-kotlin.zip -Force` (from the repository root).
2. Upload it. The log fills in while it builds and ends `COMPLETED`.
3. Download the APK and install it.
4. Build from GitHub with the address `https://github.com/AadyaKulkarni/apk-foundry` and the folder `samples/hello-java`.
5. Start another build and press **Cancel build**. `docker ps` shows no `apkf-` containers afterwards.

## What has been checked, and where

| Check | Where |
|---|---|
| Unit and integration tests, including a killed worker | Linux (CI and development) |
| Real builds end to end, under runc and gVisor | Linux CI |
| Web page at phone size | Headless Chrome on Linux |
| Type check, unit tests, script parses in PowerShell 5.1 | Windows CI |
| Docker Desktop on Windows | One build of `samples/hello-java` from GitHub succeeded (30 December 2026, 181 s). Zip upload, cancel and recovery **not tested** there |
| Installing the APK on a real phone | **Not tested** |

## Using it from your phone

The API listens on your PC only. Do not open it to the network from Windows: there is no gVisor, and plain HTTP would send your token unencrypted. Phone access comes with the deployment in Milestone 6. Until then, send the APK to the phone by cable or cloud drive.

## Likely errors

| You see | Cause and fix |
|---|---|
| `running scripts is disabled on this system` | Run the `Set-ExecutionPolicy` line above in that window |
| Another program's page opens, or `EADDRINUSE` | The port is taken; set `APKF_PORT` in `.env` |
| `error during connect` from Docker | Docker Desktop is not running |
| `ECONNREFUSED 127.0.0.1:55432` or `:56379` | Run `docker compose up -d --wait` |
| `APKF_TOKENS needs name:token pairs` | `.env` is missing or the token is under 16 characters |
| `missing image apk-foundry/...` | Run the build-apk command above once |
| A build stays `QUEUED` | The worker is not running |
| `... is not digitally signed` | The code was downloaded as a zip. Run `Get-ChildItem -Recurse | Unblock-File` in the repository, or use `git clone` |
| `compileSdk 35 is not installed here` | Set `compileSdk` to 36 or 37 |
| `the zip file is too large` | Delete `build` and `.gradle` folders before zipping (limit 50 MB) |
| `the build system failed repeatedly` | Read the log; usually Docker stopped or ran out of space |

## Interview questions

1. **The queue is Redis but job state is in Postgres. Why both, and what happens if Redis loses everything?** Cover: source of truth, reconcile step, duplicate enqueue being harmless.
2. **A worker is killed halfway through a build. Walk through what happens.** Cover: lock expiry, attempt number fencing late writes, cleanup of the old containers, one output folder per attempt.
3. **How does a browser that reconnects get exactly the missing log lines?** Cover: stream entry IDs, `Last-Event-ID`, why SSE over WebSockets, and what happens when the log has expired.
