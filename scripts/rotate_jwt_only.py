"""Rotate FOLIO_JWT_SECRET in local .env + Vercel (all envs) and redeploy."""
from __future__ import annotations

import os
import re
import secrets
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENV_FILES = [ROOT / '.env', ROOT / '.env.local']


def patch_env_file(path: Path, key: str, value: str):
    if not path.is_file():
        if path == ENV_FILES[0]:
            path.write_text(f'{key}={value}\n', encoding='utf-8')
        return
    text = path.read_text(encoding='utf-8')
    pattern = re.compile(rf'^(?:export\s+)?{re.escape(key)}=.*$', re.M)
    line = f'{key}={value}'
    if pattern.search(text):
        text = pattern.sub(line, text)
    else:
        if text and not text.endswith('\n'):
            text += '\n'
        text += line + '\n'
    path.write_text(text, encoding='utf-8')


def run_npx(args: list[str], input_text: str | None = None):
    # Windows: prefer npx.cmd via shell so PATH resolution works
    cmd = ' '.join(['npx'] + [f'"{a}"' if ' ' in a else a for a in args])
    return subprocess.run(
        cmd,
        cwd=ROOT,
        input=input_text,
        capture_output=True,
        text=True,
        shell=True,
    )


def vercel_env_set(key: str, value: str):
    for environment in ('production', 'preview', 'development'):
        run_npx(['vercel', 'env', 'rm', key, environment, '--yes'])
        proc = run_npx(['vercel', 'env', 'add', key, environment], input_text=value + '\n')
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr or proc.stdout or 'vercel env add failed')


def main() -> int:
    # Reuse JWT already written to .env if present (avoid double-rotate mid-run)
    load_existing = ''
    env_path = ENV_FILES[0]
    if env_path.is_file():
        for raw in env_path.read_text(encoding='utf-8').splitlines():
            if raw.startswith('FOLIO_JWT_SECRET='):
                load_existing = raw.split('=', 1)[1].strip().strip('"').strip("'")
                break
    new_jwt = load_existing or secrets.token_urlsafe(48)
    for path in ENV_FILES:
        if path.exists() or path == ENV_FILES[0]:
            patch_env_file(path, 'FOLIO_JWT_SECRET', new_jwt)
            print(f'updated {path.name}')
    print('Updating Vercel FOLIO_JWT_SECRET…')
    vercel_env_set('FOLIO_JWT_SECRET', new_jwt)
    print('Redeploying…')
    deploy = run_npx(['vercel', 'deploy', '--prod', '--non-interactive', '--yes'])
    if deploy.returncode != 0:
        print(deploy.stderr or deploy.stdout, file=sys.stderr)
        return 1
    print('JWT rotated. Everyone must sign in again.')
    # Do not print the secret
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
