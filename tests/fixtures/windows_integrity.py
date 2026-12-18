"""Child and grandchild both exercise the mandatory integrity boundary."""
from pathlib import Path
import subprocess
import sys

root = Path(sys.argv[1])
canary = root / 'canary.txt'
assert canary.read_text() == 'unchanged'
Path('scratch.txt').write_text('allowed')
for action in (lambda: canary.open('r+b'), lambda: (root / 'unexpected.txt').touch(), canary.unlink):
    try:
        action()
    except PermissionError:
        continue
    raise AssertionError('Unexpected archive write access')
print('write denied', flush=True)
if len(sys.argv) == 2:
    subprocess.run([sys.executable, '-I', '-B', __file__, str(root), 'child'], check=True)
