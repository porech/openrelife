import logging
import logging.handlers
import os
import queue
import sys as _sys
import time
import threading
from typing import List, Tuple

import mss
import numpy as np
from PIL import Image

from openrelife.config import appdata_folder, screenshots_path, args
from openrelife.database import insert_entry_stub, update_entry_ocr, get_pending_ocr_timestamps, get_pending_ocr_timestamps_in_set
from openrelife.nlp import get_embedding
from openrelife.ocr import extract_text_from_image
from openrelife.ocr_safety import OcrSafetyError, OcrSafetyGuard
from openrelife.utils import (
    get_active_app_name,
    get_active_window_title,
    is_user_active,
    is_browser_incognito,
    is_self_capture,
    has_screen_permission,
)

# File logger for capture/OCR diagnostics
_log_path = os.path.join(appdata_folder, "capture.log")
_logger = logging.getLogger("openrelife.capture")
_logger.setLevel(logging.DEBUG)
_file_handler = logging.handlers.RotatingFileHandler(
    _log_path, maxBytes=2 * 1024 * 1024, backupCount=3
)
_file_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
_logger.addHandler(_file_handler)

# Queue for pending OCR work: timestamps only (8 bytes each, no memory concern)
_ocr_queue: queue.Queue = queue.Queue(maxsize=50000)
_ocr_guard = OcrSafetyGuard(appdata_folder)
_ocr_run_lock = threading.Lock()
_ocr_settings_changed = threading.Event()


def get_ocr_safety_status():
    return _ocr_guard.status()


def reset_ocr_safety():
    _ocr_guard.reset()
    _ocr_settings_changed.set()


def mean_structured_similarity_index(
    img1: np.ndarray, img2: np.ndarray, L: int = 255
) -> float:
    """Calculates the Mean Structural Similarity Index (MSSIM) between two images.

    Args:
        img1: The first image as a NumPy array (RGB).
        img2: The second image as a NumPy array (RGB).
        L: The dynamic range of the pixel values (default is 255).

    Returns:
        The MSSIM value between the two images (float between -1 and 1).
    """
    K1, K2 = 0.01, 0.03
    C1, C2 = (K1 * L) ** 2, (K2 * L) ** 2

    def rgb2gray(img: np.ndarray) -> np.ndarray:
        """Converts an RGB image to grayscale."""
        return 0.2989 * img[..., 0] + 0.5870 * img[..., 1] + 0.1140 * img[..., 2]

    img1_gray: np.ndarray = rgb2gray(img1)
    img2_gray: np.ndarray = rgb2gray(img2)
    mu1: float = np.mean(img1_gray)
    mu2: float = np.mean(img2_gray)
    sigma1_sq = np.var(img1_gray)
    sigma2_sq = np.var(img2_gray)
    sigma12 = np.mean((img1_gray - mu1) * (img2_gray - mu2))
    ssim_index = ((2 * mu1 * mu2 + C1) * (2 * sigma12 + C2)) / (
        (mu1**2 + mu2**2 + C1) * (sigma1_sq + sigma2_sq + C2)
    )
    return ssim_index


def _downscale_for_comparison(img: np.ndarray, max_height: int = 270) -> np.ndarray:
    """Downscale image for fast MSSIM comparison."""
    h, w = img.shape[:2]
    if h <= max_height:
        return img
    scale = max_height / h
    small = Image.fromarray(img).resize((int(w * scale), max_height), Image.NEAREST)
    return np.array(small)


def is_similar(
    img1: np.ndarray, img2: np.ndarray, similarity_threshold: float = 0.95
) -> bool:
    """Checks if two images are similar based on MSSIM."""
    if img1.shape != img2.shape:
        return False
    similarity: float = mean_structured_similarity_index(img1, img2)
    return similarity >= similarity_threshold


