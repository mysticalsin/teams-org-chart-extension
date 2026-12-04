import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir, networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';

/* The server runs as a child on temporary roots and a free port, with
   --no-open. Nothing here crawls, so no Chrome is ever launched, and the real
   data/ and .session/ are never touched. */
const SCRIPT = fileURLToPath(new URL('../src/server.js', import.meta.url));

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

async function startServer(t) {
  const base = mkdtempSync(resolve(tmpdir(), 'crawler-server-'));
  const dataDir = resolve(base, 'data');
  const sessionDir = resolve(base, '.session');
  const port = await freePort();
  const env = { ...process.env, CRAWLER_DATA_DIR: dataDir, CRAWLER_SESSION_DIR: sessionDir };
  delete env.CRAWLER_COMPANY;
  delete env.PORT;

  const child = spawn(process.execPath, [SCRIPT, '--port', String(port), '--no-open'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((done) => child.once('exit', done));
      child.kill('SIGKILL');
      await gone;
    }
    rmSync(base, { recursive: true, force: true });
  });

  await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`server did not start:\n${output}`)), 15_000);
    const watch = (chunk) => {
      output += chunk;
      if (output.includes('Open at')) {
        clearTimeout(timer);
        done();
      }
    };
    child.stdout.on('data', watch);
    child.stderr.on('data', watch);
    child.once('exit', (code) => {
      clearTimeout(timer);
      fail(new Error(`server exited with ${code}:\n${output}`));
    });
  });

  return { port, dataDir, sessionDir, child };
}

/** A raw request, so Host and Origin can be set to anything. */
function send(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { Host: `localhost:${port}`, ...headers } },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(raw);
          } catch {
            json = undefined;
          }
          done({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const post = (port, path, data, headers = {}) =>
  send(port, {
    method: 'POST',
    path,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });

const companiesOnDisk = (dataDir) => readdirSync(resolve(dataDir, 'companies')).sort();

async function seed(port) {
  const a = await post(port, '/api/companies/new', { name: 'Acme' });
  const b = await post(port, '/api/companies/new', { name: 'Beta' });
  assert.equal(a.status, 200, a.raw);
  assert.equal(b.status, 200, b.raw);
  return [a.json.company.slug, b.json.company.slug];
}

test('the server refuses a foreign Host, a foreign Origin and a non-JSON POST', async (t) => {
  const { port } = await startServer(t);

  assert.equal((await send(port, { path: '/api/org' })).status, 200);
  assert.equal((await send(port, { path: '/api/org', headers: { Host: `127.0.0.1:${port}` } })).status, 200);
  assert.equal(
    (await send(port, { path: '/api/org', headers: { Origin: `http://127.0.0.1:${port}` } })).status,
    200,
  );

  for (const host of [`evil.test:${port}`, 'localhost', `localhost:${port + 1}`, `[::1]:${port}`]) {
    for (const path of ['/', '/api/org', '/api/csv', '/api/progress', '/api/companies']) {
      const res = await send(port, { path, headers: { Host: host } });
      assert.equal(res.status, 403, `${host} ${path}`);
      assert.match(res.json.error, /localhost/);
    }
  }

  for (const origin of ['http://evil.test', 'null', `https://localhost:${port}`, `http://localhost:${port + 1}`]) {
    const res = await post(port, '/api/stop', {}, { Origin: origin });
    assert.equal(res.status, 403, origin);
    assert.equal(typeof res.json.error, 'string');
    assert.equal((await send(port, { path: '/api/org', headers: { Origin: origin } })).status, 403);
  }

  // What a website can send without asking the browser first.
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', undefined]) {
    const headers = type ? { 'Content-Type': type } : {};
    const res = await send(port, {
      method: 'POST',
      path: '/api/companies/new',
      headers,
      body: JSON.stringify({ name: 'Smuggled' }),
    });
    assert.equal(res.status, 415, String(type));
  }
  const companies = await send(port, { path: '/api/companies' });
  assert.deepEqual(companies.json.companies, []);

  assert.equal((await post(port, '/api/stop', {}, { 'Content-Type': 'application/json; charset=utf-8' })).status, 200);

  const broken = await send(port, {
    method: 'POST',
    path: '/api/companies/new',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(broken.status, 400);
});

test('remove only accepts the slug of a listed company, and does not persist a guessed active one', async (t) => {
  const { port, dataDir } = await startServer(t);
  const [acme, beta] = await seed(port);
  assert.deepEqual(companiesOnDisk(dataDir), [acme, beta].sort());

  for (const body of [
    { confirm: true },
    { confirm: true, slug: '' },
    { confirm: true, slug: '.' },
    { confirm: true, slug: '..' },
    { confirm: true, slug: `${acme}/..` },
    { confirm: true, slug: `./${acme}` },
    { confirm: true, slug: ['acme'] },
    { confirm: true, slug: 'nobody' },
  ]) {
    const res = await post(port, '/api/companies/remove', body);
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(body)} -> ${res.status}`);
    assert.deepEqual(companiesOnDisk(dataDir), [acme, beta].sort(), JSON.stringify(body));
  }

  for (const action of ['active', 'rename']) {
    for (const slug of [undefined, '', '.', `${acme}/..`]) {
      const res = await post(port, `/api/companies/${action}`, { slug, name: 'X' });
      assert.ok(res.status >= 400 && res.status < 500, `${action} ${slug} -> ${res.status}`);
    }
  }
  assert.deepEqual(companiesOnDisk(dataDir), [acme, beta].sort());

  // Without confirmation nothing goes, even with a valid slug.
  assert.equal((await post(port, '/api/companies/remove', { slug: acme })).status, 400);
  assert.deepEqual(companiesOnDisk(dataDir), [acme, beta].sort());

  // Beta was created last, so it is the active one; removing it leaves a guess.
  const activeFile = resolve(dataDir, 'active-company.json');
  assert.ok(existsSync(activeFile));
  const removed = await post(port, '/api/companies/remove', { slug: beta, confirm: true });
  assert.equal(removed.status, 200, removed.raw);
  assert.equal(removed.json.active, acme, 'the screen still gets a company to show');
  assert.deepEqual(companiesOnDisk(dataDir), [acme]);
  assert.equal(existsSync(activeFile), false, 'the guess must not be written as the user choice');

  const listed = await send(port, { path: '/api/companies' });
  assert.equal(listed.json.active, acme);

  // Choosing it in the UI is what persists it.
  assert.equal((await post(port, '/api/companies/active', { slug: acme })).status, 200);
  assert.ok(existsSync(activeFile));
});

test('the server is not reachable on a non-loopback address', async (t) => {
  const addresses = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && !i.internal && i.family === 'IPv4')
    .map((i) => i.address);
  if (addresses.length === 0) {
    t.skip('this machine has no non-loopback IPv4 address');
    return;
  }
  const { port } = await startServer(t);
  for (const address of addresses) {
    const reached = await new Promise((done) => {
      const socket = connect({ host: address, port });
      socket.setTimeout(3000);
      socket.once('connect', () => {
        socket.destroy();
        done(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        done(false);
      });
      socket.once('error', () => done(false));
    });
    assert.equal(reached, false, `${address}:${port} accepted a connection`);
  }
});
