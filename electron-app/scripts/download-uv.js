const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const version = '0.13.13';
// SHA-256 digests of upstream release archives, checked before extraction.
const targets = {
  'darwin-arm64': ['uv-aarch64-apple-darwin.tar.gz', '9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5'],
  'darwin-x64': ['uv-x86_64-apple-darwin.tar.gz', '3d03adbdd9f943190a6cc21042396d084f5389a2f2fdeea947616ed8f39d90f5'],
  'win32-x64': ['uv-x86_64-pc-windows-msvc.zip', 'b656d0fee47bfac6d2656743c74131b248aaadcfa7359fa0b0c05b07d8ed576a'],
  'linux-arm64': ['uv-aarch64-unknown-linux-gnu.tar.gz', '0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e'],
  'linux-x64': ['uv-x86_64-unknown-linux-gnu.tar.gz', 'f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9']
};

async function install(target) {
  if (!Object.hasOwn(targets, target)) throw new Error('Unsupported runtime: ' + target);
  const [name, digest] = targets[target];
  const url = 'https://github.com/astral-sh/uv/releases/download/' + version + '/' + name;
  let bytes;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
    if (response.ok) {
      bytes = Buffer.from(await response.arrayBuffer());
      break;
    }
    await response.body?.cancel();
    if (attempt === 3 || ![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(name + ': HTTP ' + response.status);
    }
    console.warn(name + ': HTTP ' + response.status + ', retrying download');
    await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('SHA-256 mismatch: ' + name);
  }
  const dir = path.join(__dirname, '..', 'runtime', target);
  fs.mkdirSync(dir, { recursive: true });
  const temp = fs.mkdtempSync(path.join(dir, 'download-'));
  try {
    const archive = path.join(temp, name);
    fs.writeFileSync(archive, bytes);
    const windows = name.endsWith('.zip');
    if (windows && process.platform !== 'win32') {
      execFileSync('unzip', ['-q', archive, '-d', temp]);
    } else {
      // Windows ships bsdtar with ZIP support.
      const tar = windows ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
      execFileSync(tar, ['-xf', archive, '-C', temp]);
    }
    const binary = windows ? 'uv.exe' : 'uv';
    const source = windows ? path.join(temp, binary) : path.join(temp, name.slice(0, -7), binary);
    fs.chmodSync(source, 0o755);
    fs.renameSync(source, path.join(dir, binary));
    console.log('Verified uv ' + version + ' for ' + target);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const selected = process.argv.slice(2);
if (!selected.length) {
  if (process.platform === 'darwin') selected.push('darwin-arm64', 'darwin-x64');
  else selected.push(process.platform + '-' + process.arch);
}
Promise.all(selected.map(install)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