def _take_screenshots_macos() -> List[np.ndarray]:
    """Fast screenshot capture using native macOS screencapture command.

    mss.grab() has a 30-second timeout bug on macOS Tahoe (26.x).
    Native screencapture takes ~0.2 seconds.
    """
    import subprocess
    import tempfile

    screenshots: List[np.ndarray] = []
    try:
        # screencapture -x = no sound, -D = display number (1-based)
        # Get number of displays
        result = subprocess.run(
            ["system_profiler", "SPDisplaysDataType", "-json"],
            capture_output=True, timeout=5
        )
        import json
        displays_data = json.loads(result.stdout)
        num_displays = 0
        for gpu in displays_data.get("SPDisplaysDataType", []):
            num_displays += len(gpu.get("spdisplays_ndrvs", []))
        num_displays = max(1, num_displays)

        if args.primary_monitor_only:
            display_indices = [1]
        else:
            display_indices = range(1, num_displays + 1)

        for display_id in display_indices:
            with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
                tmp_path = tmp.name
            try:
                subprocess.run(
                    ["screencapture", "-x", "-D", str(display_id), "-t", "png", tmp_path],
                    timeout=10, check=True
                )
                img = Image.open(tmp_path).convert("RGB")
                screenshots.append(np.array(img))
            finally:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
    except Exception as e:
        _logger.error(f"macOS screencapture failed: {e}")

    return screenshots


def _take_screenshots_mss() -> List[np.ndarray]:
    """Fallback screenshot capture using mss (cross-platform)."""
    screenshots: List[np.ndarray] = []
    with mss.mss() as sct:
        monitors = sct.monitors[1:]  # Skip the combined virtual desktop.
        if args.primary_monitor_only:
            if _sys.platform == "win32":
                # Windows anchors the primary display at the virtual desktop origin.
                monitors = [m for m in monitors if m["left"] == 0 and m["top"] == 0]
                if len(monitors) != 1:
                    _logger.warning("Cannot identify a unique primary display, skipping capture")
                    return []
            else:
                monitors = monitors[:1]
        for monitor in monitors:
            sct_img = sct.grab(monitor)
            screenshot = np.array(sct_img)[:, :, [2, 1, 0]]
            screenshots.append(screenshot)
    return screenshots


def take_screenshots() -> List[np.ndarray]:
    """Takes screenshots of all connected monitors.

    Uses native screencapture on macOS (fast), falls back to mss on other platforms.
    """
    if _sys.platform == "darwin":
        return _take_screenshots_macos()
    return _take_screenshots_mss()

# Global flag to control recording pause state
is_recording_paused = False
screenshot_interval = 3  # Default interval in seconds

def set_recording_paused(paused: bool):
    global is_recording_paused
    is_recording_paused = paused

def get_recording_paused() -> bool:
    global is_recording_paused
    return is_recording_paused


# When the OpenReLife viewer window is on screen it fills the whole display, so any
# capture would just screenshot the app itself (including its dialogs/menus). The
# frontmost-app heuristic (is_self_capture) is not reliable for our borderless
# always-on-top overlay, so the Electron shell flips this flag on window show/hide
# and the capture loop hard-skips while it is set. This is separate from the manual
# pause toggle so closing the viewer restores whatever recording state the user chose.
viewer_open = False
_viewer_generation = 0
_viewer_revision = -1
_viewer_lock = threading.Lock()

def set_viewer_open(open_: bool, revision=None):
    global viewer_open, _viewer_generation, _viewer_revision
    # The desktop shell waits for this barrier before exposing the window.
    with _viewer_lock:
        if revision is not None:
            if revision <= _viewer_revision:
                return viewer_open
            _viewer_revision = revision
        if viewer_open != bool(open_):
            _viewer_generation += 1
        viewer_open = bool(open_)
        return viewer_open

def get_viewer_open() -> bool:
    with _viewer_lock:
        return viewer_open

def set_screenshot_interval(interval: int):
    global screenshot_interval
    screenshot_interval = max(1, interval)

def get_screenshot_interval() -> int:
    global screenshot_interval
    return screenshot_interval

# Quality Settings
screenshot_quality = "medium"

def set_screenshot_quality(quality: str):
    global screenshot_quality
    if quality in ['low', 'medium', 'high']:
        screenshot_quality = quality

def get_screenshot_quality() -> str:
    global screenshot_quality
    return screenshot_quality

# Incognito Skip Settings (default: enabled - do not record incognito)
skip_incognito_recording = True

