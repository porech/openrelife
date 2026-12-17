import sys
import datetime
import re
import unicodedata
from functools import wraps

# Platform-specific imports with error handling
try:
    import psutil
    import win32gui
    import win32process
    import win32api
except ImportError:
    psutil = None
    win32gui = None
    win32process = None
    win32api = None

try:
    from AppKit import NSWorkspace
except ImportError:
    NSWorkspace = None

try:
    from Quartz import (
        CGWindowListCopyWindowInfo,
        kCGNullWindowID,
        kCGWindowListOptionOnScreenOnly,
    )
except ImportError:
    CGWindowListCopyWindowInfo = None
    kCGNullWindowID = None
    kCGWindowListOptionOnScreenOnly = None

try:
    import ApplicationServices as AppServices
except ImportError:
    AppServices = None

try:
    import subprocess
except ImportError:
    subprocess = None  # Should always be available in standard lib


def _with_macos_autorelease_pool(function):
    """Bound native temporaries in capture and HTTP worker threads."""
    @wraps(function)
    def call(*args, **kwargs):
        if sys.platform != "darwin":
            return function(*args, **kwargs)
        try:
            import objc
        except ImportError:
            return function(*args, **kwargs)
        with objc.autorelease_pool():
            return function(*args, **kwargs)
    return call


def human_readable_time(timestamp: int) -> str:
    """Converts a Unix timestamp into a human-readable relative time string.

    Args:
        timestamp: The Unix timestamp (seconds or microseconds since epoch).

    Returns:
        A string representing the relative time (e.g., "5 minutes ago").
    """
    # Handle both seconds and microseconds timestamps
    if timestamp > 10**10:  # Likely microseconds
        timestamp = timestamp / 1000000.0
    
    now = datetime.datetime.now()
    dt_object = datetime.datetime.fromtimestamp(timestamp)
    diff = now - dt_object
    if diff.days > 0:
        return f"{diff.days} days ago"
    elif diff.seconds < 60:
        return f"{diff.seconds} seconds ago"
    elif diff.seconds < 3600:
        return f"{diff.seconds // 60} minutes ago"
    else:
        return f"{diff.seconds // 3600} hours ago"


def timestamp_to_human_readable(timestamp: int) -> str:
    """Converts a Unix timestamp into a human-readable absolute date/time string.

    Args:
        timestamp: The Unix timestamp (seconds or microseconds since epoch).

    Returns:
        A string representing the absolute date and time (YYYY-MM-DD HH:MM:SS),
        or an empty string if conversion fails.
    """
    try:
        # Handle both seconds and microseconds timestamps
        if timestamp > 10**10:  # Likely microseconds
            timestamp = timestamp / 1000000.0
        
        dt_object = datetime.datetime.fromtimestamp(timestamp)
        return dt_object.strftime("%Y-%m-%d %H:%M:%S")
    except:
        return ""


@_with_macos_autorelease_pool
def get_active_app_name_osx() -> str:
    """Gets the name of the active application on macOS.

    Requires the pyobjc package.

    Returns:
        The name of the active application, or an empty string if unavailable.
    """
    if NSWorkspace is None:
        return ""  # Indicate unavailability if import failed
    try:
        active_app = NSWorkspace.sharedWorkspace().activeApplication()
        return str(active_app.get("NSApplicationName", ""))
    except:
        return ""


@_with_macos_autorelease_pool
def get_active_window_title_osx() -> str:
    """Gets the title of the active window on macOS.

    Requires the pyobjc package. Finds the frontmost window associated with the
    currently active application.

    Returns:
        The title of the active window, or an empty string if unavailable.
    """
    if CGWindowListCopyWindowInfo is None or kCGNullWindowID is None or kCGWindowListOptionOnScreenOnly is None:
        return ""  # Indicate unavailability if import failed
    try:
        app_name = get_active_app_name_osx()
        if not app_name:
            return ""

        # Get window list ordered front-to-back
        options = kCGWindowListOptionOnScreenOnly
        window_list = CGWindowListCopyWindowInfo(options, kCGNullWindowID)

        for window in window_list:
            # Check if the window belongs to the active application
            if window.get("kCGWindowOwnerName") == app_name:
                # Check if it has a title
                # We removed the kCGWindowLayer == 0 check to support fullscreen windows
                if "kCGWindowName" in window:
                    title = window.get("kCGWindowName", "")
                    if title:  # Return the first non-empty title found
                        return str(title)
        # Fallback if no suitable window title found for the active app
        return ""
    except Exception as e:
        print(f"Error getting macOS window title: {e}")
        return ""
    return ""  # Default if no specific window is found


