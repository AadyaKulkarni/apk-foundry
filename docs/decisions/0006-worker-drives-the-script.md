# 0006: The worker runs the PowerShell runner

**Decision.** The TypeScript worker starts `scripts/build-apk.ps1` for each build instead of creating containers itself.

**Why.** The sandbox flags and the artifact checks live in that script, and the attack tests run against it. A second implementation in TypeScript could drift from the tested one.

**Cost.** Hosts need PowerShell (`pwsh` on Linux), starting it adds overhead to each build, and the worker learns results through exit codes and files.
