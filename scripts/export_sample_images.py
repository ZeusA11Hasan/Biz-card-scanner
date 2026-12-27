import os
from pathlib import Path

import psycopg
from psycopg.rows import dict_row

root = Path(__file__).resolve().parent.parent
for line in (root / '.env').read_text(encoding='utf-8').splitlines():
    if line.startswith('DATABASE_URL='):
        os.environ['DATABASE_URL'] = line.split('=', 1)[1].strip().strip('"').strip("'")
        break

url = os.environ['DATABASE_URL']
if 'sslmode=' not in url:
    url += ('&' if '?' in url else '?') + 'sslmode=require'

out_dir = root / 'backups'
with psycopg.connect(url, row_factory=dict_row) as conn:
    rows = conn.execute(
        'SELECT side, octet_length(bytes) AS bytes, bytes FROM card_images ORDER BY octet_length(bytes) DESC'
    ).fetchall()

for row in rows:
    path = out_dir / f'sample-{row["side"]}-{row["bytes"]}.jpg'
    path.write_bytes(bytes(row['bytes']))
    print(f'{path.name}: {row["bytes"] / 1024:.1f} KB')
