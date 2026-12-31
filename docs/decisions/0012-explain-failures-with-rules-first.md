# 0012: Rules explain a failed build; a model is optional

**Decision.** A failed build is explained by a list of patterns matched against the end
of its log: a blocked host, an unresolvable dependency, a Java or Kotlin compile error,
a resource error, the wrong Java version, an SDK component that is not installed, npm
resolution, the Python packaging step, and the Gradle task name as a last resort. If
`APKF_LLM_BASE_URL`, `APKF_LLM_MODEL` and `APKF_LLM_API_KEY` are all set, the last 150
log lines are also sent to that endpoint and its answer is preferred. The log is scrubbed
of secrets before it is stored, and scrubbed again before it is sent. The project's
source is never sent.

**Why.** The feature has to work on a free deployment and without the network, which
rules out depending on a model. The rules also give the exact line they matched, which a
model cannot be relied on to do. A model is better at the unusual failures the rules miss,
so it is used when one is configured.

**Cost.** Two code paths. The rules need updating as toolchains change their wording, and
a wrong rule is a confident wrong answer, which is why the matched line is always shown
next to the explanation.

**Rejected.** Always calling a model (cost, latency, and a dependency on someone else's
service for a feature that often needs one regular expression); sending the whole log
(secrets and tokens, and an irrelevant first thousand lines); shipping a default model
name (it would send build logs to a provider the operator never chose).

**Not done.** The explanation is generated once, when the build fails, and is not
regenerated if the rules improve later.
