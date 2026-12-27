"""Rotate Folio DB password + JWT secret and push to Vercel + local .env.

Requires:
  - SUPABASE_ACCESS_TOKEN (https://supabase.com/dashboard/account/tokens)
  - Logged-in Vercel CLI (`npx vercel login`) OR VERCEL_TOKEN

Usage:
  $env:SUPABASE_ACCESS_TOKEN = "sbp_..."
  python scripts/rotate_secrets.py
"""
from __future__ import annotations

import json
import os
import re
import secrets
import string
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlparse, urlunparse

ROOT = Path(__file__).resolve().parent.parent
PROJECT_REF = 'ocfwbceqarkaamqregcn'
ENV_FILES = [ROOT / '.env', ROOT / '.env.local']


def load_dotenv():
    for path in ENV_FILES:
        if not path.is_file():
            continue
        for raw in path.read_text(encoding='utf-8').splitlines():
            line = raw.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, value = line.split('=', 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and value:
                os.environ.setdefault(key, value)


def gen_password(length=48) -> str:
    alphabet = string.ascii_letters + string.digits
    return ''.join(secrets.choice(alphabet) for _ in range(length))


def gen_jwt(length=64) -> str:
    return secrets.token_urlsafe(length)


def patch_env_file(path: Path, updates: dict[str, str]):
    if not path.is_file():
        lines = [f'{k}={v}\n' for k, v in updates.items()]
        path.write_text(''.join(lines), encoding='utf-8')
        return
    text = path.read_text(encoding='utf-8')
    for key, value in updates.items():
        pattern = re.compile(rf'^(?:export\s+)?{re.escape(key)}=.*$', re.M)
        line = f'{key}={value}'
        if pattern.search(text):
            text = pattern.sub(line, text)
        else:
            if text and not text.endswith('\n'):
                text += '\n'
            text += line + '\n'
    path.write_text(text, encoding='utf-8')


def rewrite_database_url(old_url: str, new_password: str) -> str:
    if not old_url:
        # Default Supabase pooler URI shape for this project
        user = f'postgres.{PROJECT_REF}'
        host = 'aws-0-ap-south-1.pooler.supabase.com'
        return (
            f'postgresql://{user}:{quote(new_password, safe="")}'
            f'@{host}:6543/postgres?sslmode=require'
        )
    raw = old_url
    if raw.startswith('postgres://'):
        raw = 'postgresql://' + raw[len('postgres://'):]
    parts = urlparse(raw)
    # netloc is user:pass@host:port
    username = parts.username or f'postgres.{PROJECT_REF}'
    host = parts.hostname or 'aws-0-ap-south-1.pooler.supabase.com'
    port = parts.port or 6543
    path = parts.path or '/postgres'
    query = parts.query or 'sslmode=require'
    if 'sslmode=' not in query:
        query = (query + '&' if query else '') + 'sslmode=require'
    netloc = f'{quote(username, safe="")}:{quote(new_password, safe="")}@{host}:{port}'
    return urlunparse((parts.scheme or 'postgresql', netloc, path, '', query, ''))


def supabase_update_password(token: str, password: str):
    req = urllib.request.Request(
        f'https://api.supabase.com/v1/projects/{PROJECT_REF}/database/password',
        data=json.dumps({'password': password}).encode('utf-8'),
        headers={
            'Authorization': f'Bearer {token}',
            'Content-Type': 'application/json',
        },
        method='PATCH',
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = resp.read().decode('utf-8')
            return resp.status, body
    except urllib.error.HTTPError as err:
        detail = err.read().decode('utf-8', errors='ignore')
        raise RuntimeError(f'Supabase password update failed ({err.code}): {detail}') from err


def run_npx(args: list[str], input_text: str | None = None):
    cmd = ' '.join(['npx'] + [f'"{a}"' if ' ' in a else a for a in args])
    return subprocess.run(
        cmd,
        cwd=ROOT,
        input=input_text,
        capture_output=True,
        text=True,
        shell=True,
    )


def vercel_env_set(key: str, value: str) -> None:
    # Vercel requires --confirm-name for destructive env remove
    remove = run_npx([
        'vercel', 'env', 'remove', key,
        '--project', 'prj_Ov5fZYE0LqU5TSXh7wdAYWiUblE9',
        '--scope', 'althafhasan03-2812s-projects',
        '--confirm-name', key,
    ])
    if remove.returncode != 0 and 'not found' not in (remove.stderr or remove.stdout or '').lower():
        # Continue if variable already absent
        print((remove.stderr or remove.stdout or '')[:400])
    for environment in ('production', 'preview', 'development'):
        proc = run_npx(
            ['vercel', 'env', 'add', key, '--environment', environment, '--sensitive'],
            input_text=value + '\n',
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f'vercel env add {key} ({environment}) failed: {proc.stderr or proc.stdout}'
            )


def main() -> int:
    load_dotenv()
    token = (os.environ.get('SUPABASE_ACCESS_TOKEN') or '').strip()
    if not token:
        print(
            'Missing SUPABASE_ACCESS_TOKEN.\n'
            '1) Open https://supabase.com/dashboard/account/tokens\n'
            '2) Create a token with database write access\n'
            '3) In PowerShell:  $env:SUPABASE_ACCESS_TOKEN = "sbp_..."\n'
            '4) Re-run: python scripts/rotate_secrets.py',
            file=sys.stderr,
        )
        return 2

    new_db_password = gen_password(48)
    new_jwt = gen_jwt(48)
    old_url = (
        os.environ.get('DATABASE_URL')
        or os.environ.get('POSTGRES_URL')
        or ''
    ).strip()
    new_url = rewrite_database_url(old_url, new_db_password)

    print('Updating Supabase database password…')
    status, body = supabase_update_password(token, new_db_password)
    print(f'Supabase OK ({status}): {body[:200]}')

    print('Updating local .env files…')
    updates = {
        'DATABASE_URL': new_url,
        'FOLIO_JWT_SECRET': new_jwt,
    }
    for path in ENV_FILES:
        if path.exists() or path == ENV_FILES[0]:
            patch_env_file(path, updates)
            print(f'  wrote {path.name}')

    print('Updating Vercel env (production/preview/development)…')
    try:
        vercel_env_set('DATABASE_URL', new_url)
        vercel_env_set('FOLIO_JWT_SECRET', new_jwt)
    except Exception as err:
        print(f'Vercel env update failed: {err}', file=sys.stderr)
        print('Set DATABASE_URL and FOLIO_JWT_SECRET manually in Vercel → Project → Settings → Environment Variables.')
        # Still write secrets to a local one-time file for the user (gitignored)
        secret_out = ROOT / 'backups' / '_rotate-once.txt'
        secret_out.parent.mkdir(parents=True, exist_ok=True)
        secret_out.write_text(
            'ONE-TIME — paste into Vercel then DELETE this file\n'
            f'DATABASE_URL={new_url}\n'
            f'FOLIO_JWT_SECRET={new_jwt}\n',
            encoding='utf-8',
        )
        print(f'Secrets saved temporarily to {secret_out} — delete after pasting into Vercel.')
        return 1

    print('Redeploying production so new secrets apply…')
    deploy = run_npx(['vercel', 'deploy', '--prod', '--non-interactive', '--yes'])
    if deploy.returncode != 0:
        print(deploy.stderr or deploy.stdout, file=sys.stderr)
        print('Secrets updated but deploy failed — run: npx vercel deploy --prod --yes')
        return 1

    print('DONE. All users must sign in again (JWT secret rotated).')
    print('Delete any chat logs that contained old secrets.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
