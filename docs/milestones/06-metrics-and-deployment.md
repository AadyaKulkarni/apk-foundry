# Milestone 6: metrics, failure explanations and deployment

The last milestone adds what a reviewer asks for after the builds work: where the time
goes, why a build failed in plain language, and how this runs somewhere other than a
laptop.

## What is new

- **Metrics.** Queue wait, time from submission to a signed APK, time in the sandbox and
  peak memory by project kind, dependency cache hit rate, registry requests allowed and
  refused, and the reasons builds failed. On the page when signed in, and at `/metrics`
  in the Prometheus format for a scraper.
- **Failure explanations.** A failed build gets a plain-language reason, with the log
  line it came from. Pattern rules do this with nothing external; a language model is
  used as well if one is configured.
- **Deployment.** systemd units, a Caddy configuration, example environment files and
  [a deployment guide](../deploy.md).

## Commands (PowerShell)

```powershell
cd apk-foundry
git pull
docker compose up -d --wait
cd platform
npm ci
npm test              # 123 checks, including the new metrics and explanation ones
npm run api           # then, in two more windows:
npm run worker
npm run signer
```

Open http://127.0.0.1:8090, sign in with a token from `.env`, and build
`samples\hello-java` twice. The second build should show "dependencies served from the
cache", and the server metrics section should show a cache hit rate of 50% or more.

To see an explanation, break the sample on purpose: add a line such as `this is not
java` to `MainActivity.java`, zip it and submit it. The failed job shows which file and
line did not compile.

### Optional: a language model

Set all three in `platform\.env`, then restart the worker:

```
APKF_LLM_BASE_URL=https://api.openai.com/v1
APKF_LLM_MODEL=<a model this endpoint serves>
APKF_LLM_API_KEY=<your key>
```

This is the only part of apk-foundry that can cost money, and it is off until those three
are set. Any OpenAI-compatible endpoint works, including a local one, so the paid route
is a choice rather than a requirement. A failed build sends at most 6 KB of scrubbed log.

## Done when

- `npm test` passes, and `/metrics` returns lines beginning `apkf_`.
- A failed build shows a reason and the matching log line.
- `curl -s localhost:8090/healthz` returns `{"ok":true}`.

## Likely errors

| You see | Cause and fix |
|---|---|
| `/metrics` returns 401 | Sign in first, or send `Authorization: Bearer $APKF_METRICS_TOKEN` |
| The metrics section is empty | No builds in the window yet. `APKF_METRICS_WINDOW_HOURS` defaults to 168 |
| No peak memory for a build | gVisor does not expose the cgroup file the build reads |
| Cache hit rate missing | It is only reported for Gradle projects |
| An explanation looks wrong | The rules match patterns, so the matched line is shown beside the text. The log is the record |
| The model is never used | All three `APKF_LLM_*` settings are needed; the worker logs why a call failed |

## Not done

A real deployment. The guide has not been run on a rented server, there are no
cold-start numbers from one, and no demo video yet. Alerting, log shipping and a second
worker host are out of scope.

## Interview questions

1. **Your metrics say a build used 9.5 GB. Where does that number come from, and could
   the build have made it up?** Cover: `memory.peak` for the cgroup, the anchored
   patterns, why only lines the build script prints are read, and what gVisor does not report.
2. **Why is "cache hit rate" defined as builds that reached no registry, rather than
   Gradle's own cache statistics?** Cover: what the read-only dependency cache actually
   guarantees, where a build-scan plugin would have to run, and what the narrow definition
   gives up.
3. **The failure explainer can call a language model. What would you refuse to send it,
   and why is the rule-based path not just a fallback?** Cover: scrubbing, the 6 KB tail,
   never sending source, offline and free deployments, and a model's confident wrong answers.
