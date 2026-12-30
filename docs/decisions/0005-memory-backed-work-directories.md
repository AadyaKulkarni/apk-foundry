# 0005: Work directories are size-capped tmpfs

**Decision.** `/work`, `/home/builder`, `/tmp` and `/out` are in memory with fixed sizes. After building, the container waits while the runner copies the APKs out.

**Why.** Docker volumes have no portable size limit, so one build could fill the disk. tmpfs limits are enforced by the kernel on Linux and in Docker Desktop, and gVisor supports them.

**Cost.** Files count against the memory limit, so large projects may need `-Memory`, `-WorkSize` or `-HomeSize` raised.
