# Forward proxy that lets builds reach package registries and nothing else.
FROM eclipse-temurin:17-jdk-noble@sha256:e1023fefc4dc08fe5d48911edd23a43534c131cd06565857761a6485c59066c4
RUN apt-get update \
 && apt-get install -y --no-install-recommends squid \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=0644 squid.conf allowed-domains.txt flet-domains.txt /etc/squid/
# A second configuration for Flet builds, which also need the Python and pub registries.
# Squid reads one file per acl line, so this adds a second line.
RUN sed '/^acl allowed dstdomain/a acl allowed dstdomain "/etc/squid/flet-domains.txt"' \
      /etc/squid/squid.conf > /etc/squid/squid-flet.conf \
 && chmod 0644 /etc/squid/squid-flet.conf \
 && grep -q flet-domains /etc/squid/squid-flet.conf
USER proxy
ENTRYPOINT ["squid"]
CMD ["-N", "-f", "/etc/squid/squid.conf"]