def set_skip_incognito_recording(skip: bool):
    global skip_incognito_recording
    skip_incognito_recording = skip

def get_skip_incognito_recording() -> bool:
    global skip_incognito_recording
    return skip_incognito_recording

def _wait_with_incognito_check(seconds: float) -> bool:
    """Wait for specified seconds. Incognito is checked once per capture cycle,
    not during the wait, to avoid expensive Accessibility API calls."""
    time.sleep(seconds)
    return False


def record_screenshots_thread():
    """Capture thread: takes screenshots every N seconds, saves image + DB stub.

    OCR/embedding processing happens in a separate worker thread.
    """
    _logger.info("Capture thread started")
    cycle_count = 0
    saved_count = 0
    perm_warned = False  # log the "waiting for Screen Recording" state only once
    disk_warned = False

    # Initialize comparison thumbnails through the guarded capture path only.
    last_thumbs = None

    while True:
        try:
            cycle_count += 1

            # macOS Screen Recording preflight: if the permission is missing,
            # never call `screencapture` — it would re-trigger the OS prompt on
            # every cycle. Pause capture and poll quietly until it is granted.
            if not has_screen_permission():
                if not perm_warned:
                    _logger.warning("Screen Recording permission missing — pausing capture until granted")
                    perm_warned = True
                time.sleep(2)
                continue
            if perm_warned:
                _logger.info("Screen Recording permission granted — resuming capture")
                perm_warned = False

            if is_recording_paused:
                if cycle_count % 60 == 0:
                    _logger.debug("Recording paused")
                time.sleep(1)
                continue

            # Never capture while the viewer window is on screen — it fills the
            # display, so a capture would just screenshot OpenReLife itself.
            with _viewer_lock:
                blocked, capture_generation = viewer_open, _viewer_generation
            if blocked:
                if cycle_count % 60 == 0:
                    _logger.debug("Viewer open, skipping capture")
                time.sleep(1)
                continue

            # Skip the cycle while OpenReLife itself is the focused app — never
            # screenshot ourselves. Key on the app NAME (reliable); the window
            # title is often empty for our Electron window, which previously let
            # self-captures through whenever the title came back blank.
            active_title = get_active_window_title()
            if is_self_capture(get_active_app_name(), active_title):
                time.sleep(1)
                continue

            if skip_incognito_recording and is_browser_incognito():
                if cycle_count % 60 == 0:
                    _logger.debug("Incognito mode detected, skipping")
                time.sleep(1)
                continue

            if not is_user_active():
                if cycle_count % 60 == 0:
                    _logger.debug("User inactive")
                time.sleep(3)
                continue

            if not _ocr_guard.capture_available():
                if not disk_warned:
                    _logger.warning("Capture paused: less than 2 GiB of disk space remains")
                    disk_warned = True
                time.sleep(30)
                continue
            disk_warned = False
            screenshots = take_screenshots()
            # Timestamp the batch when acquisition finishes. Reserve one
            # microsecond per display so slow WebP/DB writes cannot skew
            # later frames and a coarse clock cannot give them the same ID.
            captured_us = time.time_ns() // 1000
            active_app_name = get_active_app_name() or "Unknown App"
            active_window_title = get_active_window_title() or "Unknown Title"
            with _viewer_lock:
                invalidated = viewer_open or _viewer_generation != capture_generation
            # A private window or the lock screen may have appeared during MSS.grab.
            if _sys.platform == "win32" and (
                not is_user_active() or (skip_incognito_recording and is_browser_incognito())
            ):
                last_thumbs = None
                time.sleep(1)
                continue
            if invalidated or is_self_capture(active_app_name, active_window_title):
                _logger.debug("Discarding capture overlapping the viewer presentation")
                last_thumbs = None
                continue

            if last_thumbs is None or len(last_thumbs) != len(screenshots):
                _logger.info(f"Reinitializing thumbnails ({len(screenshots)} monitors)")
                last_thumbs = [_downscale_for_comparison(s) for s in screenshots]

            for i, screenshot in enumerate(screenshots):
                thumb = _downscale_for_comparison(screenshot)

                if not is_similar(thumb, last_thumbs[i]):
                    last_thumbs[i] = thumb

                    image = Image.fromarray(screenshot)
                    width, height = image.size

                    if screenshot_quality == 'high':
                        save_kwargs = {'lossless': True}
                    elif screenshot_quality == 'medium':
                        image = image.resize((int(width * 0.95), int(height * 0.95)), Image.LANCZOS)
                        save_kwargs = {'lossless': False, 'quality': 95}
                    else:
                        image = image.resize((int(width * 0.8), int(height * 0.8)), Image.LANCZOS)
                        save_kwargs = {'lossless': False, 'quality': 80}

                    timestamp = captured_us + i
                    filename = f"{timestamp}.webp"
                    # Final barrier also covers image processing and multiple displays.
                    with _viewer_lock:
                        if is_recording_paused or viewer_open or _viewer_generation != capture_generation:
                            last_thumbs = None
                            break
                        image.save(
                            os.path.join(screenshots_path, filename),
                            format="webp",
                            **save_kwargs
                        )
                        insert_entry_stub(timestamp, active_app_name, active_window_title)

                    try:
                        _ocr_queue.put_nowait(timestamp)
                    except queue.Full:
                        try:
                            _ocr_queue.get_nowait()
                        except queue.Empty:
                            pass
                        _ocr_queue.put_nowait(timestamp)

                    saved_count += 1
                    if saved_count % 10 == 0:
                        _logger.info(f"Saved {saved_count} screenshots (queue: {_ocr_queue.qsize()})")

            _wait_with_incognito_check(screenshot_interval)

        except Exception as e:
            _logger.error(f"Capture thread error (retrying in 5s): {e}", exc_info=True)
            last_thumbs = None  # Force reinit on next cycle
            time.sleep(5)


