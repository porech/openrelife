"""Resolve a reviewed Windows command without running a shell or searching the working directory."""
import os
from pathlib import Path


def search_path():
    home = Path.home()
    folders = [Path(p.strip('"')) for p in os.get_exec_path() if p]
    folders.append(home / '.local/bin')
    if os.getenv('APPDATA'):
        folders.append(Path(os.environ['APPDATA']) / 'npm')
    if os.getenv('LOCALAPPDATA'):
        folders.append(Path(os.environ['LOCALAPPDATA']) / 'Microsoft/WinGet/Links')
    return list(dict.fromkeys(p for p in folders if p.is_absolute() and not str(p).startswith(('\\\\', '//'))))


def _local(path):
    if not path.is_absolute() or str(path).startswith(('\\\\', '//')):
        return False
    if os.name == 'nt':
        import win32file
        if win32file.GetDriveType(path.anchor) != 3:
            return False
    return path.is_file()


def resolve(name):
    """Return the executable and, for an npm installation, the JS entry point."""
    if not name or '\0' in name or '"' in name:
        return []
    path = Path(os.path.expandvars(name)).expanduser()
    if path.is_absolute():
        candidates = [path]
    elif name == path.name and name not in ('.', '..'):
        folders = search_path()
        if path.stem.lower() == 'hermes':
            home = Path(os.environ.get('HERMES_HOME') or Path.home() / '.hermes')
            folders.extend(home / 'hermes-agent' / env / 'Scripts' for env in ('venv', '.venv'))
        candidates = [folder / name for folder in folders]
    else:
        return []
    for candidate in candidates:
        exe = candidate if candidate.suffix else candidate.with_suffix('.exe')
        if exe.suffix.lower() == '.exe' and _local(exe):
            return [str(exe)]
        # Never pass user text to cmd.exe. Resolve known npm shims directly.
        script = {'codex': '@openai/codex/bin/codex.js',
                  'claude': '@anthropic-ai/claude-code/cli.js'}.get(candidate.stem.lower())
        if script and candidate.suffix.lower() in ('', '.cmd') and _local(candidate.with_suffix('.cmd')):
            if candidate.stem.lower() == 'claude':
                native = candidate.parent / 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
                if _local(native):
                    return [str(native)]
            entry = candidate.parent / 'node_modules' / script
            if _local(entry):
                node = candidate.parent / 'node.exe'
                runtime = [str(node)] if _local(node) else resolve('node')
                if runtime:
                    return [*runtime, str(entry)]
    return []


def resolve_hermes(command):
    name = command.strip()
    if name.startswith('"') and name.endswith('"'):
        name = name[1:-1]
    if Path(name).name.lower() not in ('hermes', 'hermes.exe') or '"' in name:
        raise ValueError('Choose hermes.exe without arguments. To supply your own flags, use Custom command.')
    result = resolve(name)
    if not result:
        if name.lower() in ('hermes', 'hermes.exe'):
            raise ValueError('OpenReLife could not find Hermes. Choose hermes.exe or install Hermes and restart OpenReLife.')
        raise ValueError('Hermes was not found at this location. Choose an existing hermes.exe on a local drive.')
    return result[0]


def environment(preset, workspace):
    """Use the installed CLI profile. Keep the desktop's private environment out."""
    names = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
             'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'COMSPEC', 'PATHEXT',
             'USERNAME', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'SystemDrive']
    if preset == 'codex':
        names += ['CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY']
    if preset == 'claude':
        names += ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    env = {k: os.environ[k] for k in names if os.environ.get(k)}
    if preset == 'codex' and env.get('CODEX_API_KEY'):
        # Codex exec needs writable state. An explicit exec key lets it use a
        # disposable home without copying the user's login files into the job.
        env['CODEX_HOME'] = str(workspace)
    env.update(TEMP=str(workspace), TMP=str(workspace), PYTHONUTF8='1')
    return env
