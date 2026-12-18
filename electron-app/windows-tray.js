const { execFile } = require('node:child_process');
const path = require('node:path');

function readTaskbarTheme(callback) {
  // Windows can use opposite colors for apps and the taskbar.
  const root = process.env.SystemRoot;
  if (!root || !path.win32.isAbsolute(root)) return callback(null);
  execFile(path.win32.join(root, 'System32', 'reg.exe'), [
    'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
    '/v', 'SystemUsesLightTheme'
  ], { windowsHide: true, timeout: 2500 }, (error, output) => {
    callback(error ? null : parseTaskbarTheme(output));
  });
}

function parseTaskbarTheme(output) {
  const match = /^\s*SystemUsesLightTheme\s+REG_DWORD\s+0x0*([01])\s*$/im.exec(output);
  return match ? match[1] === '0' : null;
}

function windowsTrayIcon(nativeImage, icon, dark) {
  const pixels = icon.toBitmap({ scaleFactor: 1 });
  // NativeImage uses premultiplied BGRA on Windows. Retain the template's
  // alpha, including partially transparent edges and the pause indicator.
  for (let i = 0; i < pixels.length; i += 4) {
    const value = dark ? pixels[i + 3] : 0;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
  }
  return nativeImage.createFromBitmap(pixels, icon.getSize());
}

module.exports = { parseTaskbarTheme, readTaskbarTheme, windowsTrayIcon };
