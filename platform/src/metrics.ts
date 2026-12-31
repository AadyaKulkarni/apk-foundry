// Build metrics: what each build cost, and aggregates over a time window.
// Nothing here is estimated; every number comes from a build's own output.

/** Recorded for one job, from its log and the proxy's access log. */
export interface JobMetrics {
  kind?: 'gradle' | 'expo' | 'flet';
  /** Seconds inside the sandbox, as the build itself reported. */
  buildSeconds?: number;
  peakMemoryMiB?: number;
  /** Requests the proxy allowed through to a registry. */
  registryRequests?: number;
  registryBytes?: number;
  /** Requests the proxy refused: a build reaching for a host that is not allowed. */
  deniedRequests?: number;
  hosts?: string[];
  /** Gradle only: the dependency cache covered the build, so nothing was downloaded. */
  cached?: boolean;
}

const MAX_HOSTS = 20;

/**
 * Squid's native access log: time, elapsed, client, code/status, bytes, method, URL.
 * For CONNECT the URL is `host:port`, which is all a tunnelled request reveals.
 */
export function parseEgress(text: string): Pick<JobMetrics,
  'registryRequests' | 'registryBytes' | 'deniedRequests' | 'hosts'> {
  let registryRequests = 0;
  let registryBytes = 0;
  let deniedRequests = 0;
  const hosts = new Set<string>();
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 7) continue;
    const code = Number(fields[3].split('/')[1]);
    // 000 is squid recording that it never got a reply, which is not a request served.
    if (!Number.isFinite(code) || code === 0) continue;
    const host = fields[6].replace(/^[a-z]+:\/\//, '').split('/')[0].split(':')[0];
    if (fields[3].startsWith('TCP_DENIED') || code === 403) {
      deniedRequests += 1;
    } else {
      registryRequests += 1;
      registryBytes += Number(fields[4]) || 0;
      if (hosts.size < MAX_HOSTS && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) hosts.add(host);
    }
  }
  return { registryRequests, registryBytes, deniedRequests, hosts: [...hosts].sort() };
}

/** Reads what the build reported about itself. Only lines the build script prints. */
export function parseBuildLog(lines: string[]): Pick<JobMetrics, 'kind' | 'buildSeconds' | 'peakMemoryMiB'> {
  const found: Pick<JobMetrics, 'kind' | 'buildSeconds' | 'peakMemoryMiB'> = {};
  for (const line of lines) {
    const kind = /^project kind: (gradle|expo|flet)$/.exec(line)?.[1];
    if (kind) found.kind = kind as JobMetrics['kind'];
    const memory = /^peak memory: (\d{1,7}) MiB$/.exec(line)?.[1];
    if (memory) found.peakMemoryMiB = Number(memory);
    const seconds = /^OK in (\d{1,6})s\./.exec(line)?.[1] ?? /^FAILED after (\d{1,6})s/.exec(line)?.[1];
    if (seconds) found.buildSeconds = Number(seconds);
  }
  return found;
}

export interface Quantiles { p50: number; p95: number; max: number }
export interface Summary {
  windowHours: number;
  jobs: { total: number; byState: Record<string, number> };
  /** Seconds between submitting a job and a worker picking it up. */
  queueWait: Quantiles;
  /** Seconds from the first attempt starting to the signed APK. */
  endToEnd: Quantiles;
  byKind: { kind: string; builds: number; buildSeconds: Quantiles; peakMemoryMiB: number | null }[];
  cache: { gradleBuilds: number; servedFromCache: number; hitRate: number | null };
  failures: { reason: string; count: number }[];
  egress: { registryRequests: number; deniedRequests: number; registryMiB: number };
}

const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ');

/** The Prometheus text exposition format, so a standard scraper can read this. */
export function prometheus(summary: Summary): string {
  const lines: string[] = [];
  const metric = (name: string, help: string, type: string, samples: [string, number][]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
  };
  metric('apkf_jobs_total', 'Jobs created in the window, by final or current state.', 'gauge',
    Object.entries(summary.jobs.byState).map(([state, n]) => [`{state="${escape(state)}"}`, n]));
  for (const [name, help, value] of [
    ['apkf_queue_wait_seconds', 'Time a job waited before a worker started it.', summary.queueWait],
    ['apkf_job_seconds', 'Time from a job starting to its signed APK.', summary.endToEnd],
  ] as [string, string, Quantiles][]) {
    metric(name, help, 'summary', [
      ['{quantile="0.5"}', value.p50], ['{quantile="0.95"}', value.p95], ['{quantile="1"}', value.max],
    ]);
  }
  metric('apkf_build_seconds', 'Seconds spent inside the sandbox, by project kind.', 'summary',
    summary.byKind.flatMap(({ kind, buildSeconds }) => [
      [`{kind="${escape(kind)}",quantile="0.5"}`, buildSeconds.p50],
      [`{kind="${escape(kind)}",quantile="0.95"}`, buildSeconds.p95],
    ] as [string, number][]));
  metric('apkf_builds_total', 'Finished builds in the window, by project kind.', 'gauge',
    summary.byKind.map(({ kind, builds }) => [`{kind="${escape(kind)}"}`, builds]));
  metric('apkf_peak_memory_mib', 'Highest peak memory a build of this kind reported.', 'gauge',
    summary.byKind.filter((k) => k.peakMemoryMiB !== null)
      .map(({ kind, peakMemoryMiB }) => [`{kind="${escape(kind)}"}`, peakMemoryMiB as number]));
  if (summary.cache.hitRate !== null) {
    metric('apkf_dependency_cache_hit_ratio',
      'Share of Gradle builds that downloaded nothing, because the read-only cache covered them.', 'gauge',
      [['', summary.cache.hitRate]]);
  }
  metric('apkf_registry_requests_total', 'Requests the proxy allowed through to a package registry.', 'gauge',
    [['', summary.egress.registryRequests]]);
  metric('apkf_registry_denied_total', 'Requests the proxy refused, by host policy.', 'gauge',
    [['', summary.egress.deniedRequests]]);
  metric('apkf_failures_total', 'Failed and timed-out jobs in the window, by reason.', 'gauge',
    summary.failures.map(({ reason, count }) => [`{reason="${escape(reason)}"}`, count]));
  return `${lines.join('\n')}\n`;
}