ocr_cooldown = 90  # seconds between OCR batches

def set_ocr_cooldown(seconds: int):
    global ocr_cooldown
    ocr_cooldown = max(10, seconds)

def get_ocr_cooldown() -> int:
    global ocr_cooldown
    return ocr_cooldown


# OCR compute mode: aggressive, smart (default), on_charge_only, eco, disabled
ocr_compute_mode = "smart"

def set_ocr_compute_mode(mode: str):
    global ocr_compute_mode
    if mode in ("aggressive", "smart", "on_charge_only", "eco", "disabled"):
        if ocr_compute_mode != mode:
            ocr_compute_mode = mode
            _logger.info("OCR processing mode changed to %s", mode)
            _ocr_settings_changed.set()

def get_ocr_compute_mode() -> str:
    global ocr_compute_mode
    return ocr_compute_mode


# OCR engine selection: True -> Apple Vision (M-series only); False -> doctr
_use_apple_vision: bool = False


def set_use_apple_vision(enabled) -> None:
    """Enable/disable Apple Vision backend. Coerces truthy/falsy values to bool."""
    global _use_apple_vision
    _use_apple_vision = bool(enabled)


def get_use_apple_vision() -> bool:
    global _use_apple_vision
    return _use_apple_vision


def _is_on_ac_power() -> bool:
    """Check if the Mac is plugged in."""
    try:
        import subprocess
        output = subprocess.check_output(["pmset", "-g", "batt"], timeout=2).decode()
        return "AC Power" in output
    except Exception:
        return False


def _has_battery() -> bool:
    """Check if this device has a battery (laptop vs desktop)."""
    try:
        import subprocess
        output = subprocess.check_output(["pmset", "-g", "batt"], timeout=2).decode()
        return "InternalBattery" in output
    except Exception:
        return False


def _get_battery_level() -> int:
    """Get battery percentage (0-100). Returns 100 if no battery or on error."""
    try:
        import subprocess
        output = subprocess.check_output(["pmset", "-g", "batt"], timeout=2).decode()
        for line in output.splitlines():
            if "InternalBattery" in line:
                # Format: "-InternalBattery-0 (id=...)	57%; ..."
                pct = int(line.split("\t")[1].split("%")[0].strip())
                return pct
    except Exception:
        pass
    return 100


