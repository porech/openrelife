"""Bound OCR retries and preserve disk headroom across application restarts."""
import json
import math
import os
from pathlib import Path
import shutil
import threading
import time

OCR_MIN_FREE_BYTES = 10 * 2**30
CAPTURE_MIN_FREE_BYTES = 2 * 2**30
MAX_CONSECUTIVE_FAILURES = 2
INITIAL_RETRY_SECONDS = 60
MAX_RETRY_SECONDS = 3600


class OcrSafetyError(RuntimeError):
    """Text recognition cannot safely start; leave pending frames untouched."""


class OcrSafetyGuard:
    def __init__(self, storage):
        self.storage = Path(storage)
        self.state_path = self.storage / "ocr-safety.json"
        self._lock = threading.RLock()

    def _read(self):
        try:
            state = json.loads(self.state_path.read_text())
            if (not isinstance(state, dict) or not isinstance(state.get("paused"), bool)
                    or type(state.get("consecutive_failures")) is not int
                    or state["consecutive_failures"] < 0):
                raise ValueError("Invalid OCR safety state")
            if state["paused"]:
                # Old releases stored a failure time and a manual-resume message.
                self._schedule_retry(state)
            return state
        except FileNotFoundError:
            return {"paused": False, "consecutive_failures": 0}
        except (OSError, ValueError, OverflowError):
            return {"paused": True, "consecutive_failures": 0,
                    "reason": "Text recognition is paused because its safety state cannot be read. Resume it in settings."}

    @staticmethod
    def _schedule_retry(state):
        failures = state["consecutive_failures"]
        when = state.get("updated_at")
        if (failures < MAX_CONSECUTIVE_FAILURES or type(when) not in (int, float)
                or not math.isfinite(when) or when <= 0):
            raise ValueError("Invalid OCR failure state")
        exponent = min(failures - MAX_CONSECUTIVE_FAILURES, 6)
        delay = min(INITIAL_RETRY_SECONDS * 2**exponent, MAX_RETRY_SECONDS)
        state.update(paused=True, retry_at=when + delay,
                     reason="Text recognition paused after repeated worker failures.")

    def _write(self, state):
        temporary = self.state_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(state) + "\n")
        os.replace(temporary, self.state_path)

    def status(self):
        with self._lock:
            state = self._read()
        try:
            state["disk_free_bytes"] = shutil.disk_usage(self.storage).free
        except OSError:
            # An unavailable volume must not terminate the worker thread.
            state["disk_free_bytes"] = 0
            state["disk_unavailable"] = True
        state["minimum_free_bytes"] = OCR_MIN_FREE_BYTES
        return state

    def ensure_available(self, *, retry=False):
        state = self.status()
        if state["paused"] and not (retry and state.get("retry_at", math.inf) <= time.time()):
            raise OcrSafetyError(state.get("reason", "Text recognition is paused. Resume it in settings."))
        if state["disk_free_bytes"] < OCR_MIN_FREE_BYTES:
            raise OcrSafetyError("Text recognition is paused until at least 10 GiB of disk space is available.")

    def record_failure(self, reason):
        with self._lock:
            state = self._read()
            count = int(state.get("consecutive_failures", 0)) + 1
            state.update(consecutive_failures=count, updated_at=time.time(), last_failure=reason)
            if count >= MAX_CONSECUTIVE_FAILURES:
                self._schedule_retry(state)
            self._write(state)
            return state

    def record_success(self):
        with self._lock:
            state = self._read()
            if state.get("consecutive_failures"):
                self._write({"paused": False, "consecutive_failures": 0, "updated_at": time.time()})

    def reset(self):
        with self._lock:
            self._write({"paused": False, "consecutive_failures": 0, "updated_at": time.time()})

    def capture_available(self):
        return shutil.disk_usage(self.storage).free >= CAPTURE_MIN_FREE_BYTES
