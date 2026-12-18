const test = require('node:test');
const assert = require('node:assert/strict');
const { runtimePaths, backendOptions } = require('../runtime');

test('x64 Windows uses the bundled exe, Windows extras and a private stdin pipe', () => {
  const root = 'C:\\Program Files\\OpenReLife\\resources';
  const venv = 'D:\\Utente è\\venv';
  const paths = runtimePaths(root, venv, 'win32', 'x64');
  assert.equal(paths.uv, root + '\\runtime\\win32-x64\\uv.exe');
  assert.equal(paths.python, venv + '\\Scripts\\python.exe');
  assert.deepEqual(paths.syncArgs.slice(-2), ['--extra', 'windows']);
  const { env, stdio } = backendOptions(venv, { Path: 'C:\\Windows', OPENRELIFE_CONTROL_TOKEN: 'stale' }, 'win32');
  assert.equal(env.PATH, venv + '\\Scripts;C:\\Windows');
  assert.equal(env.Path, undefined);
  assert.equal(env.OPENRELIFE_CONTROL_TOKEN, undefined);
  assert.equal(env.OPENRELIFE_CONTROL_FD, '0');
  assert.deepEqual(stdio, ['pipe', 'pipe', 'pipe']);
});

for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
  test(platform + '-' + arch + ' retains POSIX environment and control FD', () => {
    const paths = runtimePaths('/resources', '/venv', platform, arch);
    assert.equal(paths.uv, '/resources/runtime/' + platform + '-' + arch + '/uv');
    assert.equal(paths.python, '/venv/bin/python');
    assert.ok(!paths.syncArgs.includes('windows'));
    const { env, stdio } = backendOptions('/venv', { PATH: '/usr/bin' }, platform);
    assert.equal(env.PATH, '/venv/bin:/usr/bin');
    assert.equal(env.OPENRELIFE_CONTROL_FD, '3');
    assert.equal(stdio[3], 'pipe');
  });
}

test('Windows recording reports missing native components separately', () => {
  const { checkWindowsCaptureRuntime } = require('../runtime');
  const root = 'C:\\Windows';
  checkWindowsCaptureRuntime(root, file => file.startsWith(root + '\\System32\\'));
  assert.throws(() => checkWindowsCaptureRuntime(root, file => !file.endsWith('vcruntime140_1.dll')),
    /Visual C\+\+.*vcruntime140_1/);
  assert.throws(() => checkWindowsCaptureRuntime(root, file => !file.endsWith('mfplat.dll')),
    /Media Feature Pack.*mfplat/);
});

const {
  parseTaskbarTheme, windowsTrayIcon
} = require('../windows-tray');

test('Windows taskbar follows the system theme independently of the app theme', () => {
  const output = 'HKEY_CURRENT_USER\\...\r\n    AppsUseLightTheme    REG_DWORD    0x1\r\n';
  assert.equal(parseTaskbarTheme(output + '    SystemUsesLightTheme    REG_DWORD    0x0\r\n'), true);
  assert.equal(parseTaskbarTheme('SystemUsesLightTheme REG_DWORD 0x1'), false);
  assert.equal(parseTaskbarTheme(output), null);
  assert.equal(parseTaskbarTheme('SystemUsesLightTheme REG_DWORD 0x10'), null);
});

test('Windows tray tint keeps transparent pixels and antialiased edges', () => {
  const size = { width: 3, height: 1 };
  const icon = {
    getSize: () => size,
    toBitmap: () => Buffer.from([0,0,0,0, 20,30,40,90, 1,2,3,255])
  };
  const nativeImage = { createFromBitmap(pixels, dimensions) {
    assert.deepEqual(dimensions, size);
    return [...pixels];
  } };
  assert.deepEqual(windowsTrayIcon(nativeImage, icon, true), [0,0,0,0, 90,90,90,90, 255,255,255,255]);
  assert.deepEqual(windowsTrayIcon(nativeImage, icon, false), [0,0,0,0, 0,0,0,90, 0,0,0,255]);
});
