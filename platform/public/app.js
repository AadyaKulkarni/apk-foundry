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
  // Keep the list's states current while anything is still running.
  clearTimeout(listTimer);
  if (jobs.some((job) => !DONE.includes(job.state))) {
    listTimer = setTimeout(() => refresh().catch(() => {}), 3000);
  }
}

function show(job) {
  $('#title').textContent = job.source;
  $('#state').textContent = job.state;
  $('#error').textContent = job.error ?? '';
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
