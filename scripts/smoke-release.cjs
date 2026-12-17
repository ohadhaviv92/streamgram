#!/usr/bin/env node
// Run against an extracted portable release with the Node version being tested.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');

(async () => {
  const root = path.resolve(process.argv[2]);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-release-smoke-'));
  try {
    for (const restarted of [false, true]) {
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
      const base = `http://127.0.0.1:${port}`;
      try {
        let ready = false;
        for (let attempt = 0; attempt < 150; attempt++) {
          if (child.exitCode !== null) throw new Error(output);
          try {
            const health = await fetch(`${base}/health`);
            await health.arrayBuffer();
            if (health.ok) { ready = true; break; }
          } catch { /* Wait for startup. */ }
          await new Promise((done) => setTimeout(done, 100));
        }
        assert.ok(ready, output);
        for (const resource of ['/', '/js/app.js', '/styles.css', '/assets/tag-assistant/instructions-en.png', '/setup/status']) {
          const response = await fetch(`${base}${resource}`);
          await response.arrayBuffer();
          assert.equal(response.status, 200, resource);
        }
        for (const language of ['en', 'he', 'ru', 'ar', 'es']) {
          const playlist = await fetch(`${base}/assets/tag-assistant/instructions-${language}.m3u8`);
          assert.equal(playlist.status, 200, `${language} instruction playlist`);
          const text = await playlist.text();
          assert.ok(text.startsWith('#EXTM3U'));
          const segmentPath = text.split('\n').find((line) => line && !line.startsWith('#'));
          assert.ok(segmentPath, `${language} instruction segment URL`);
          const segmentUrl = new URL(segmentPath, playlist.url);
          const segment = await fetch(segmentUrl);
          assert.equal(segment.status, 200, `${language} instruction segment`);
          assert.ok(segment.headers.get('content-type').startsWith('video/mp2t'));
          const bytes = Buffer.from(await segment.arrayBuffer());
          assert.ok(bytes.length > 0 && bytes.length % 188 === 0);
          assert.equal(bytes[0], 0x47);
          const partial = await fetch(segmentUrl, { headers: { Range: 'bytes=0-187' } });
          assert.equal(partial.status, 206);
          assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 188));
        }
        const status = await (await fetch(`${base}/setup/status`)).json();
        assert.equal(status.managementInitialized, restarted);
        const missing = await fetch(`${base}/missing-account/manifest.json`);
        await missing.arrayBuffer();
        assert.notEqual(missing.status, 200);
        if (!restarted) {
          const initialized = await fetch(`${base}/setup/initialize`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
            body: JSON.stringify({ adminProtection: true, adminPassword: 'smoke-test-password' }),
          });
          assert.equal(initialized.status, 200, await initialized.text());
          const config = JSON.parse(fs.readFileSync(path.join(cwd, 'data', 'config.json'), 'utf8'));
          assert.equal(config.managementInitialized, true);
          assert.ok(config.adminPasswordHash);
        } else {
          const manifest = await fetch(`${base}/smoke-account/manifest.json`);
          assert.equal(manifest.status, 200);
          assert.equal(typeof (await manifest.json()).id, 'string');
        }
        child.kill('SIGTERM');
        const exitCode = await exited;
        // Windows terminates child processes instead of delivering POSIX SIGTERM.
        if (process.platform === 'win32') assert.ok(exitCode === 0 || exitCode === 1 || child.signalCode === 'SIGTERM', output);
        else assert.ok(exitCode === 0 || child.signalCode === 'SIGTERM', output);
      } finally {
        if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
        clearTimeout(timeout);
      }
      if (!restarted) {
        // Offline fixture: manifest generation must not connect a Telegram client.
        const file = path.join(cwd, 'data', 'config.json');
        const config = JSON.parse(fs.readFileSync(file, 'utf8'));
        config.users = { 'smoke-account': { token: 'smoke-account', phone: '+10000000000', sessionString: 'offline-smoke-fixture' } };
        fs.writeFileSync(file, JSON.stringify(config));
      }
    }
    console.log(`PASS extracted release, setup persistence and manifest on ${process.version} ${process.platform}/${process.arch}`);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
