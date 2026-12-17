"""Give every test a disposable application store before configuration imports."""
import logging
import sys
import tempfile

import pytest

# Interactive diagnostics inspect the foreground desktop and are never tests.
collect_ignore = ["test_window_attrs.py", "test_incognito.py"]

# openrelife.config calls argparse.parse_args() at module import time, which
# would otherwise consume pytest's own CLI args and SystemExit. Never let test
# logging, databases, settings, or safety state touch the installed app's store.
_test_storage = tempfile.TemporaryDirectory(prefix="openrelife-tests-")
sys.argv = [sys.argv[0], "--storage-path", _test_storage.name]


def pytest_unconfigure(config):
    # Windows refuses to delete a file still held by the capture logger.
    logger = logging.getLogger('openrelife.capture')
    for handler in list(logger.handlers):
        if isinstance(handler, logging.FileHandler):
            logger.removeHandler(handler)
            handler.close()
    _test_storage.cleanup()


@pytest.fixture
def make_symlink():
    """Only skip link-specific checks when Windows denies link creation."""
    def create(link, target, *, directory=False):
        try:
            link.symlink_to(target, target_is_directory=directory)
        except OSError as exc:
            if sys.platform == "win32" and exc.winerror == 1314:
                pytest.skip("This Windows account cannot create symbolic links")
            raise

    return create