def _ocr_worker_timeout(frame_count):
    # Each spawn pays for native imports and model initialization. A cold
    # Windows CPU run can exceed five minutes even for a single frame.
    startup_floor = 600 if _sys.platform == "win32" else 120
    return max(startup_floor, frame_count * 10)


def ocr_for_viewer(ts, use_apple_vision=False):
    """Keep automatic timeline OCR out of the Windows server process."""
    if get_ocr_compute_mode() == "disabled":
        raise OcrSafetyError("Text recognition is disabled in settings.")
    if _sys.platform != "win32":
        return ocr_one_frame(ts, use_apple_vision)

    from openrelife.database import get_entry_by_timestamp
    if not os.path.isfile(os.path.join(screenshots_path, f"{ts}.webp")):
        return None
    # Reuse the background worker's timeout, failure counter and exclusive lock.
    # A native inference crash must not take down the viewer or mark a frame done.
    hung, code = _run_ocr_subprocess([ts], 2, False, timeout=_ocr_worker_timeout(1))
    if hung or code != 0:
        raise OcrSafetyError("Text recognition worker failed. The frame remains pending.")
    entry = get_entry_by_timestamp(ts)
    if entry is None:
        return None
    if entry.text is None:
        raise OcrSafetyError("The worker returned no result. The frame remains pending.")
    return entry.text, entry.words_coords


def ocr_one_frame(ts, use_apple_vision=False, *, retry=False):
    """OCR a single captured frame by timestamp, persist its text + embedding,
    and return (text, words_coords). Returns None if the screenshot file is gone.

    Shared by the background worker and the on-demand (dwell-triggered) endpoint.
    Lightweight enough to call inline on Apple Vision (no torch); doctr is only
    lazy-loaded as a fallback when Vision is unavailable.
    """
    if get_ocr_compute_mode() == "disabled":
        raise OcrSafetyError("Text recognition is disabled in settings.")
    if not os.path.exists(os.path.join(screenshots_path, f"{ts}.webp")):
        return None
    if not _ocr_run_lock.acquire(blocking=False):
        raise OcrSafetyError("Text recognition is already running. Try again shortly.")
    try:
        _ocr_guard.ensure_available(retry=retry)
        return _ocr_one_frame(ts, use_apple_vision)
    finally:
        _ocr_run_lock.release()


def _ocr_one_frame(ts, use_apple_vision=False):
    image_path = os.path.join(screenshots_path, f"{ts}.webp")
    if not os.path.exists(image_path):
        return None
    img = Image.open(image_path).convert("RGB")
    # Downscale to 1080p for OCR — same text quality, ~3x faster
    w, h = img.size
    if h > 1080:
        scale = 1080 / h
        img = img.resize((int(w * scale), 1080), Image.LANCZOS)
    screenshot = np.array(img)
    del img

    text, words_coords = extract_text_from_image(screenshot, use_apple_vision=use_apple_vision)
    del screenshot

    embedding = get_embedding(text) if text.strip() else np.zeros(384, dtype=np.float32)
    if not update_entry_ocr(ts, text, embedding, words_coords):
        return None
    return text, words_coords


def _process_ocr_batch(timestamps_list, num_threads=4, use_apple_vision=False):
    """Run OCR on a batch of timestamps in a subprocess.

    Runs in a separate process so that all memory (PyTorch, numpy arrays,
    OCR models) is fully reclaimed by the OS when the process exits.
    """
    import torch
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    torch.set_num_threads(num_threads)

    completed = 0
    for ts in timestamps_list:
        try:
            if ocr_one_frame(ts, use_apple_vision=use_apple_vision, retry=True) is not None:
                completed += 1
        except OcrSafetyError as e:
            print(f"OCR worker paused: {e}")
            break
        except Exception as e:
            print(f"OCR worker error for {ts}: {e}")
    if not completed and get_pending_ocr_timestamps_in_set(timestamps_list):
        # A clean process exit must not clear a failure streak without progress.
        raise SystemExit(1)


