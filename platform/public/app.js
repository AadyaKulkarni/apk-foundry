// Plain DOM code. Server text is only ever inserted with textContent.
const $ = (selector) => document.querySelector(selector);
const DONE = ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];
let current;
let stream;
let poll;
let listTimer;

function say(text) {
  $('#message').textContent = text ?? '';
  $('#message').hidden = !text;
}

async function api(path, options = {}) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) signedIn(false);
  if (!response.ok) throw new Error(body.error ?? `request failed (${response.status})`);
  return body;
}
const json = (value) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

function signedIn(yes) {
  $('#signin').hidden = yes;
  $('#app').hidden = !yes;
  $('#signout').hidden = !yes;
  if (!yes) {
    stream?.close();
    clearTimeout(listTimer);
  }
}

const seconds = (value) => (value >= 90 ? `${Math.round(value / 60)} min` : `${Math.round(value)}s`);

async function metrics() {
  const summary = await api('/api/metrics');
  const rows = [];
  const row = (name, value) => rows.push([name, value]);
  const head = (name) => rows.push([name, null]);
  const spread = (q) => `${seconds(q.p50)} / ${seconds(q.p95)}`;

  head(`Last ${Math.round(summary.windowHours / 24)} days · median / 95th percentile`);
  row('Jobs', String(summary.jobs.total));
  for (const [state, n] of Object.entries(summary.jobs.byState)) row(state.toLowerCase(), String(n));
  if (summary.jobs.total > 0) {
    row('Queue wait', spread(summary.queueWait));
    row('Submitted to signed APK', spread(summary.endToEnd));
  }
  for (const kind of summary.byKind) {
    head(`${kind.kind} · ${plural(kind.builds, 'build')}`);
    row('Time in the sandbox', spread(kind.buildSeconds));
    if (kind.peakMemoryMiB) row('Highest peak memory', `${(kind.peakMemoryMiB / 1024).toFixed(1)} GB`);
  }
  if (summary.cache.hitRate !== null) {
    head('Dependency cache');
    row('Gradle builds that downloaded nothing',
      `${Math.round(summary.cache.hitRate * 100)}% of ${summary.cache.gradleBuilds}`);
  }
  head('Through the egress proxy');
  row('Allowed to a registry', `${plural(summary.egress.registryRequests, 'request')} · ${summary.egress.registryMiB} MB`);
  row('Refused', String(summary.egress.deniedRequests));
  if (summary.failures.length) {
    head('Why builds failed');
    for (const failure of summary.failures) row(failure.reason, String(failure.count));
  }

  $('#metrics').replaceChildren(...rows.flatMap(([name, value]) => {
    const term = document.createElement('dt');
    term.textContent = name;
    if (value === null) {
      term.className = 'head';
      return [term];
    }
    const data = document.createElement('dd');
    data.textContent = value;
    return [term, data];
  }));
}

