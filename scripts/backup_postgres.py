"""Logical offsite backup for Folio.

Works without installing pg_dump (uses Python + DATABASE_URL / .env).
If pg_dump is available, also writes a .sql dump.

Usage (PowerShell):
  python scripts/backup_postgres.py

Writes under backups/ (gitignored). Copy the newest folder to Drive/OneDrive weekly.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, urlunparse

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / 'backups'
TABLES = ('users', 'contacts', 'card_images', 'referrals')


def load_dotenv():
    for name in ('.env', '.env.local'):
        path = ROOT / name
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


def postgres_url() -> str:
    load_dotenv()
    for name in (
        'DATABASE_URL',
        'POSTGRES_URL',
        'POSTGRES_URL_NON_POOLING',
        'DATABASE_URL_UNPOOLED',
    ):
        value = (os.environ.get(name) or '').strip()
        if value:
            if value.startswith('postgres://'):
                value = 'postgresql://' + value[len('postgres://'):]
            if 'sslmode=' not in value:
                value += ('&' if '?' in value else '?') + 'sslmode=require'
            return value
    return ''


def prefer_direct(url: str) -> str:
    """Pooler :6543 can refuse dumps; prefer direct :5432 when host is pooler."""
    try:
        parts = urlparse(url)
        host = (parts.hostname or '').lower()
        if 'pooler.supabase' in host and parts.port == 6543:
            netloc = parts.netloc.replace(':6543', ':5432')
            return urlunparse(parts._replace(netloc=netloc))
    except Exception:
        pass
    return url


def _serialize_row(row: dict) -> dict:
    out = {}
    for key, value in row.items():
        if hasattr(value, 'isoformat'):
            out[key] = value.isoformat()
        elif isinstance(value, (bytes, memoryview)):
            import base64
            out[key] = {
                '__bytes_b64__': True,
                'data': base64.b64encode(bytes(value)).decode('ascii'),
            }
        else:
            out[key] = value
    return out


def dump_with_psycopg(url: str, dest: Path) -> Path:
    try:
        import psycopg
        from psycopg.rows import dict_row
    except ImportError as err:
        raise RuntimeError('Install psycopg: pip install "psycopg[binary]"') from err

    payload = {
        'exportedAt': datetime.now(timezone.utc).isoformat(),
        'tables': {},
        'note': 'Folio logical backup. Keep off this PC (Drive/OneDrive).',
    }
    with psycopg.connect(url, row_factory=dict_row, prepare_threshold=None) as conn:
        for table in TABLES:
            rows = conn.execute(f'SELECT * FROM {table}').fetchall()
            payload['tables'][table] = [_serialize_row(dict(row)) for row in rows]

    out = dest / 'folio-data.json'
    out.write_text(json.dumps(payload, indent=2), encoding='utf-8')
    return out


def dump_with_pg_dump(url: str, dest: Path) -> Path | None:
    out = dest / 'folio-schema-data.sql'
    cmd = [
        'pg_dump',
        '--no-owner',
        '--no-acl',
        '--format=plain',
        f'--dbname={url}',
        f'--file={out}',
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, text=True)
        return out
    except FileNotFoundError:
        return None
    except subprocess.CalledProcessError as err:
        print(f'pg_dump skipped: {(err.stderr or err.stdout or str(err))[:300]}', file=sys.stderr)
        return None


def write_readme(dest: Path, files: list[Path]):
    lines = [
        '# Folio backup',
        '',
        f'Created (UTC): {datetime.now(timezone.utc).isoformat()}',
        '',
        '## What to do',
        '1. Copy this whole folder to Google Drive / OneDrive / an external disk.',
        '2. Keep at least the last 14 daily backups off this PC.',
        '3. Do not commit backups/ to git.',
        '',
        '## Restore (emergency)',
        '- JSON: ask Folio maintainer / re-import with a restore script.',
        '- SQL (if present): `psql "$DATABASE_URL" -f folio-schema-data.sql`',
        '',
        '## Files',
    ]
    for path in files:
        lines.append(f'- `{path.name}` ({path.stat().st_size} bytes)')
    (dest / 'README.txt').write_text('\n'.join(lines) + '\n', encoding='utf-8')


def main() -> int:
    url = postgres_url()
    if not url:
        print('Set DATABASE_URL (or put it in .env)', file=sys.stderr)
        return 1

    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    dest = OUT_DIR / f'folio-{stamp}'
    dest.mkdir(parents=True, exist_ok=True)

    print(f'Backing up to {dest} …')
    try:
        json_path = dump_with_psycopg(prefer_direct(url), dest)
    except Exception:
        # Fall back to original pooler URL if direct fails
        json_path = dump_with_psycopg(url, dest)

    files = [json_path]
    sql_path = dump_with_pg_dump(prefer_direct(url), dest) or dump_with_pg_dump(url, dest)
    if sql_path:
        files.append(sql_path)
        print('Also wrote pg_dump SQL.')
    else:
        print('pg_dump not available — JSON backup is enough. Optional: install PostgreSQL client tools later.')

    write_readme(dest, files)
    total = sum(p.stat().st_size for p in files)
    print(f'OK — {len(files)} file(s), {total} bytes.')
    print('NEXT: copy this folder to Drive/OneDrive, then delete local copies older than 14 days.')
    print(str(dest))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