def _run_ocr_subprocess(batch, threads, use_apple_vision, timeout):
    """Serialize parent requests and bound each batch process lifetime."""
    from multiprocessing import get_context
    if not _ocr_run_lock.acquire(blocking=False):
        raise OcrSafetyError("Text recognition is already running. Try again shortly.")
    proc = None
    try:
        if get_ocr_compute_mode() == "disabled":
            raise OcrSafetyError("Text recognition is disabled in settings.")
        _ocr_guard.ensure_available(retry=True)
        # Never inherit a held threading lock or native framework state via fork.
        proc = get_context("spawn").Process(
            target=_process_ocr_batch, args=(batch, threads, use_apple_vision))
        proc.start()
        proc.join(timeout=timeout)
        hung = proc.is_alive()
        if hung:
            _logger.error(f"OCR subprocess hung after {timeout}s, killing it")
            proc.kill()
            proc.join()
        exitcode = proc.exitcode
        if hung or exitcode != 0:
            state = _ocr_guard.record_failure(f"timeout={hung}, exitcode={exitcode}")
            if state.get("paused"):
                _logger.error("%s Retry eligible at %.0f", state["reason"], state["retry_at"])
        else:
            _ocr_guard.record_success()
        return hung, exitcode
    except OcrSafetyError:
        raise
    except Exception as error:
        _ocr_guard.record_failure(f"Worker launch/collection failed: {type(error).__name__}")
        raise OcrSafetyError("Text recognition worker failed. Processing has been deferred.") from error
    finally:
        if proc is not None:
            if proc.is_alive():
                proc.kill()
                proc.join()
            proc.close()
        _ocr_run_lock.release()


def _get_batch_params(pending_count: int) -> tuple:
    """Determine batch size, thread count, and cooldown multiplier.

    Returns (max_batch_size, num_threads, cooldown_multiplier).
    cooldown_multiplier: 1.0 = use configured cooldown, 0.3 = aggressive short cooldown.
    """
    on_ac = _is_on_ac_power()
    has_bat = _has_battery()
    user_active = is_user_active()
    on_battery = has_bat and not on_ac
    battery_full = on_ac and _get_battery_level() >= 100

    mode = ocr_compute_mode

    if mode == "disabled":
        return (0, 0, 1.0)

    if mode == "aggressive":
        return (20, 4, 0.3)

    if mode == "eco":
        # Power-saving: skip on battery; on AC use single thread + tiny batches
        # with a long cooldown so background OCR is barely noticeable.
        if on_battery:
            return (0, 0, 1.0)
        if not user_active:
            return (5, 1, 1.0)
        if battery_full:
            return (3, 1, 2.0)
        # AC + active + still charging: defer until charging completes
        return (0, 0, 1.0)

    if mode == "on_charge_only":
        if on_battery:
            return (0, 0, 1.0)
        if battery_full:
            return (20, 4, 0.5)
        if not user_active:
            return (min(pending_count, 50), 2, 1.0)
        return (10, 4, 1.0)

    # smart (default)
    # When user is active: 2 threads to keep CPU ~200% instead of 500%
    if not has_bat:
        return (10, 2, 1.0)
    if on_battery:
        return (5, 2, 1.0)
    if not user_active:
        # Idle + AC: larger batches for recovery, capped at 20
        if battery_full:
            return (min(pending_count, 20), 4, 0.15)
        return (min(pending_count, 20), 2, 1.0)
    if battery_full:
        return (10, 2, 0.5)
    # AC + active
    return (10, 2, 1.0)


def _wait_for_ocr(seconds):
    _ocr_settings_changed.wait(seconds)
    _ocr_settings_changed.clear()


