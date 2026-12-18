"""Windows agent process boundary. Never fall back to a normal subprocess."""
from contextlib import ExitStack
import ctypes as c
from ctypes import wintypes as w
import msvcrt
import os
from pathlib import Path
import subprocess
import threading
import uuid

import win32api
import win32event
import win32job
import win32process

kernel = c.WinDLL('kernel32', use_last_error=True)
userenv = c.OleDLL('userenv')


class _StartupInfoEx(c.Structure):
    _fields_ = [
        ('cb', w.DWORD), ('reserved', w.LPWSTR), ('desktop', w.LPWSTR), ('title', w.LPWSTR),
        ('dimensions', w.DWORD * 7), ('flags', w.DWORD), ('show', w.WORD),
        ('reserved_size', w.WORD), ('reserved_bytes', w.LPVOID),
        ('stdin', w.HANDLE), ('stdout', w.HANDLE), ('stderr', w.HANDLE),
        ('attributes', w.LPVOID),
    ]


class _ProcessInfo(c.Structure):
    _fields_ = [('process', w.HANDLE), ('thread', w.HANDLE), ('pid', w.DWORD), ('tid', w.DWORD)]


class _Capabilities(c.Structure):
    _fields_ = [('sid', w.LPVOID), ('capabilities', w.LPVOID), ('count', w.DWORD), ('reserved', w.DWORD)]


def _check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


def _attributes(stack, sid, job, handles):
    # Apply all restrictions atomically. No process may run between creation
    # and assignment to the job.
    attributes = {
        0x20009: _Capabilities(sid, None, 0, 0),  # SECURITY_CAPABILITIES
        0x2000D: w.HANDLE(int(job)),             # JOB_LIST
        0x20002: (w.HANDLE * len(handles))(*handles),  # HANDLE_LIST
    }
    if sid is None:
        del attributes[0x20009]
    size = c.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, len(attributes), 0, c.byref(size))
    buf = c.create_string_buffer(size.value)
    _check(kernel.InitializeProcThreadAttributeList(buf, len(attributes), 0, c.byref(size)))
    stack.callback(kernel.DeleteProcThreadAttributeList, buf)
    for key, value in attributes.items():
        _check(kernel.UpdateProcThreadAttribute(buf, 0, key, c.byref(value), c.sizeof(value), None, None))
    # Windows retains pointers to the values until CreateProcessW returns.
    return buf, attributes


def _pipe(stack, child, mode):
    read, write = os.pipe()
    parent_fd, child_fd = (write, read) if mode == 'w' else (read, write)
    child.callback(os.close, child_fd)
    parent = stack.enter_context(os.fdopen(parent_fd, mode, encoding='utf-8', errors='replace'))
    return parent, msvcrt.get_osfhandle(child_fd)