async function refresh() {
  const jobs = await api('/api/jobs');
  signedIn(true);
  $('#jobs').replaceChildren(...jobs.map((job) => {
    const button = document.createElement('button');
    button.className = 'quiet';
    button.textContent = `${job.state} · ${job.source} · ${new Date(job.createdAt).toLocaleString()}`;
    button.onclick = () => open(job.id);
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
  await metrics().catch(() => {});
  // Keep the list's states current while anything is still running.
  clearTimeout(listTimer);
  if (jobs.some((job) => !DONE.includes(job.state))) {
    listTimer = setTimeout(() => refresh().catch(() => {}), 3000);
  }
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function show(job) {
  $('#title').textContent = job.source;
  $('#state').textContent = job.state;
  $('#error').textContent = job.error ?? '';

  const why = job.explanation;
  $('#why').hidden = !why;
  if (why) {
    $('#reason').textContent = why.summary;
    $('#evidence').textContent = why.evidence ?? '';
    $('#whofrom').textContent = why.source === 'model'
      ? 'Written by a language model from the build log. It can be wrong; the log is the record.'
      : 'Matched from the build log by this server.';
  }

  const m = job.metrics ?? {};
  const cost = [];
  if (m.kind) cost.push(`${m.kind} project`);
  if (m.buildSeconds) cost.push(`${m.buildSeconds}s in the sandbox`);
  if (m.peakMemoryMiB) cost.push(`${(m.peakMemoryMiB / 1024).toFixed(1)} GB peak memory`);
  if (m.cached) cost.push('dependencies served from the cache');
  else if (m.registryRequests) cost.push(plural(m.registryRequests, 'registry request'));
  if (m.deniedRequests) cost.push(`${plural(m.deniedRequests, 'request')} refused by the proxy`);
  $('#cost').textContent = cost.join(' · ');
  $('#cancel').hidden = DONE.includes(job.state);
  $('#downloads').replaceChildren(...job.artifacts.map((artifact) => {
    const link = document.createElement('a');
    link.href = `/api/jobs/${job.id}/artifacts/${encodeURIComponent(artifact.name)}`;
    link.textContent = `Download ${artifact.name} (${(artifact.size / 1048576).toFixed(1)} MB)`;
    const report = [
      `${artifact.package} version ${artifact.versionName} (${artifact.versionCode})`,
      `Android API ${artifact.minSdk} or newer, targets ${artifact.targetSdk}${artifact.debuggable ? ', DEBUGGABLE' : ''}`,
      `Permissions: ${artifact.permissions.map((p) => p.replace('android.permission.', '')).join(', ') || 'none'}`,
      `SHA-256 ${artifact.sha256}`,
      `Certificate ${artifact.certSha256}`,
    ];
    link.append(...report.map((text) => {
      const line = document.createElement('small');
      line.textContent = text;
      return line;
    }));
    return link;
  }));
}

async function open(id) {
  stream?.close();
  clearInterval(poll);
  current = id;
  $('#log').textContent = '';
  $('#detail').hidden = false;
  const update = async () => {
    const job = await api(`/api/jobs/${id}`);
    if (current !== id) return;
    show(job);
    if (DONE.includes(job.state)) {
      clearInterval(poll);
      await refresh();
    }
  };
  poll = setInterval(() => update().catch((error) => say(error.message)), 2000);
  await update();

  // EventSource reconnects by itself and sends Last-Event-ID, so nothing repeats.
  stream = new EventSource(`/api/jobs/${id}/events`);
  stream.addEventListener('log', (event) => {
    const log = $('#log');
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.append(`${event.data}\n`);
    if (atEnd) log.scrollTop = log.scrollHeight;
  });
  stream.addEventListener('state', () => {
    stream.close();
    update().catch((error) => say(error.message));
  });
}

function handle(form, action) {
  $(form).addEventListener('submit', async (event) => {
    event.preventDefault();
    say();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      await action(event.target);
    } catch (error) {
      say(error.message);
    } finally {
      button.disabled = false;
    }
  });
}

handle('#signin', async (form) => {
  await api('/api/session', json({ token: form.token.value.trim() }));
  form.reset();
  await refresh();
});

handle('#build', async (form) => {
  const file = form.file.files[0];
  let options;
  if (file) {
    const data = new FormData();
    if (form.path.value) data.append('path', form.path.value.trim());
    data.append('file', file);
    options = { method: 'POST', body: data };
  } else if (form.repo.value) {
    options = json({ repo: form.repo.value.trim(), ref: form.ref.value.trim(), path: form.path.value.trim() });
  } else {
    throw new Error('choose a zip file or give a repository address');
  }
  const job = await api('/api/jobs', options);
  form.reset();
  await refresh();
  await open(job.id);
});

$('#cancel').onclick = () => api(`/api/jobs/${current}/cancel`, { method: 'POST' })
  .then(show)
  .catch((error) => say(error.message));
$('#signout').onclick = async () => {
  await api('/api/session', { method: 'DELETE' });
  signedIn(false);
};

refresh().catch(() => signedIn(false));
