"""Resolve a reviewed Windows command without running a shell or searching the working directory."""
import os
import re
import sys
from pathlib import Path


def search_path():
    home = Path.home()
    folders = [Path(p.strip('"')) for p in os.get_exec_path() if p]
    # The Electron launcher prepends its own backend venv. Don't resolve
    # a user's 'python' or other CLI to an internal app dependency.
    if folders and folders[0] == Path(sys.executable).parent and os.getenv('VIRTUAL_ENV') == sys.prefix:
        folders.pop(0)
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


def hermes_home():
    override = os.environ.get('HERMES_HOME')
    if override:
        return Path(os.path.expandvars(override)).expanduser()
    legacy = Path.home() / '.hermes'
    local = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData/Local') / 'hermes'
    if (local / 'config.yaml').is_file():
        return local
    return legacy if (legacy / 'config.yaml').is_file() or not local.is_dir() else local


def _npm_script(shim):
    """Recognize a standard npm node launcher without evaluating batch code."""
    try:
        with shim.open('rb') as stream:
            body = stream.read(16384).decode('utf-8-sig')
    except (OSError, UnicodeError):
        return None
    match = re.search(r'"(?:%dp0%|%~dp0)[\\/]*(node_modules[\\/][^"%\r\n]+)"\s+%\*', body, re.I)
    if not match:
        return None
    entry = Path(match.group(1).replace('\\', '/'))
    if '..' in entry.parts or ':' in str(entry) or entry.suffix.lower() not in ('.js', '.cjs', '.mjs'):
        return None
    return entry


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
            home = hermes_home()
            folders.extend(home / 'hermes-agent' / env / 'Scripts' for env in ('venv', '.venv'))
        candidates = [folder / name for folder in folders]
    else:
        return []
    for candidate in candidates:
        exe = candidate if candidate.suffix else candidate.with_suffix('.exe')
        if exe.suffix.lower() == '.exe' and _local(exe):
            return [str(exe)]
        # Never pass user text to cmd.exe. Run npm entry points directly.
        script = {'codex': '@openai/codex/bin/codex.js',
                  'claude': '@anthropic-ai/claude-code/cli.js'}.get(candidate.stem.lower())
        shim = candidate.with_suffix('.cmd')
        if candidate.suffix.lower() in ('', '.cmd') and _local(shim):
            if candidate.stem.lower() == 'claude':
                native = candidate.parent / 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
                if _local(native):
                    return [str(native)]
            relative = Path('node_modules') / script if script else _npm_script(shim)
            if relative is None:
                continue
            entry = candidate.parent / relative
            if _local(entry):
                node = candidate.parent / 'node.exe'
                runtime = [str(node)] if _local(node) else resolve('node.exe')
                if runtime:
                    return [*runtime, str(entry)]
    return []


def resolve_hermes(command):
    name = command.strip()
    if name.startswith('"') and name.endswith('"'):
        name = name[1:-1]
    if Path(name).name.lower() not in ('hermes', 'hermes.exe') or '"' in name:
        raise ValueError('Choose hermes.exe without arguments in the file picker. Quote the executable path if it contains spaces.')
    result = resolve(name)
    if not result:
        if name.lower() in ('hermes', 'hermes.exe'):
            raise ValueError('OpenReLife could not find Hermes. Choose hermes.exe or install Hermes and restart OpenReLife.')
        raise ValueError('Hermes was not found at this location. Choose an existing hermes.exe on a local drive.')
    return result[0]


def is_hermes_query(args):
    # Recognize the one-shot form people use in Custom, never a wrapper or
    # a command containing a literal prompt.
    return (len(args) > 1 and Path(args[0]).name.lower() in ('hermes', 'hermes.exe')
            and args[-1] in ('-q', '--query'))


def uses_hermes(preset, args):
    return preset == 'hermes' or (preset == 'custom' and is_hermes_query(args))


def hermes_options(args):
    options = {}
    args = list(args)
    if args and args[-1] in ('-q', '--query'):
        args.pop()
    if args and args[0] == 'chat':
        args.pop(0)
    elif len(args) % 2 and args[-1] == 'chat':
        args.pop()
    while args:
        flag = args.pop(0)
        name = {'--provider': 'provider', '-m': 'model', '--model': 'model'}.get(flag)
        if not name or not args or name in options:
            raise ValueError('Use hermes with optional --provider NAME and -m MODEL. OpenReLife supplies the query.')
        value = args.pop(0)
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_./:+-]{0,255}', value):
            raise ValueError('Enter a valid Hermes provider and model name without credentials or a prompt.')
        options[name] = value
    return options


def environment(*, hermes=False):
    """Inherit the user's CLI environment without desktop control credentials."""
    env = {key: value for key, value in os.environ.items()
           if not key.upper().startswith(('OPENRELIFE_', 'ELECTRON_'))}
    if env.get('VIRTUAL_ENV') == sys.prefix:
        env.pop('VIRTUAL_ENV')
    if hermes:
        # The adapter pairs a single endpoint with its own credentials.
        # Never pass another provider's credentials to a custom endpoint.
        env = {key: value for key, value in env.items()
               if not key.upper().endswith(('_API_KEY', '_TOKEN', '_BASE_URL'))
               and key.upper() != 'HERMES_TUI_GATEWAY_URL'}
    env['PYTHONUTF8'] = '1'
    return env
