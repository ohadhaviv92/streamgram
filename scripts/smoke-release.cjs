#!/usr/bin/env node
// Run inside an extracted portable release with the Node version being tested.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

(async () => {
  const root = path.resolve(process.argv[2]);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-release-smoke-'));
  const reservation = net.createServer();
  await new Promise((done) => reservation.listen(0, '127.0.0.1', done));
  const port = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  const child = spawn(process.execPath, [path.join(root, 'dist', 'main.js')], {
    cwd, env: { ...process.env, PORT: String(port), STREAMGRAM_EMBEDDED: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const exited = new Promise((done, reject) => { child.once('close', done); child.once('error', reject); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 150; attempt++) {
      if (child.exitCode !== null) throw new Error(output);
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { ready = true; break; }
      } catch { /* Wait for startup. */ }
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.ok(ready, output);
    for (const resource of ['/', '/js/app.js', '/styles.css', '/assets/tag-assistant/instructions-en.png', '/setup/status']) {
      assert.equal((await fetch(`http://127.0.0.1:${port}${resource}`)).status, 200, resource);
    }
    const status = await (await fetch(`http://127.0.0.1:${port}/setup/status`)).json();
    assert.equal(status.managementInitialized, false);
    // A private account manifest must not silently resolve to some default user.
    assert.notEqual((await fetch(`http://127.0.0.1:${port}/missing-account/manifest.json`)).status, 200);
    child.kill('SIGTERM');
    assert.equal(await exited, 0, output);
    console.log(`PASS extracted release on ${process.version} ${process.platform}/${process.arch}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    clearTimeout(timeout);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