def has_screen_permission() -> bool:
    """True if the app can capture the screen (macOS Screen Recording).

    Uses CGPreflightScreenCaptureAccess, which checks the status WITHOUT
    prompting. Non-macOS platforms and detection errors default to True so
    capture is never blocked by a false negative.
    """
    if sys.platform != "darwin":
        return True
    try:
        import Quartz
        return bool(Quartz.CGPreflightScreenCaptureAccess())
    except Exception:
        return True


def has_accessibility_permission() -> bool:
    """True if the app has macOS Accessibility access (AXIsProcessTrusted).

    Checks without prompting. Non-macOS and detection errors default to True.
    """
    if sys.platform != "darwin":
        return True
    try:
        from ApplicationServices import AXIsProcessTrusted
        return bool(AXIsProcessTrusted())
    except Exception:
        return True


@_with_macos_autorelease_pool
def get_ax_window_title_osx() -> str:
    """Gets the full AXTitle of the active window on macOS using Accessibility API.

    Unlike kCGWindowName which only contains the page title, AXTitle includes
    the full window title with browser suffix (e.g., "(Incognito)" or "(InPrivate)").

    Requires the pyobjc package and Accessibility permissions.

    Returns:
        The full AXTitle of the active window, or an empty string if unavailable.
    """
    if AppServices is None or NSWorkspace is None:
        return ""

    try:
        # Get the frontmost application
        workspace = NSWorkspace.sharedWorkspace()
        active_app = workspace.frontmostApplication()

        if active_app is None:
            return ""

        pid = active_app.processIdentifier()

        # Create AXUIElement for the application
        app_ref = AppServices.AXUIElementCreateApplication(pid)

        # Try to get the focused window
        err, focused_window = AppServices.AXUIElementCopyAttributeValue(
            app_ref, "AXFocusedWindow", None
        )

        if err == 0 and focused_window:
            # Get AXTitle from the focused window
            err, title = AppServices.AXUIElementCopyAttributeValue(
                focused_window, "AXTitle", None
            )
            if err == 0 and title:
                return str(title)

        # Fallback: try AXWindows if AXFocusedWindow fails
        err, windows = AppServices.AXUIElementCopyAttributeValue(
            app_ref, "AXWindows", None
        )
        if err == 0 and windows and len(windows) > 0:
            # Get AXTitle from the first window
            err, title = AppServices.AXUIElementCopyAttributeValue(
                windows[0], "AXTitle", None
            )
            if err == 0 and title:
                return str(title)

        return ""

    except Exception as e:
        print(f"Error getting AXTitle: {e}")
        return ""


def get_active_app_name_windows() -> str:
    """Gets the name of the executable for the active window on Windows.

    Requires pywin32 and psutil packages.

    Returns:
        The executable name (e.g., "chrome.exe"), or an empty string if unavailable.
    """
    if not all([psutil, win32gui, win32process]):
        return ""  # Indicate unavailability if imports failed
    try:
        hwnd = win32gui.GetForegroundWindow()
        if not hwnd:
            return ""
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        if not pid:
            return ""
        exe = psutil.Process(pid).name()
        return exe
    except:
        return ""


def get_active_window_title_windows() -> str:
    """Gets the title of the active window on Windows.

    Requires the pywin32 package.

    Returns:
        The title of the foreground window, or an empty string if unavailable.
    """
    if win32gui is None:
        return ""  # Indicate unavailability if import failed
    try:
        hwnd = win32gui.GetForegroundWindow()
        if not hwnd:
            return ""
        return win32gui.GetWindowText(hwnd)
    except Exception as e:
        print(f"Error getting Windows window title: {e}")
        return ""


