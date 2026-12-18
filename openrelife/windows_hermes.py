"""Windows Hermes integration. User-trusted reads, low-integrity writes, one job per question."""
import json
import os
from pathlib import Path
import stat
from urllib.parse import urlsplit

import win32api
import win32con
import win32file
import win32security as security
import yaml
from dotenv import dotenv_values


def _check_label(path):
    # Unlabelled NTFS objects have the default medium integrity policy.
    sacl = security.GetNamedSecurityInfo(str(path), security.SE_FILE_OBJECT,
                                         security.LABEL_SECURITY_INFORMATION).GetSecurityDescriptorSacl()
    if sacl:
        for i in range(sacl.GetAceCount()):
            (kind, flags), policy, sid = sacl.GetAce(i)
            if kind == 17 and not flags & 8:  # Mandatory label, not inherit-only
                if sid.GetSubAuthority(0) < 8192 or not policy & 1:
                    raise PermissionError('The archive allows low-integrity writes. Choose a private NTFS folder.')


def check_archive(storage, workspace, cancel):
    """Refuse storage where mandatory no-write-up cannot be relied on."""
    if workspace.is_relative_to(storage) or storage.is_relative_to(workspace):
        raise PermissionError('The archive and agent workspace must be separate')
    if (win32file.GetDriveType(storage.anchor) != 3 or
            win32api.GetVolumeInformation(storage.anchor)[-1] != 'NTFS'):
        raise PermissionError('Windows Ask AI requires a local NTFS archive')
    for parent in storage.parents:
        _check_label(parent)
    _check_label(storage)
    pending = [storage]
    while pending:
        with os.scandir(pending.pop()) as items:
            for entry in items:
                if cancel.is_set():
                    raise InterruptedError('Cancelled during archive checks')
                try:
                    if entry.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        raise PermissionError('Windows Ask AI requires an archive without links or junctions')
                    _check_label(entry.path)
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(entry.path)
                except FileNotFoundError:
                    continue


def restricted_token(workspace):
    # Label only this disposable workspace. No permission changes to the archive,
    # installed agent, provider profile or desktop.
    label = security.ConvertStringSecurityDescriptorToSecurityDescriptor('S:(ML;OICI;NW;;;LW)', 1)
    security.SetNamedSecurityInfo(str(workspace), security.SE_FILE_OBJECT, security.LABEL_SECURITY_INFORMATION,
                                  None, None, None, label.GetSecurityDescriptorSacl())
    parent = security.OpenProcessToken(win32api.GetCurrentProcess(),
                                       win32con.TOKEN_DUPLICATE | win32con.TOKEN_QUERY |
                                       win32con.TOKEN_ASSIGN_PRIMARY | win32con.TOKEN_ADJUST_DEFAULT)
    try:
        token = security.CreateRestrictedToken(parent, 1, [], [], [])  # DISABLE_MAX_PRIVILEGE
    finally:
        parent.Close()
    try:
        low = security.CreateWellKnownSid(security.WinLowLabelSid)
        security.SetTokenInformation(token, security.TokenIntegrityLevel, (low, 32))
        if security.GetTokenInformation(token, security.TokenIntegrityLevel)[0] != low:
            raise PermissionError('Could not establish low integrity')
        return token
    except Exception:
        token.Close()
        raise


HERMES_ARGS = ['chat', '-t', 'openrelife', '-Q', '--query-file', '-']

_PROVIDER_KEYS = {
    'anthropic': 'ANTHROPIC_API_KEY', 'openai': 'OPENAI_API_KEY', 'openrouter': 'OPENROUTER_API_KEY',
    'custom': 'OPENAI_API_KEY', 'nous': 'NOUS_API_KEY', 'deepseek': 'DEEPSEEK_API_KEY',
}


def launch(command, workspace, server, env):
    """Build a clean one-shot profile. Never attach to a user's persistent gateway."""
    home = Path(os.environ.get('HERMES_HOME') or Path.home() / '.hermes')
    try:
        source = yaml.safe_load((home / 'config.yaml').read_text(encoding='utf-8-sig'))
        model = source['model']
        provider = model['provider']
        name = model['default']
        if not isinstance(name, str) or not name or provider not in _PROVIDER_KEYS:
            raise ValueError
        url = model.get('base_url')
        if provider == 'custom' and not url:
            raise ValueError
        if url:
            if not isinstance(url, str):
                raise ValueError
            parts = urlsplit(url)
            if (not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or
                    parts.scheme != 'https' and not (parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1', '::1'))):
                raise ValueError
        key = _PROVIDER_KEYS[provider]
        # A custom endpoint must never inherit an unrelated OpenAI key.
        secret = model.get('api_key')
        if not secret and provider != 'custom':
            secret = os.environ.get(key)
            if not secret and (home / '.env').is_file():
                secret = dotenv_values(home / '.env', interpolate=False).get(key)
        if secret and (not isinstance(secret, str) or '\x00' in secret):
            raise ValueError
    except (OSError, KeyError, TypeError, ValueError, yaml.YAMLError):
        raise ValueError('Configure a supported model in Hermes first. Check the Windows Ask AI guide.') from None

    profile = workspace / 'hermes'
    profile.mkdir()
    settings = {'model': {'default': name, 'provider': provider},
                'mcp_servers': {'openrelife': server}, 'mcp_single_query_discovery_timeout': 90,
                'tools': {'tool_search': {'enabled': 'off'}}}
    if url:
        settings['model']['base_url'] = url
    if secret:
        env[key] = secret
    (profile / 'config.yaml').write_text(json.dumps(settings), encoding='utf-8')
    env.update(HERMES_HOME=str(profile), TEMP=str(workspace), TMP=str(workspace), NO_COLOR='1',
               PYTHONUTF8='1', PYTHONDONTWRITEBYTECODE='1')
    return [*command, *HERMES_ARGS]