class WindowsProcess:
    """Own an isolated CLI job and its scoped MCP transport."""

    def __init__(self, command, workspace, server, *, hermes=False, environment=None):
        if Path(command[0]).suffix.lower() != '.exe':
            raise ValueError('The isolated Windows runner requires a native .exe')
        # Only the AppContainer test fixture uses inherited pipes. Installed
        # agents start their own scoped MCP server inside the low-integrity job.
        installed = hermes or environment is not None
        self.isolation = 'LowIntegrity' if installed else 'AppContainer'
        self._lock = threading.Lock()
        self._secrets = ()
        with ExitStack() as lifetime, ExitStack() as child:
            name = 'OpenReLife.' + uuid.uuid4().hex
            sid = None
            if installed:
                from openrelife.windows_hermes import restricted_token, launch
                token = restricted_token(workspace)
                child.callback(token.Close)
            else:
                sid = w.LPVOID()
                userenv.CreateAppContainerProfile(name, name, name, None, 0, c.byref(sid))
                lifetime.callback(userenv.DeleteAppContainerProfile, name)
                child.callback(c.windll.advapi32.FreeSid, sid)
            self._job = win32job.CreateJobObject(None, name)
            lifetime.callback(self._job.Close)
            kind = win32job.JobObjectExtendedLimitInformation
            info = win32job.QueryInformationJobObject(self._job, kind)
            info['BasicLimitInformation']['LimitFlags'] |= (
                win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | win32job.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
            )
            win32job.SetInformationJobObject(self._job, kind, info)

            system = Path(win32api.GetSystemDirectory())
            env = {'SystemRoot': str(system.parent), 'WINDIR': str(system.parent), 'PATH': str(system)}
            for key in ('APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERPROFILE'):
                env[key] = os.environ[key]
            self.stdin, stdin = _pipe(lifetime, child, 'w')
            self.stdout, stdout = _pipe(lifetime, child, 'r')
            self.stderr, stderr = _pipe(lifetime, child, 'r')
            handles = [stdin, stdout, stderr]
            self.bridge_pid = None
            if installed:
                if hermes:
                    command = launch(command, workspace, server, env)
                else:
                    env.update(environment)
                self._secrets = tuple(value for key, value in env.items()
                                      if key.endswith(('_API_KEY', '_TOKEN')) and value)
            else:
                # The AppContainer receives only the two bridge handles.
                bridge = subprocess.Popen([server['command'], *server['args']], stdin=subprocess.PIPE,
                                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                          env=env | server['env'], cwd=workspace,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
                lifetime.callback(_stop_bridge, bridge)
                child.callback(bridge.stdin.close)
                child.callback(bridge.stdout.close)
                self.bridge_pid = bridge.pid
                reader = msvcrt.get_osfhandle(bridge.stdout.fileno())
                writer = msvcrt.get_osfhandle(bridge.stdin.fileno())
                handles.extend([reader, writer])
                env.update(OPENRELIFE_MCP_READ_HANDLE=str(reader), OPENRELIFE_MCP_WRITE_HANDLE=str(writer),
                           OPENRELIFE_RUN_ID=server['env']['OPENRELIFE_RUN_ID'])
            block = c.create_unicode_buffer(''.join(f'{k}={env[k]}\0' for k in sorted(env, key=str.upper)) + '\0')
            buf, _keep_alive = _attributes(child, sid, self._job, handles)
            startup = _StartupInfoEx(cb=c.sizeof(_StartupInfoEx), flags=subprocess.STARTF_USESTDHANDLES,
                                     stdin=stdin, stdout=stdout, stderr=stderr, attributes=c.addressof(buf))
            pi = _ProcessInfo()
            flags = subprocess.CREATE_NO_WINDOW | 0x400 | 0x80000  # Unicode environment, extended startup
            args = c.create_unicode_buffer(subprocess.list2cmdline(command))
            for handle in handles:
                os.set_handle_inheritable(handle, True)
            create = (c.WinDLL('advapi32', use_last_error=True).CreateProcessAsUserW if installed
                      else kernel.CreateProcessW)
            prefix = (w.HANDLE(int(token)),) if installed else ()
            _check(create(*prefix, command[0], args, None, None, True, flags,
                          block, str(workspace), c.byref(startup), c.byref(pi)))
            win32api.CloseHandle(pi.thread)
            self.pid = pi.pid
            self._process = pi.process
            lifetime.callback(win32api.CloseHandle, self._process)
            lifetime.callback(self.stop_tree)
            self._exit_code = None
            self._monitor = threading.Thread(target=self._reap, daemon=True)
            self._monitor.start()
            self._lifetime = lifetime.pop_all()

    def redact_provider(self, text):
        for value in self._secrets:
            text = text.replace(value, '<provider-key>')
        return text

    def _reap(self):
        # Descendants may keep stdout open after the leader exits. Waiting
        # only for EOF would let those processes outlive a completed run.
        win32event.WaitForSingleObject(self._process, win32event.INFINITE)
        self._exit_code = win32process.GetExitCodeProcess(self._process)
        self.stop_tree()

    def poll(self):
        return self._exit_code

    def wait(self):
        self._monitor.join()
        return self._exit_code

    def stop_tree(self):
        with self._lock:
            if self._job is not None:
                win32job.TerminateJobObject(self._job, 1)
                self._job = None

    def close(self):
        try:
            self.stop_tree()
            self._monitor.join()
        finally:
            self._secrets = ()
            self._lifetime.close()


def _stop_bridge(process):
    if process.poll() is None:
        process.kill()
    process.wait(timeout=10)
