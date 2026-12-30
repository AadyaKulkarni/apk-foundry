# 0003: Bake a read-only dependency cache into the image

**Decision.** The image build compiles throwaway modules and keeps their downloads in a root-owned directory, exposed through `GRADLE_RO_DEP_CACHE`.

**Why.** A shared writable cache lets one malicious build plant files that the next build trusts.

**What we learned.** Gradle selects versions per dependency set. Warming only the largest set left smaller projects with missing versions, so there is one warm-up module per common set.

**Measured** (GitHub `ubuntu-24.04` runner, `samples/hello-java`, 2 CPUs, 4 GB, network on, three runs each):

| | Run 1 | Run 2 | Run 3 | Median |
|---|---|---|---|---|
| Without cache | 82.8 s | 83.1 s | 85.2 s | 83.1 s |
| With cache | 70.1 s | 69.5 s | 67.9 s | 69.5 s |

About 16% faster. The remaining time is not downloading; profiling it is future work. Numbers on a slower connection have not been measured.
