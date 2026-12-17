const path = require('node:path');

// Keep the layout identical in development, packaged builds and smoke tests.
function runtimePaths(root, venv, platform = process.platform, arch = process.arch) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const scripts = paths.join(venv, windows ? 'Scripts' : 'bin');
  return {
    uv: paths.join(root, 'runtime', platform + '-' + arch, windows ? 'uv.exe' : 'uv'),
    python: paths.join(scripts, windows ? 'python.exe' : 'python'),
    scripts,
    syncArgs: ['sync', '--frozen', '--no-dev', '--no-install-project', '--python', '3.11',
      ...(windows ? ['--extra', 'windows'] : [])],
  };
}

function backendOptions(venv, env = process.env, platform = process.platform) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const { scripts } = runtimePaths('', venv, platform);
  // Windows treats Path and PATH as the same key. Pass only one to CreateProcess.
  const inherited = { ...env };
  const pathKey = windows && Object.keys(env).find(key => key.toLowerCase() === 'path');
  const search = env[pathKey || 'PATH'] || '';
  if (pathKey) delete inherited[pathKey];
  delete inherited.OPENRELIFE_CONTROL_TOKEN;
  // Windows does not reliably inherit extra CRT descriptors. Use a private
  // stdin pipe there, keeping the token out of command lines and environment.
  const fd = windows ? 0 : 3;
  return {
    windowsHide: true,
    stdio: windows ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
    env: {
      ...inherited,
      OPENRELIFE_CONTROL_FD: String(fd),
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      VIRTUAL_ENV: venv,
      PATH: [scripts, search].filter(Boolean).join(paths.delimiter),
      PYTHONPATH: ''
    }
  };
}

// Fail before starting a recording that cannot be processed on a clean desktop.
function checkWindowsCaptureRuntime(systemRoot, exists) {
  const missing = [];
  for (const [component, files] of [
    ['Microsoft Visual C++ v14 Redistributable (x64)', ['msvcp140', 'vcruntime140', 'vcruntime140_1']],
    ['Windows Media Feature Pack', ['mf', 'mfplat', 'mfreadwrite']],
  ]) {
    const absent = files.filter(name => !exists(path.win32.join(systemRoot, 'System32', name + '.dll')));
    if (absent.length) missing.push(component + ' (' + absent.join(', ') + ')');
  }
  if (missing.length) {
    throw new Error('Install the following Windows components and restart OpenReLife:\n' + missing.join('\n'));
  }
}

module.exports = { runtimePaths, backendOptions, checkWindowsCaptureRuntime };
