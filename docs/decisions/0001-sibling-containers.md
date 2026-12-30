# 0001: One throwaway container per build, no Docker-in-Docker

**Decision.** A trusted worker starts each build as a sibling container and removes it afterwards. The build never gets the Docker socket or extra privileges.

**Why.** Docker-in-Docker normally needs `--privileged`, and a mounted socket gives control of the host. Both hand untrusted code far too much.

**Cost.** The worker is highly privileged, so it must never run submitted code itself.
