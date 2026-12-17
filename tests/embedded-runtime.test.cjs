// Run after pnpm run build: node --test tests/embedded-runtime.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const net = require('node:net');

const entry = resolve(__dirname, '../dist/main.js');

async function run(script, env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'sg-embedded-'));
  const child = spawn(process.execPath, ['-e', script], {
    cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    const code = await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('close', done);
    });
    return { code, output };
  } finally {
    clearTimeout(timer);
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('embedded startup exposes an app, owns no SIGTERM hooks, and closes cleanly', async () => {
  const result = await run(`
    const before = process.listenerCount('SIGTERM');
    require(${JSON.stringify(entry)}).startup.then(async app => {
      if (process.listenerCount('SIGTERM') !== before) throw Error('signal ownership changed');
      const port = app.getHttpServer().address().port;
      if (!(await fetch('http://127.0.0.1:' + port + '/health')).ok) throw Error('health failed');
      await app.close();
      console.log('HOST_CLOSED_APP');
    }).catch(() => { process.exitCode = 2; });
  `, { STREAMGRAM_EMBEDDED: '1', PORT: '0' });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /HOST_CLOSED_APP/);
});

test('address-in-use failure exits standalone but leaves the embedded host alive', async () => {
  const server = net.createServer();
  await new Promise((done) => server.listen(0, '0.0.0.0', done));
  try {
    const port = String(server.address().port);
    const standalone = await run(`require(${JSON.stringify(entry)})`, {
      STREAMGRAM_EMBEDDED: '0', PORT: port,
    });
    assert.equal(standalone.code, 1, standalone.output);
    const embedded = await run(`
      require(${JSON.stringify(entry)}).startup.then(
        () => { process.exitCode = 2; },
        error => {
          if (error.code !== 'EADDRINUSE') { process.exitCode = 3; return; }
          setTimeout(() => console.log('HOST_SURVIVED'), 50);
        }
      );
    `, { STREAMGRAM_EMBEDDED: '1', PORT: port });
    assert.equal(embedded.code, 0, embedded.output);
    assert.match(embedded.output, /HOST_SURVIVED/);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('dependency initialization failure rejects without aborting or leaking a timer', async () => {
  const result = await run(`
    require('node:fs').writeFileSync('data', 'blocks directory creation');
    require(${JSON.stringify(entry)}).startup.then(
      () => { process.exitCode = 2; },
      () => setTimeout(() => console.log('INITIALIZATION_FAILURE_SURVIVED'), 50)
    );
  `, { STREAMGRAM_EMBEDDED: '1', PORT: '0' });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /INITIALIZATION_FAILURE_SURVIVED/);
});