def _next_ocr_batch():
    """Keep queued work in place until safety and power policy allow a batch."""
    first = _ocr_queue.get()
    accumulate = True
    while True:
        state = _ocr_guard.status()
        count = _ocr_queue.qsize() + 1
        if get_ocr_compute_mode() == "disabled" or state["disk_free_bytes"] < state["minimum_free_bytes"]:
            _wait_for_ocr(30)
            accumulate = False
            continue
        if state["paused"]:
            remaining = state.get("retry_at", float("inf")) - time.time()
            if remaining > 0:
                _wait_for_ocr(min(30, remaining))
                accumulate = False
                continue
        size, threads, mult = _get_batch_params(count)
        if not size:
            _wait_for_ocr(30)
            accumulate = False
            continue
        if state["paused"]:
            _logger.info("Retrying OCR after %d failures with one frame", state["consecutive_failures"])
            size = 1
        elif accumulate and count < size:
            accumulate = False
            _wait_for_ocr(ocr_cooldown * mult)
            continue
        batch = [first]
        for _ in range(size - 1):
            try:
                batch.append(_ocr_queue.get_nowait())
            except queue.Empty:
                break
        _logger.info("OCR batch: %d pending, batch=%d, threads=%d, mode=%s", count, len(batch), threads, ocr_compute_mode)
        return batch, threads, mult


def ocr_worker_thread():
    """Background worker: processes OCR in batches with cooldown periods.

    Spawns a subprocess for each batch so memory is fully reclaimed
    by the OS after processing (avoids Python heap fragmentation).

    Compute modes:
    - aggressive: large batches (20), short cooldown, always runs
    - smart (default): adapts to battery/AC/idle state
    - on_charge_only: skips OCR on battery, recovers when plugged in
    """
    _logger.info("OCR worker thread started")

    # On startup, re-queue any orphaned stub entries (text=NULL) from previous sessions
    orphans = get_pending_ocr_timestamps()
    if orphans:
        _logger.info(f"Found {len(orphans)} orphaned entries without OCR, re-queuing")
        for ts in orphans:
            try:
                _ocr_queue.put_nowait(ts)
            except queue.Full:
                _logger.warning(f"Queue full, {len(orphans) - orphans.index(ts)} orphans not queued")
                break

    while True:
        batch, threads, cooldown_mult = _next_ocr_batch()

        # Process batch in a subprocess — all memory freed on exit
        batch_timeout = _ocr_worker_timeout(len(batch))
        use_av = get_use_apple_vision()  # snapshot at batch start; setting changes apply to the next batch
        engine = "vision" if use_av else "doctr"
        _logger.info(f"OCR subprocess starting: {len(batch)} frames, {threads} threads, engine={engine} (timeout={batch_timeout}s)")
        batch_start = time.time()
        try:
            was_hung, exitcode = _run_ocr_subprocess(batch, threads, use_av, batch_timeout)
        except OcrSafetyError as e:
            _logger.warning(f"OCR batch deferred: {e}")
            for ts in batch:
                try:
                    _ocr_queue.put_nowait(ts)
                except queue.Full:
                    break
            for _ in batch:
                _ocr_queue.task_done()
            _wait_for_ocr(60)
            continue
        batch_duration = time.time() - batch_start
        _logger.info(f"OCR subprocess done: {len(batch)} frames in {batch_duration:.0f}s ({batch_duration/len(batch):.1f}s/frame), overflow={_ocr_queue.qsize()}, hung={was_hung}, exitcode={exitcode}")

        # Mark all batch tasks as done in the queue
        for _ in batch:
            _ocr_queue.task_done()

        # Re-queue any batch frames that still have text=NULL (subprocess didn't finish them)
        # This catches both hung subprocesses and partial completions.
        unprocessed = get_pending_ocr_timestamps_in_set(batch)
        if unprocessed:
            _logger.warning(f"Re-queuing {len(unprocessed)} unprocessed frames from batch")
            for ts in unprocessed:
                try:
                    _ocr_queue.put_nowait(ts)
                except queue.Full:
                    break

        # Failure backoff is persisted across restarts. Do not add a regular
        # cooldown (potentially hours) to the scheduled recovery time.
        if _ocr_guard.status()["paused"]:
            continue

        # Cooldown between batches.
        # In boost mode (cooldown_mult < 1.0): use short fixed cooldown
        # In normal mode: rest at least as long as the batch took
        if cooldown_mult < 1.0:
            effective_cooldown = ocr_cooldown * cooldown_mult
        else:
            effective_cooldown = max(ocr_cooldown, batch_duration)
        _logger.info(f"OCR cooldown: {effective_cooldown:.0f}s (mult={cooldown_mult})")
        _wait_for_ocr(effective_cooldown)

