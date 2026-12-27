"""Replace client-facing str(e) leaks with generic messages."""
from pathlib import Path

path = Path(__file__).resolve().parent.parent / 'application' / 'app.py'
text = path.read_text(encoding='utf-8')

needle = 'def require_user(event, cors_headers, body=None, params=None):'
helper = '''def client_error(status, message, cors_headers):
    return {
        'statusCode': status,
        'body': json.dumps({'error': message}),
        'headers': cors_headers,
    }


''' + needle
if 'def client_error(' not in text:
    if needle not in text:
        raise SystemExit('anchor missing')
    text = text.replace(needle, helper, 1)

replacements = [
    ("json.dumps({'error': f'Missing key: {str(e)}'})", "json.dumps({'error': 'Invalid request'})"),
    ("json.dumps({'error': str(e)})", "json.dumps({'error': 'Something went wrong'})"),
    ("json.dumps({'error': str(err)})", "json.dumps({'error': 'Something went wrong'})"),
]
for old, new in replacements:
    text = text.replace(old, new)

path.write_text(text, encoding='utf-8')
print('ok', text.count("json.dumps({'error': 'Something went wrong'})"))
