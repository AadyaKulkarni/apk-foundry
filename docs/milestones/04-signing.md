# Milestone 4: signing service and artifact storage

Builds now produce a **signed release APK**. A separate signer process holds the only master key.

## Commands (PowerShell)

Each new window needs the first line.

Window 1:

```powershell
Set-ExecutionPolicy -Scope Process RemoteSigned
cd apk-foundry
git pull
# The build image changed, so this rebuilds it
.\scripts\build-apk.ps1 -Project .\samples\hello-java -UseRegistries -AcceptAndroidSdkLicense
docker compose up -d --wait
cd platform
npm ci
npm run keys -- init      # once: creates .env.signer
npm run api
```

Window 2: `cd apk-foundry\platform` then `npm run worker`.

Window 3: `cd apk-foundry\platform` then `npm run signer`.

Keep your existing `.env`. If you have none, see the [Milestone 3 guide](03-api.md). The `.env not found` notices from `npm run keys` are harmless.

## Done when

1. A build ends `COMPLETED` and offers `app-release.apk` with its package name, permissions and certificate fingerprint.
2. Building the same project again shows the **same certificate**, so it installs as an update.

An app installed from an earlier debug APK has a different signature: uninstall it first. Android only accepts an update if `versionCode` is not lower than the installed one.

## Look after your keys

- Back up `platform\.env.signer`. Without it the stored keys cannot be opened.
- The keys are in the Postgres volume. **`docker compose down -v` deletes them.** Plain `docker compose down` keeps them.
- Export a key to keep a copy, or to register your package name with Google:
  `npm run keys -- list`, then `npm run keys -- export me com.example.app my-app.p12`.
- To use a key you already have: `npm run keys -- import me com.example.app my.jks myalias password.txt`, before the first build of that package.

## Optional: S3-compatible storage

APKs go to `data\artifacts` by default. To use the local SeaweedFS server instead, run `docker compose --profile s3 up -d --wait` and uncomment the `APKF_S3_` lines in `.env`. A hosted service such as Cloudflare R2 works the same way but may ask for a payment method, so nothing here requires it.

## What has been checked, and where

| Check | Where |
|---|---|
| Key reuse, separation between users, wrong master key, cancel and lost queue entries | Integration tests (fake Android tools) |
| Real release builds and signing under runc and gVisor, verified again with `apksigner` | Linux CI |
| S3 storage | Linux CI (runc job, SeaweedFS) |
| Any of this milestone on Windows, key export and import, installing the APK on a phone | **Not tested** |

## Likely errors

| You see | Cause and fix |
|---|---|
| A build stays `SIGNING` | The signer is not running |
| `APKF_MASTER_KEY must be 64 hex characters` | Run `npm run keys -- init` |
| `the signing key for this app cannot be opened` | `.env.signer` is not the one the key was created with; restore your backup |
| `missing image apk-foundry/android-builder:m4` | Run the build-apk command above |
| `the build failed` for a project that used to build | It now runs `assembleRelease`; a `signingConfig` pointing at a missing keystore, or a lint error, can fail it |

## Interview questions

1. **Why is the signer a separate process, and what would an attacker gain by taking over the worker?** Cover: who holds the master key, and why Docker access on one host still makes the worker highly trusted.
2. **Why is the key chosen by the package name read from the APK, not sent by the user?** Cover: hostile input, keys per owner, and why updates depend on it.
3. **Why does the signer use two containers for one APK?** Cover: parsers of hostile files, where the key is, and what `--network none` prevents.
