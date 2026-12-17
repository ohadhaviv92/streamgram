#!/usr/bin/env node
// Build on Linux with GNU tar and zip. Never copy the working tree or runtime data wholesale.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tag = process.env.RELEASE_TAG || `v${pkg.version}`;
if (tag !== `v${pkg.version}` || !/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag)) {
  throw new Error('RELEASE_TAG must match package.json version');
}
const destination = path.resolve(process.argv[2] || path.join(root, 'release-artifacts'));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'streamgram-package-'));
const stage = path.join(temporary, 'runtime');
const videos = path.join(temporary, 'tutorials');
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' });
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const epoch = execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

function walk(folder, visit) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (visit(file, entry) !== false && entry.isDirectory()) walk(file, visit);
  }
}

function archive(folder, name) {
  run('tar', ['--hard-dereference', '--sort=name', `--mtime=@${epoch}`, '--owner=0', '--group=0', '--numeric-owner',
    '-czf', path.join(destination, name), '-C', folder, '.']);
}

try {
  run('pnpm', ['run', 'build']);
  fs.mkdirSync(stage);
  for (const file of ['package.json', 'pnpm-lock.yaml']) fs.copyFileSync(path.join(root, file), path.join(stage, file));
  run('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.node-linker=hoisted'], stage);
  // cifrante falls back to WASM/JS when its optional platform addons are absent.
  // Install from the full frozen graph first: pnpm 10.11's hoisted linker cannot
  // resolve this graph reliably with --no-optional. Keep regular installs native.
  fs.rmSync(path.join(stage, 'node_modules', '@cifrante'), { recursive: true, force: true });
  for (const name of ['dist', 'public']) fs.cpSync(path.join(root, name), path.join(stage, name), { recursive: true });
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  // TypeScript output may include compiled tests and stale files from previous builds.
  // Compile source into a fresh output directory below.
  fs.rmSync(path.join(stage, 'dist'), { recursive: true, force: true });
  run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json', '--outDir', path.join(stage, 'dist'), '--incremental', 'false']);
  walk(stage, (file, entry) => {
    if (entry.isDirectory() && entry.name === '.bin') {
      fs.rmSync(file, { recursive: true, force: true });
      return false;
    }
    if (entry.isSymbolicLink()) throw new Error(`Package contains a symlink: ${path.relative(stage, file)}`);
    if (entry.isFile() && /\.(node|so|dll|dylib|exe)$/i.test(entry.name)) {
      throw new Error(`Native runtime binary requires a platform-specific release: ${path.relative(stage, file)}`);
    }
    if (entry.isFile() && (/\.(map|d\.ts|d\.cts|d\.mts)$/.test(entry.name) || /\.spec\.(js|ts)$/.test(entry.name))) fs.rmSync(file);
  });
  const tutorialPath = path.join('public', 'assets', 'tag-assistant');
  fs.mkdirSync(path.join(videos, tutorialPath), { recursive: true });
  for (const file of fs.readdirSync(path.join(stage, tutorialPath))) {
    if (file.endsWith('.mp4')) fs.renameSync(path.join(stage, tutorialPath, file), path.join(videos, tutorialPath, file));
  }
  fs.rmSync(path.join(stage, 'pnpm-lock.yaml'));
  fs.writeFileSync(path.join(stage, 'streamgram-release.json'), JSON.stringify({
    schemaVersion: 1, version: pkg.version, commit, node: '>=20.19.0',
    layout: 'hoisted', tutorialVideos: 'separate-asset', nativeBinaries: false,
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(stage, 'RUNNING.txt'),
    'Requires Node.js >=20.19.0. No install or compilation required.\n'
    + 'Run from the extracted directory: node dist/main.js\n'
    + 'Open http://localhost:3000/ and complete setup. Keep data/ private.\n'
    + 'Optional: extract the matching tutorials archive into this directory.\n'
    + 'See https://github.com/ohadhaviv92/streamgram for configuration and hosting instructions.\n');
  fs.mkdirSync(destination, { recursive: true });
  const names = [`streamgram-${tag}-portable.tar.gz`, `streamgram-${tag}-tutorials.tar.gz`, `streamgram-${tag}-portable.zip`];
  archive(stage, names[0]);
  archive(videos, names[1]);
  // Match the source commit timestamp and omit host-specific ZIP metadata.
  walk(stage, (file) => fs.utimesSync(file, Number(epoch), Number(epoch)));
  fs.utimesSync(stage, Number(epoch), Number(epoch));
  // zip updates existing archives, so remove old entries when rebuilding a version.
  fs.rmSync(path.join(destination, names[2]), { force: true });
  run('zip', ['-X', '-q', '-r', path.join(destination, names[2]), '.'], stage);
  const sums = names.map((name) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(destination, name))).digest('hex')}  ${name}`);
  fs.writeFileSync(path.join(destination, 'SHA256SUMS'), sums.join('\n') + '\n');
  console.log(`Packaged ${tag} (${commit.slice(0, 12)}) in ${destination}`);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
