"""Windows Hermes integration. One MCP configuration per question."""
import json
import os
import re
from urllib.parse import urlsplit

import yaml
from dotenv import dotenv_values

from openrelife.windows_commands import hermes_home, hermes_options


def launch_args(command):
    options = hermes_options(command[1:])
    args = [command[0], 'chat']
    if 'provider' in options:
        args += ['--provider', options['provider']]
    if 'model' in options:
        args += ['-m', options['model']]
    # A trailing -q requests a single question. Pass its content over stdin:
    # the prompt includes archive context and must never appear in argv.
    return [*args, '-t', 'openrelife', '-Q', '--query-file', '-']


_PROVIDER_KEYS = {
    'anthropic': 'ANTHROPIC_API_KEY', 'openai': 'OPENAI_API_KEY', 'openrouter': 'OPENROUTER_API_KEY',
    'custom': 'OPENAI_API_KEY', 'nous': 'NOUS_API_KEY', 'deepseek': 'DEEPSEEK_API_KEY',
}


def launch(command, workspace, server, env):
    """Build a clean one-shot profile. Never attach to a user's persistent gateway."""
    home = hermes_home()
    options = hermes_options(command[1:])
    try:
        config = home / 'config.yaml'
        source = (yaml.safe_load(config.read_text(encoding='utf-8-sig')) or {}) if config.is_file() else {}
        model = source.get('model', {}) if isinstance(source, dict) else {}
        if isinstance(model, str):
            model = {'default': model}
        if not isinstance(model, dict):
            raise ValueError
        provider = options.get('provider', model.get('provider'))
        name = options.get('model', model.get('default'))
        if not isinstance(name, str) or not name or provider not in _PROVIDER_KEYS:
            raise ValueError
        # A provider override must not reuse a different provider's URL or key.
        if provider != model.get('provider'):
            model = {}
        values = dotenv_values(home / '.env', interpolate=False) if (home / '.env').is_file() else {}
        url = model.get('base_url')
        secret = model.get('api_key')
        if provider == 'custom':
            # Never combine credentials from one endpoint with a different URL.
            if not url:
                model, secret = {}, None
            for origin in (os.environ, values):
                custom_url = origin.get('CUSTOM_BASE_URL')
                if custom_url and (not url or url == custom_url):
                    url = custom_url
                    secret = secret or origin.get('CUSTOM_API_KEY')
        if url:
            if not isinstance(url, str):
                raise ValueError
            parts = urlsplit(url)
            if (not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or
                    parts.scheme != 'https' and not (parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1', '::1'))):
                raise ValueError
        key = _PROVIDER_KEYS[provider]
        key_env = model.get('key_env')
        if not secret and isinstance(key_env, str) and re.fullmatch(r'[A-Z][A-Z0-9_]*_API_KEY', key_env):
            secret = os.environ.get(key_env) or values.get(key_env)
        if not secret and provider != 'custom':
            secret = os.environ.get(key) or values.get(key)
        if secret and (not isinstance(secret, str) or '\x00' in secret):
            raise ValueError
    except (OSError, KeyError, TypeError, ValueError, yaml.YAMLError):
        raise ValueError('Configure a supported model in Hermes first. Check the Windows Ask AI guide.') from None

    if provider == 'custom' and not url:
        raise ValueError('Set model.base_url for the custom provider in Hermes config.yaml '
                         'or set CUSTOM_BASE_URL in the Hermes .env file.')
    # Hermes reads MCP servers from its home config. Never persist a run
    # token in the installed config or redirect the Windows user profile.
    profile = workspace / 'hermes'
    profile.mkdir(parents=True)
    env.update(HERMES_HOME=str(profile), NO_COLOR='1')
    settings = {'model': {'default': name, 'provider': provider},
                'mcp_servers': {'openrelife': server}, 'mcp_single_query_discovery_timeout': 90,
                'tools': {'tool_search': {'enabled': 'off'}}}
    if url:
        settings['model']['base_url'] = url
    if secret:
        env[key] = secret
        if provider == 'custom':
            settings['model']['key_env'] = key
    (profile / 'config.yaml').write_text(json.dumps(settings), encoding='utf-8')
    return launch_args(command)
