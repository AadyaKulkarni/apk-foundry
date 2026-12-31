# 0011: Metrics come from each build's own output

**Decision.** Every number on the metrics page is measured, not estimated. Time in the
sandbox and peak memory are read from lines the build script itself prints (`project
kind:`, `peak memory:`, `OK in`), and registry traffic is counted from the proxy's
access log. Both are parsed with anchored patterns, so a build that prints a convincing
line of its own does not change the figures. Queue wait and total time are computed by
Postgres from the job's own timestamps.

"Dependency cache hit rate" is defined narrowly: the share of Gradle builds that reached
no registry at all, because the read-only cache already held what they needed. It is not
reported for Expo or Flet, which always download packages.

**Why.** A portfolio project invites the question "where did that number come from".
Each of these has an answer in the log, and `peak memory` comes from the kernel's own
`memory.peak` for the build's cgroup. Any figure that could not be answered that way was
left out.

**Cost.** The metrics stop at what a build reports, so there is no per-task breakdown of
where Gradle spent its time. Peak memory is missing under gVisor, which does not expose
the cgroup file.

**Rejected.** A Gradle build scan or init script collecting timings (it would run inside
the sandbox, so a hostile build could shape the data, and it would need another host
allowed through the proxy); a time series database (one Prometheus endpoint over a
Postgres query is enough at this size, and adds nothing to deploy).

**Not done.** The aggregates are computed on each request. With many thousands of jobs
the window query would need its own rolled-up table.
