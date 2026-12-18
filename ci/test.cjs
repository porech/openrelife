// Shared by GitLab branch pipelines and the reusable GitHub workflow.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { runtimePaths } = require('../electron-app/runtime');
const windows = process.platform === 'win32';
const target = process.platform + '-' + process.arch;
const { uv, python } = runtimePaths(path.resolve('electron-app'), path.resolve('.venv'));

function run(command, ...args) {
  execFileSync(command, args, { stdio: 'inherit' });
}

run(process.execPath, 'electron-app/scripts/download-uv.js', target);
run(uv, 'sync', '--locked', '--python', '3.11', ...(windows ? ['--extra', 'windows'] : []));
// Keep independent evidence from slow native runners even when a check fails.
for (const command of [
  [process.execPath, '--test',
    'electron-app/tests/agent-security.test.cjs',
    'electron-app/tests/runtime.test.cjs',
    'electron-app/tests/agent-gestures.test.cjs',
  ],
  [process.execPath, 'electron-app/tests/backend-smoke.cjs'],
  [python, '-m', 'pytest', 'tests', windows ? '-v' : '-q', '--junitxml=reports/pytest.xml'],
]) {
  try {
    run(...command);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