def get_active_app_name_linux() -> str:
    """Gets the name of the active application on Linux.

    Placeholder implementation. Requires additional logic (e.g., using xprop
    or similar tools/libraries).

    Returns:
        The instance name of the active window's class, or an empty string if
        unavailable or on error. Requires 'xprop' utility.
    """
    if subprocess is None:
        print("Warning: 'subprocess' module not available for Linux app name check.")
        return ""
    try:
        # Get active window ID
        active_window_cmd = ['xprop', '-root', '_NET_ACTIVE_WINDOW']
        active_window_proc = subprocess.Popen(active_window_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        stdout, stderr = active_window_proc.communicate(timeout=1)
        if active_window_proc.returncode != 0:
            print(f"Error running xprop for active window: {stderr.decode()}")
            return ""

        match = re.search(rb'window id # (0x[0-9a-fA-F]+)', stdout)
        if not match:
            print("Could not find active window ID using xprop.")
            return ""
        window_id = match.group(1).decode('utf-8')

        # Get WM_CLASS for the window ID
        wm_class_cmd = ['xprop', '-id', window_id, 'WM_CLASS']
        wm_class_proc = subprocess.Popen(wm_class_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        stdout, stderr = wm_class_proc.communicate(timeout=1)
        if wm_class_proc.returncode != 0:
            print(f"Error running xprop for WM_CLASS: {stderr.decode()}")
            return ""

        # WM_CLASS(STRING) = "instance", "class"
        match = re.search(rb'WM_CLASS\(STRING\) = "([^"]+)"(?:, "([^"]+)")?', stdout)
        if match:
            # Return the instance name if available, otherwise the class name
            instance = match.group(1).decode('utf-8')
            # class_name = match.group(2).decode('utf-8') if match.group(2) else None
            return instance
        else:
            print(f"Could not parse WM_CLASS for window ID {window_id}.")
            return ""

    except FileNotFoundError:
        print("Error: 'xprop' command not found. Please install xprop.")
        return ""
    except subprocess.TimeoutExpired:
        print("Error: 'xprop' command timed out.")
        return ""
    except Exception as e:
         print(f"Error getting Linux app name: {e}")
         return ""


def get_active_window_title_linux() -> str:
    """Gets the title of the active window on Linux.

    Placeholder implementation. Requires additional logic (e.g., using xprop
    or similar tools/libraries).

    Returns:
        The title of the active window, or an empty string if unavailable or on error.
        Requires 'xprop' utility.
    """
    if subprocess is None:
        print("Warning: 'subprocess' module not available for Linux window title check.")
        return ""
    try:
        # Get active window ID
        active_window_cmd = ['xprop', '-root', '_NET_ACTIVE_WINDOW']
        active_window_proc = subprocess.Popen(active_window_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        stdout, stderr = active_window_proc.communicate(timeout=1)
        if active_window_proc.returncode != 0:
            print(f"Error running xprop for active window: {stderr.decode()}")
            return ""

        match = re.search(rb'window id # (0x[0-9a-fA-F]+)', stdout)
        if not match:
            print("Could not find active window ID using xprop.")
            return ""
        window_id = match.group(1).decode('utf-8')

        # Get _NET_WM_NAME (UTF-8 title) or WM_NAME (legacy title)
        for prop_name in ['_NET_WM_NAME', 'WM_NAME']:
            title_cmd = ['xprop', '-id', window_id, prop_name]
            title_proc = subprocess.Popen(title_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            stdout, stderr = title_proc.communicate(timeout=1)

            if title_proc.returncode == 0:
                if prop_name == '_NET_WM_NAME':
                    # _NET_WM_NAME(UTF8_STRING) = "Title"
                    match = re.search(rb'_NET_WM_NAME\(UTF8_STRING\) = "([^"]*)"', stdout)
                else: # WM_NAME
                    # WM_NAME(STRING) = "Title"
                    match = re.search(rb'WM_NAME\([^)]*\) = "([^"]*)"', stdout)

                if match:
                    title = match.group(1).decode('utf-8', errors='replace') # Decode UTF-8, replace errors
                    return title

        # If neither property provided a title
        print(f"Could not find window title for window ID {window_id}.")
        return ""

    except FileNotFoundError:
        print("Error: 'xprop' command not found. Please install xprop.")
        return ""
    except subprocess.TimeoutExpired:
        print("Error: 'xprop' command timed out.")
        return ""
    except Exception as e:
        print(f"Error getting Linux window title: {e}")
        return ""
    
def get_active_app_name() -> str:
    """Gets the active application name for the current platform.

    Returns:
        The name of the active application, or an empty string if unavailable
        or the platform is unsupported (or not implemented).
    """
    if sys.platform == "win32":
        return get_active_app_name_windows()
    elif sys.platform == "darwin":
        return get_active_app_name_osx()
    elif sys.platform.startswith("linux"):
        return get_active_app_name_linux()
    else:
        raise NotImplementedError(f"Platform '{sys.platform}' not supported yet for get_active_app_name")


def get_active_window_title() -> str:
    """Gets the active window title for the current platform.

    Returns:
        The title of the active window, or an empty string if unavailable
        or the platform is unsupported (or not implemented).
    """
    if sys.platform == "win32":
        return get_active_window_title_windows()
    elif sys.platform == "darwin":
        return get_active_window_title_osx()
    elif sys.platform.startswith("linux"):
        return get_active_window_title_linux()
    else:
        print("Warning: Active window title retrieval not implemented for this platform.")
        raise NotImplementedError(f"Platform '{sys.platform}' not supported yet for get_active_window_title")


def is_self_capture(active_app: str, active_title: str) -> bool:
    """True if the focused window is OpenReLife itself, so the capture loop skips it.

    Keys primarily on the APP NAME, which NSWorkspace reports reliably. The window
    TITLE is unreliable for the Electron window — the macOS window server often
    returns it empty (stored as "Unknown Title"), which let self-screenshots slip
    past a title-only guard. The title check is kept as a secondary signal.

    Uses an exact app-name match so an unrelated window merely titled "openrelife —
    …" (e.g. a workspace/tmux pane) is NOT mistaken for the app and still recorded.
    """
    return (active_app == "OpenReLife" or (active_app or "").casefold() == "openrelife.exe"
            or "OpenReLife" in (active_title or ""))


def is_user_active_osx() -> bool:
    """Checks if the user is active on macOS based on HID idle time.

    Requires the pyobjc package and uses the 'ioreg' command. Considers the user
    active if the idle time is less than 5 seconds.

    Returns:
        True if the user is considered active, False otherwise. Returns True
        if the check fails for any reason.
    """
    if subprocess is None:
        print("Warning: 'subprocess' module not available, assuming user is active.")
        return True
    try:
        # Run the 'ioreg' command to get idle time information
        # Filtering directly with -k is more efficient
        output = subprocess.check_output(
            ["ioreg", "-c", "IOHIDSystem", "-r", "-k", "HIDIdleTime"], timeout=1
        ).decode()

        # Find the line containing "HIDIdleTime"
        for line in output.splitlines():
            if "HIDIdleTime" in line:
                # Extract the idle time value
                idle_time = int(line.split("=")[-1].strip())

                # Convert idle time from nanoseconds to seconds
                idle_seconds = idle_time / 1_000_000_000  # Use underscore for clarity

                # If idle time is less than 5 seconds, consider the user active
                return idle_seconds < 5.0

        # If "HIDIdleTime" is not found (e.g., screen locked), assume inactive?
        # Or assume active as a fallback? Let's assume active for now.
        print("Warning: Could not find HIDIdleTime in ioreg output.")
        return True

    except subprocess.TimeoutExpired:
        print("Warning: 'ioreg' command timed out, assuming user is active.")
        return True
    except subprocess.CalledProcessError as e:
        # This might happen if the class IOHIDSystem is not found, etc.
        print(f"Warning: 'ioreg' command failed ({e}), assuming user is active.")
        return True
    except Exception as e:
        print(f"An error occurred during macOS idle check: {e}")
        # Fallback: assume the user is active
        return True


def _windows_session_unlocked() -> bool:
    """Check the session itself. LockApp can appear on the Default desktop."""
    import ctypes
    import struct

    # WTSINFOEXW.Level followed by the 8-byte-aligned WTSINFOEX_LEVEL1_W
    # union. Read only SessionId, SessionState and SessionFlags from its prefix.
    prefix = struct.Struct("<I4xIIi")
    wts = ctypes.WinDLL("wtsapi32.dll")
    query = wts.WTSQuerySessionInformationW
    query.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                      ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32)]
    query.restype = ctypes.c_int
    free = wts.WTSFreeMemory
    free.argtypes = [ctypes.c_void_p]
    free.restype = None
    data = ctypes.c_void_p()
    length = ctypes.c_uint32()
    current_session, session_info_ex = 0xFFFFFFFF, 25
    if not query(None, current_session, session_info_ex, ctypes.byref(data), ctypes.byref(length)):
        return False
    if not data.value:
        return False
    try:
        if length.value < prefix.size:
            return False
        level, _, state, flags = prefix.unpack(ctypes.string_at(data, prefix.size))
        # WTSActive and WTS_SESSIONSTATE_UNLOCK on supported Windows versions.
        return level == 1 and state == 0 and flags == 1
    finally:
        free(data)


def _windows_input_desktop_available() -> bool:
    """Only capture on the ordinary interactive desktop, never Winlogon or UAC."""
    if not _windows_session_unlocked():
        return False
    import win32con
    import win32service

    desktop = win32service.OpenInputDesktop(0, False, win32con.DESKTOP_READOBJECTS)
    try:
        name = win32service.GetUserObjectInformation(desktop, win32con.UOI_NAME)
        return name.casefold() == "default" and bool(win32gui.GetForegroundWindow())
    finally:
        desktop.CloseDesktop()


def is_user_active_windows() -> bool:
    """Skip capture on missing APIs, a locked desktop or five seconds of inactivity."""
    try:
        if not _windows_input_desktop_available():
            return False
        # Both values are DWORDs. Account for wraparound after 49.7 days.
        last_input = win32api.GetLastInputInfo()
        return (win32api.GetTickCount() - last_input) % (1 << 32) < 5000
    except Exception:
        return False


def is_user_active_linux() -> bool:
    """Checks if the user is active on Linux.

    Placeholder implementation. Requires interaction with the display server
    (X11 or Wayland) to get idle time. Uses 'xprintidle'.

    Returns:
        True if the user is considered active (idle < 5s), False otherwise.
        Returns True if the check fails or 'xprintidle' is not available.
    """
    if subprocess is None:
        print("Warning: 'subprocess' module not available for Linux idle check.")
        return True # Assume active if module missing
    try:
        # Run xprintidle to get idle time in milliseconds
        output = subprocess.check_output(['xprintidle'], timeout=1).decode()
        idle_milliseconds = int(output.strip())
        idle_seconds = idle_milliseconds / 1000.0
        return idle_seconds < 5.0
    except FileNotFoundError:
        print("Warning: 'xprintidle' command not found. Please install xprintidle to check user activity.")
        return True # Assume active if command missing
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as e:
        print(f"Warning: Could not check Linux idle time ({e}), assuming user is active.")
        return True
    except ValueError as e:
        print(f"Warning: Could not parse output of xprintidle ('{output.strip()}'): {e}, assuming user is active.")
        return True
    except Exception as e:
        print(f"An error occurred during Linux idle check: {e}")
        return True # Assume active on other errors


def is_user_active() -> bool:
    """Checks if the user is active on the current platform.

    Considers the user active if their last input was recent (e.g., < 5 seconds ago).
    Implementation varies by platform.

    Returns:
        True for recent input. Windows returns False on API failure.
    """
    if sys.platform == "win32":
        return is_user_active_windows()
    elif sys.platform == "darwin":
        return is_user_active_osx()
    elif sys.platform.startswith("linux"):
        return is_user_active_linux()
    else:
        print(f"Warning: User active check not supported for platform '{sys.platform}', assuming active.")
        raise NotImplementedError(f"Platform '{sys.platform}' not supported yet for is_user_active")


# Browser names for incognito detection (lowercase)
BROWSER_APP_NAMES = {
    # macOS app names
    "google chrome", "chrome", "safari", "firefox", "microsoft edge",
    "opera", "brave browser", "vivaldi", "arc", "zen browser", "orion", "comet",
    # Windows executable names
    "chrome.exe", "msedge.exe", "firefox.exe", "opera.exe", "brave.exe",
    "vivaldi.exe", "safari.exe", "arc.exe",
    # Linux app names
    "chromium", "chromium-browser", "google-chrome", "firefox-esr",
}

# Incognito/private browsing patterns to match at end of window title
# WITHOUT the opening parenthesis, so they match variants like:
#   "(Incognito)" and "(In incognito)" both end with "incognito)"
# These are checked case-insensitively with unicode normalization
INCOGNITO_END_PATTERNS = [
    # Chrome variants (multiple languages)
    "incognito)",         # EN: "(Incognito)", IT: "(In incognito)"
    "inkognito)",         # DE: "(Inkognito)"
    # Firefox variants
    "private browsing)",  # EN: "(Private Browsing)"
    "anonima)",           # IT: "(Navigazione anonima)"
    "privée)",            # FR: "(Navigation privée)"
    "privada)",           # ES/PT: "(Navegación privada)", "(Navegação privada)"
    "fenster)",           # DE: "(Privates Fenster)"
    # Safari
    "private)",           # EN: "(Private)"
    "privato)",           # IT: "(Privato)"
    # Edge
    "inprivate)",         # "(InPrivate)"
    # Brave/Opera
    "private window)",    # "(Private Window)"
]


def _normalize_text(text: str) -> str:
    """Normalize text for comparison: lowercase and remove accents."""
    # Normalize unicode (NFKD decomposes accented chars)
    normalized = unicodedata.normalize('NFKD', text.lower())
    # Remove combining diacritical marks (accents)
    return ''.join(c for c in normalized if not unicodedata.combining(c))


def _is_incognito_title(title: str) -> bool:
    """Check if a window title indicates incognito/private mode."""
    if not title:
        return False
    title_normalized = _normalize_text(title)
    for pattern in INCOGNITO_END_PATTERNS:
        pattern_normalized = _normalize_text(pattern)
        if title_normalized.endswith(pattern_normalized):
            return True
    return False


@_with_macos_autorelease_pool
def _get_all_visible_browser_windows_osx() -> list:
    """Get AXTitle of all visible browser windows on macOS.

    Uses CGWindowListCopyWindowInfo to enumerate visible windows,
    then Accessibility API to get full AXTitle for browser windows.

    Returns:
        List of (app_name, window_title) tuples for all visible browser windows.
    """
    if CGWindowListCopyWindowInfo is None or AppServices is None:
        return []

    result = []
    try:
        # Get all on-screen windows
        window_list = CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly,
            kCGNullWindowID
        )

        # Group windows by owner PID to batch accessibility queries
        browser_pids = {}
        for window in window_list:
            owner_name = window.get("kCGWindowOwnerName", "")
            owner_pid = window.get("kCGWindowOwnerPID")

            if not owner_name or not owner_pid:
                continue

            # Check if this is a known browser
            owner_lower = owner_name.lower()
            if any(browser in owner_lower for browser in BROWSER_APP_NAMES):
                if owner_pid not in browser_pids:
                    browser_pids[owner_pid] = owner_name

        # For each browser PID, get all window titles via Accessibility API
        for pid, app_name in browser_pids.items():
            try:
                app_ref = AppServices.AXUIElementCreateApplication(pid)
                err, windows = AppServices.AXUIElementCopyAttributeValue(
                    app_ref, "AXWindows", None
                )

                if err == 0 and windows:
                    for window in windows:
                        err, title = AppServices.AXUIElementCopyAttributeValue(
                            window, "AXTitle", None
                        )
                        if err == 0 and title:
                            result.append((str(app_name), str(title)))
            except Exception:
                pass  # Skip this app on error

    except Exception:
        pass

    return result


# Windows browsers can put a localized marker before the application name
# instead of using a trailing parenthesized suffix.
_WINDOWS_PRIVATE_MARKER = re.compile(
    r"\b(?:inprivate|incognito|inkognito|private browsing|private window|"
    r"navigazione anonima|navigazione privata|navigation privee|"
    r"navegacion privada|navegacao privada|privates fenster)\b"
)


def _windows_browser_capture_blocked() -> bool:
    """Check all visible top-level windows. Treat unknown visibility as unsafe."""
    blocked = False

    def inspect(hwnd, _):
        nonlocal blocked
        if blocked:
            return True
        try:
            if not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            if not pid:
                blocked = True
                return True
            owner = psutil.Process(pid).name().casefold()
            if owner in BROWSER_APP_NAMES:
                title = win32gui.GetWindowText(hwnd).strip()
                blocked = (not title or _is_incognito_title(title)
                           or bool(_WINDOWS_PRIVATE_MARKER.search(_normalize_text(title))))
        except Exception:
            # Includes elevated processes, disappearing windows and unavailable modules.
            blocked = True
        return True

    try:
        win32gui.EnumWindows(inspect, None)
    except Exception:
        return True
    return blocked


def is_browser_incognito() -> bool:
    """Checks if ANY visible browser window is in incognito/private mode.

    On macOS and Windows, enumerates all visible windows and checks
    if any browser window has an incognito indicator in its title.

    This prevents capturing screenshots when incognito windows are visible
    anywhere on screen, even if not in focus.

    Returns:
        True if any visible browser is in incognito/private mode, False otherwise.
    """
    try:
        if sys.platform == "darwin":
            # Check ALL visible browser windows
            browser_windows = _get_all_visible_browser_windows_osx()
            for app_name, title in browser_windows:
                if _is_incognito_title(title):
                    return True
            return False

        elif sys.platform == "win32":
            return _windows_browser_capture_blocked()

        elif sys.platform.startswith("linux"):
            # Linux: fall back to checking only active window for now
            app_name = get_active_app_name()
            if not app_name:
                return False
            app_name_lower = app_name.lower()
            if not any(browser in app_name_lower for browser in BROWSER_APP_NAMES):
                return False
            title = get_active_window_title_linux()
            return _is_incognito_title(title)

        return False

    except Exception as e:
        print(f"Error checking incognito mode: {e}")
        return False
