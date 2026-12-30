# 0004: One private network and proxy per build

**Decision.** By default a build has no network. With `-UseRegistries` it joins an `--internal` network in isolated gateway mode, whose only other member is a Squid proxy with a domain allow-list.

**Why.** Real projects need dependencies that are not cached. An internal network means ignoring the proxy settings gets a build nowhere. A proxy per build means builds cannot see each other.

**Rejected.** Full network access; one shared network; host firewall rules, which would not work the same on Windows.

**Cost.** A few seconds of setup, Docker Engine 28 or newer, and dependencies from hosts outside the list (for example JitPack) fail.
