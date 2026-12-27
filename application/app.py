import json
import os
import re
import uuid
import base64
import logging
import urllib.error
import urllib.request
from pathlib import Path
from openai import OpenAI
from datetime import datetime, timezone

try:
    import boto3
except ImportError:
    boto3 = None

from auth import auth_enabled, handle_auth, identity_from_event, google_client_id, is_admin_user
from security import client_ip, cors_headers_for, rate_limit, rate_limit_response
from store import get_store, storage_kind

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger()


def load_local_env():
    root = Path(__file__).resolve().parent.parent
    for name in ('.env', '.env.local'):
        env_path = root / name
        if not env_path.is_file():
            continue
        try:
            for raw in env_path.read_text(encoding='utf-8').splitlines():
                line = raw.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, value = line.split('=', 1)
                key = key.strip()
                value = value.strip().strip('"').strip("'")
                if not key or not value:
                    continue
                os.environ.setdefault(key, value)
                os.environ.setdefault(key.upper(), value)
        except Exception as err:
            logger.warning('Could not load %s: %s', name, err)


def env_any(*names):
    for name in names:
        value = (os.environ.get(name) or '').strip()
        if value and value != 'missing':
            return value
    return ''


load_local_env()

DYNAMODB_TABLE_NAME = os.environ.get('DYNAMODB_TABLE_NAME')
BACKEND_BUCKET_NAME = os.environ.get('BACKEND_BUCKET_NAME')
REGION = os.environ.get('AWS_REGION') or os.environ.get('REGION') or 'ap-southeast-1'
USE_AWS = bool(boto3 and DYNAMODB_TABLE_NAME)

# Set OpenAI API key for DeepSeek
client = OpenAI(
    api_key=os.environ.get('DEEPSEEK_API_KEY') or 'missing',
    base_url=os.environ.get('DEEPSEEK_BASE_URL', 'https://api.deepseek.com'),
)

openrouter_client = None
if env_any('OPENROUTER_API_KEY', 'openrouter_api_key'):
    openrouter_client = OpenAI(
        api_key=env_any('OPENROUTER_API_KEY', 'openrouter_api_key'),
        base_url=os.environ.get('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1'),
        default_headers={
            'HTTP-Referer': os.environ.get(
                'OPENROUTER_SITE_URL',
                'https://folio-althafhasan03-2812s-projects.vercel.app',
            ),
            'X-Title': 'Folio',
        },
    )

textract = None
s3_client = None


class _LazyStore:
    """Resolve the durable store on first use so cold starts can report health."""

    def __getattr__(self, name):
        return getattr(get_store(), name)


table = _LazyStore()

if USE_AWS:
    dynamodb = boto3.resource('dynamodb', region_name=REGION)
    textract = boto3.client('textract', region_name=REGION)
    s3_client = boto3.client('s3', region_name=REGION)

    class DynamoTable:
        def __init__(self, inner):
            self.inner = inner

        def get_item(self, user_id, card_id):
            response = self.inner.get_item(Key={'userId': user_id, 'cardId': card_id})
            return response.get('Item')

        def put_item(self, item):
            self.inner.put_item(Item=item)

        def delete_item(self, user_id, card_id):
            self.inner.delete_item(Key={'userId': user_id, 'cardId': card_id})

        def query_by_user(self, user_id):
            response = self.inner.query(
                KeyConditionExpression=boto3.dynamodb.conditions.Key('userId').eq(user_id)
            )
            return response.get('Items', [])

    table = DynamoTable(dynamodb.Table(DYNAMODB_TABLE_NAME))

PROFILE_CARD_ID = '__PROFILE__'
SLUG_ALIAS_CARD_ID = 'ALIAS'
MAX_AVATAR_CHARS = 280000

PROFILE_FIELDS = (
    'name', 'title', 'company', 'email', 'phone', 'website', 'linkedin',
    'twitter', 'instagram', 'github', 'address', 'bio', 'avatar', 'theme',
    'accent', 'layout', 'slug', 'qrMode'
)


def is_profile_record(item):
    if not item:
        return False
    return item.get('cardId') == PROFILE_CARD_ID or item.get('kind') in ('profile', 'slug-alias')


def sanitize_slug(value):
    raw = (value or '').strip().lower().replace(' ', '-')
    slug = re.sub(r'[^a-z0-9-]', '', raw)
    slug = re.sub(r'-{2,}', '-', slug).strip('-')
    return slug[:40]


def parse_json_body(event):
    body = event.get('body') or '{}'
    if event.get('isBase64Encoded'):
        body = base64.b64decode(body).decode('utf-8')
    return json.loads(body)


def vcard_escape(value):
    if value is None:
        return ''
    return (
        str(value)
        .replace('\\', '\\\\')
        .replace('\r\n', '\\n')
        .replace('\n', '\\n')
        .replace('\r', '\\n')
        .replace(';', '\\;')
        .replace(',', '\\,')
    )


def split_person_name(full_name):
    parts = [p for p in (full_name or '').strip().split() if p]
    if not parts:
        return '', ''
    if len(parts) == 1:
        return parts[0], ''
    return ' '.join(parts[:-1]), parts[-1]


def fold_vcard_line(line):
    if len(line) <= 75:
        return line
    chunks = [line[:75]]
    rest = line[75:]
    while rest:
        chunks.append(' ' + rest[:74])
        rest = rest[74:]
    return '\r\n'.join(chunks)


def normalize_url(url):
    value = (url or '').strip()
    if not value:
        return ''
    if value.startswith(('http://', 'https://', 'mailto:', 'tel:')):
        return value
    return f'https://{value}'


def build_vcard(data, version='3.0'):
    """Build a vCard 3.0 or 4.0 document (CRLF, RFC 2426 / 6350)."""
    version = '4.0' if str(version) == '4.0' else '3.0'
    name = (data.get('name') or '').strip()
    first, last = split_person_name(name)
    email = (data.get('email') or '').strip()
    phone = (data.get('phone') or '').strip()
    company = (data.get('company') or '').strip()
    title = (data.get('title') or '').strip()
    website = normalize_url(data.get('website'))
    address = (data.get('address') or '').strip()
    bio = (data.get('bio') or data.get('notes') or '').strip()
    avatar = (data.get('avatar') or data.get('avatarUrl') or '').strip()
    profile_url = (data.get('profileUrl') or '').strip()

    lines = ['BEGIN:VCARD', f'VERSION:{version}']
    if name:
        lines.append(f'N:{vcard_escape(last)};{vcard_escape(first)};;;')
        lines.append(f'FN:{vcard_escape(name)}')
    if company:
        lines.append(f'ORG:{vcard_escape(company)}')
    if title:
        lines.append(f'TITLE:{vcard_escape(title)}')
    if email:
        lines.append(f'EMAIL;TYPE=WORK:{vcard_escape(email)}' if version == '3.0' else f'EMAIL;TYPE=work:{email}')
    phones = [part.strip() for part in re.split(r'[/|,;]+', phone) if part.strip()] if phone else []
    for index, number in enumerate(phones):
        tel_type = 'CELL,VOICE' if index == 0 else 'VOICE'
        if version == '3.0':
            lines.append(f'TEL;TYPE={tel_type}:{vcard_escape(number)}')
        else:
            lines.append(f'TEL;TYPE={"cell,voice" if index == 0 else "voice"}:{number}')
    if address:
        lines.append(f'ADR;TYPE=WORK:;;{vcard_escape(address)};;;' if version == '3.0' else f'ADR;TYPE=work:;;{vcard_escape(address)};;;')
    if website:
        lines.append(f'URL:{vcard_escape(website)}')
    if profile_url:
        lines.append(f'URL:{vcard_escape(profile_url)}')

    socials = (
        ('linkedin', data.get('linkedin')),
        ('twitter', data.get('twitter')),
        ('instagram', data.get('instagram')),
        ('github', data.get('github')),
    )
    for label, raw in socials:
        href = normalize_url(raw)
        if href:
            lines.append(f'URL;TYPE={label}:{vcard_escape(href)}')

    if avatar.startswith('http://') or avatar.startswith('https://'):
        lines.append(f'PHOTO;VALUE=URI:{avatar}')
    if bio:
        lines.append(f'NOTE:{vcard_escape(bio)}')
    lines.append(f'REV:{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")}')
    lines.append('END:VCARD')
    return '\r\n'.join(fold_vcard_line(line) for line in lines)


def vcard_filename(data):
    name = re.sub(r'[^\w.-]+', '_', (data.get('name') or 'contact').strip()) or 'contact'
    return f'{name}.vcf'


def vcard_response(data, cors_headers, version='3.0'):
    content = build_vcard(data, version=version)
    filename = vcard_filename(data)
    return {
        'statusCode': 200,
        'headers': {
            **cors_headers,
            'Content-Type': 'text/vcard; charset=utf-8',
            # inline so mobile browsers open the native Add Contact sheet
            'Content-Disposition': f'inline; filename="{filename}"',
        },
        'body': content
    }


def public_profile_payload(item):
    payload = {key: item.get(key, '') for key in PROFILE_FIELDS}
    payload['cardId'] = PROFILE_CARD_ID
    payload['kind'] = 'profile'
    return payload


def lookup_profile(slug_or_user):
    slug = (slug_or_user or '').strip()
    if not slug:
        return None
    direct = table.get_item(slug, PROFILE_CARD_ID)
    if direct:
        return direct
    alias = table.get_item(f'slug:{sanitize_slug(slug)}', SLUG_ALIAS_CARD_ID)
    if not alias:
        return None
    owner_id = alias.get('ownerUserId')
    if not owner_id:
        return None
    return table.get_item(owner_id, PROFILE_CARD_ID)


def lambda_handler(event, context):
    """Main Lambda handler function."""
    http_method = event['httpMethod']
    path = event['path']
    logger.info(f"Handling request: {http_method} {path}")
    
    cors_headers = cors_headers_for(event)

    if http_method == 'OPTIONS':
        return {
            'statusCode': 200,
            'body': json.dumps({'message': 'CORS preflight'}),
            'headers': cors_headers,
        }

    if path.startswith('/auth/'):
        return handle_auth(event, path, http_method, cors_headers)
    if path.startswith('/admin'):
        return handle_admin(event, path, http_method, cors_headers)
    if path == '/scan' and http_method == 'POST':
        ok, retry = rate_limit(f'scan:{client_ip(event)}', limit=30, window_sec=3600)
        if not ok:
            return rate_limit_response(cors_headers, retry)
        return scan_business_card(event, context, cors_headers)
    elif path == '/network' and http_method == 'GET':
        return get_network_analysis(event, cors_headers)
    elif path == '/contacts' and http_method == 'GET':
        return get_contacts(event, cors_headers)
    elif path == '/contacts' and http_method == 'DELETE':
        return delete_all_contacts(event, cors_headers)
    elif path.startswith('/contacts/') and http_method == 'DELETE':
        return delete_contact(event, cors_headers)
    elif path.startswith('/contacts/') and http_method == 'PUT':
        return update_contact(event, cors_headers)
    elif path.startswith('/images/') and http_method == 'GET':
        return get_image(event, cors_headers)
    elif path == '/vcard' and http_method == 'POST':
        return generate_vcard_from_body(event, cors_headers)
    elif path.startswith('/vcard/profile/') and http_method == 'GET':
        return get_profile_vcard(event, cors_headers)
    elif path.startswith('/vcard/') and http_method == 'GET':
        return get_vcard(event, cors_headers)
    elif path == '/profile' and http_method == 'GET':
        return get_own_profile(event, cors_headers)
    elif path == '/profile' and http_method == 'PUT':
        return save_profile(event, cors_headers)
    elif path.startswith('/profile/') and http_method == 'GET':
        return get_public_profile(event, cors_headers)
    elif path == '/categorize' and http_method == 'POST':
        return categorize_network(event, cors_headers)
    elif path == '/chat' and http_method == 'POST':
        ok, retry = rate_limit(f'chat:{client_ip(event)}', limit=60, window_sec=3600)
        if not ok:
            return rate_limit_response(cors_headers, retry)
        return handle_chat_message(event, cors_headers)
    elif path == '/referrals' and http_method == 'GET':
        return list_referrals(event, cors_headers)
    elif path == '/referrals' and http_method == 'POST':
        ok, retry = rate_limit(f'referral-create:{client_ip(event)}', limit=40, window_sec=3600)
        if not ok:
            return rate_limit_response(cors_headers, retry)
        return create_referral(event, cors_headers)
    elif path.startswith('/referrals/') and path.endswith('/claim') and http_method == 'POST':
        ok, retry = rate_limit(f'referral-claim:{client_ip(event)}', limit=30, window_sec=3600)
        if not ok:
            return rate_limit_response(cors_headers, retry)
        return claim_referral(event, cors_headers)
    elif path.startswith('/referrals/') and http_method == 'GET':
        ok, retry = rate_limit(f'referral-get:{client_ip(event)}', limit=120, window_sec=3600)
        if not ok:
            return rate_limit_response(cors_headers, retry)
        return get_referral_public(event, cors_headers)
    elif path.startswith('/referrals/') and http_method == 'PUT':
        return update_referral_status(event, cors_headers)
    elif path in ('/health', '/api/health') and http_method == 'GET':
        return {
            'statusCode': 200,
            'body': json.dumps({
                'ok': True,
                'service': 'folio',
                'vision': bool(env_any('OPENROUTER_API_KEY', 'openrouter_api_key', 'GEMINI_API_KEY')),
                'parser': bool(env_any('OPENROUTER_API_KEY', 'openrouter_api_key', 'DEEPSEEK_API_KEY')),
                'db': storage_kind(),
                'images': 'postgres' if storage_kind() == 'postgres' else ('s3' if (s3_client and BACKEND_BUCKET_NAME) else 'store'),
                'auth': auth_enabled(),
                'google': bool(google_client_id()),
            }),
            'headers': cors_headers
        }
    elif http_method == 'OPTIONS':
        return {
            'statusCode': 200,
            'headers': cors_headers,
            'body': json.dumps({'message': 'CORS preflight'})
        }
    else:
        return {
            'statusCode': 404,
            'body': json.dumps({'error': 'Not Found'}),
            'headers': cors_headers
        }

def client_error(status, message, cors_headers):
    return {
        'statusCode': status,
        'body': json.dumps({'error': message}),
        'headers': cors_headers,
    }


def require_user(event, cors_headers, body=None, params=None):
    user_id, err = identity_from_event(event, body=body, params=params)
    if err:
        return None, {
            'statusCode': 401,
            'body': json.dumps({'error': err}),
            'headers': cors_headers,
        }
    return user_id, None


def require_admin(event, cors_headers, body=None, params=None):
    user_id, auth_error = require_user(event, cors_headers, body=body, params=params)
    if auth_error:
        return None, None, auth_error
    user = table.get_user_by_id(user_id)
    if not user or not is_admin_user(user):
        return None, None, {
            'statusCode': 403,
            'body': json.dumps({'error': 'Admin access required'}),
            'headers': cors_headers,
        }
    return user_id, user, None


def _admin_tags(value):
    if isinstance(value, list):
        return [str(tag).strip() for tag in value if str(tag).strip()]
    if isinstance(value, str):
        return [part.strip() for part in value.split(',') if part.strip()]
    return []


def admin_contact_payload(item, owner=None):
    source = item or {}
    owner = owner or {}
    user_id = source.get('userId') or ''
    card_id = source.get('cardId') or ''
    has_image = bool(source.get('imageUrl') or source.get('hasImage') or source.get('frontImage'))
    has_back = bool(source.get('backImageUrl') or source.get('hasBackImage') or source.get('backImage'))
    return {
        'userId': user_id,
        'cardId': card_id,
        'ownerUsername': owner.get('username') or source.get('ownerUsername') or '',
        'ownerEmail': owner.get('email') or source.get('ownerEmail') or '',
        'name': source.get('name') or '',
        'title': source.get('title') or source.get('jobTitle') or '',
        'company': source.get('company') or '',
        'department': source.get('department') or '',
        'phone': source.get('phone') or '',
        'email': source.get('email') or '',
        'website': source.get('website') or '',
        'address': source.get('address') or '',
        'industry': source.get('industry') or '',
        'specialty': source.get('specialty') or '',
        'notes': source.get('notes') or '',
        'tags': _admin_tags(source.get('tags')),
        'followUpDate': source.get('followUpDate') or '',
        'dateAdded': source.get('dateAdded') or '',
        'hasImage': has_image,
        'hasBackImage': has_back,
    }


def _admin_owner_index():
    owners = {}
    for user in table.admin_list_users():
        owners[user.get('id')] = user
    return owners


def _admin_contacts_payload(user_id=None):
    owners = _admin_owner_index()
    return [
        admin_contact_payload(item, owners.get(item.get('userId')))
        for item in table.admin_list_contacts(user_id)
    ]


def admin_contact_image(event, cors_headers, owner_id, card_id):
    params = event.get('queryStringParameters') or {}
    side = (params.get('side') or 'front').lower()
    if side not in ('front', 'back'):
        side = 'front'
    if not owner_id or not card_id:
        return client_error(400, 'Contact image is required', cors_headers)
    stored = table.get_card_image(owner_id, card_id, side) if hasattr(table, 'get_card_image') else None
    if not stored or not stored.get('bytes'):
        return client_error(404, 'Image not found', cors_headers)
    return {
        'statusCode': 200,
        'headers': {
            **cors_headers,
            'Content-Type': stored.get('content_type') or 'image/jpeg',
            'Cache-Control': 'private, max-age=3600',
        },
        'body': base64.b64encode(stored['bytes']).decode('ascii'),
        'isBase64Encoded': True,
    }


def handle_admin(event, path, http_method, cors_headers):
    if http_method != 'GET':
        return client_error(405, 'Method not allowed', cors_headers)

    ok, retry = rate_limit(f'admin:{client_ip(event)}', limit=120, window_sec=3600)
    if not ok:
        return rate_limit_response(cors_headers, retry)

    user_id, _admin_user, auth_error = require_admin(event, cors_headers)
    if auth_error:
        return auth_error

    try:
        if path in ('/admin/stats', '/admin/stats/'):
            return {
                'statusCode': 200,
                'body': json.dumps({'stats': table.admin_stats()}),
                'headers': cors_headers,
            }
        if path in ('/admin/users', '/admin/users/'):
            return {
                'statusCode': 200,
                'body': json.dumps({'users': table.admin_list_users()}),
                'headers': cors_headers,
            }
        if path in ('/admin/network', '/admin/network/'):
            return {
                'statusCode': 200,
                'body': json.dumps({'network': table.admin_network_rollup()}),
                'headers': cors_headers,
            }
        if path in ('/admin/contacts', '/admin/contacts/'):
            return {
                'statusCode': 200,
                'body': json.dumps({'contacts': _admin_contacts_payload()}),
                'headers': cors_headers,
            }
        if path in ('/admin/referrals', '/admin/referrals/'):
            rows = table.admin_list_referrals()
            return {
                'statusCode': 200,
                'body': json.dumps({
                    'referrals': [public_referral_payload(item, reveal_contact=True) for item in rows],
                }),
                'headers': cors_headers,
            }

        parts = [part for part in path.strip('/').split('/') if part]
        # /admin/images/{userId}/{cardId}
        if len(parts) == 4 and parts[0] == 'admin' and parts[1] == 'images':
            return admin_contact_image(event, cors_headers, parts[2], parts[3])
        # /admin/users/{userId}/contacts|referrals
        if len(parts) == 4 and parts[0] == 'admin' and parts[1] == 'users':
            target_id = parts[2]
            action = parts[3]
            if action == 'contacts':
                return {
                    'statusCode': 200,
                    'body': json.dumps({
                        'userId': target_id,
                        'contacts': _admin_contacts_payload(target_id),
                    }),
                    'headers': cors_headers,
                }
            if action == 'referrals':
                rows = table.admin_list_referrals(target_id)
                return {
                    'statusCode': 200,
                    'body': json.dumps({
                        'userId': target_id,
                        'referrals': [
                            public_referral_payload(item, reveal_contact=True) for item in rows
                        ],
                    }),
                    'headers': cors_headers,
                }
        return client_error(404, 'Not Found', cors_headers)
    except Exception as err:
        logger.error('Admin handler failed: %s', err)
        return client_error(500, 'Something went wrong', cors_headers)


def persist_scanned_contact(image_bytes_list, raw_texts, user_id):
    sides = [img for img in image_bytes_list if img]
    if not sides:
        raise KeyError("No images provided")
    client_parts = []
    for index, _image in enumerate(sides):
        label = 'FRONT' if index == 0 else 'BACK'
        text = raw_texts[index] if index < len(raw_texts) else ''
        if len(sides) > 1:
            client_parts.append(f'{label}\n{text}'.strip())
        elif text:
            client_parts.append(text)
    client_text = '\n\n'.join(client_parts)

    extra = sides[1:] if len(sides) > 1 else None
    vision_data, raw_text = extract_card_text_sources(sides[0], client_text, extra)
    if len(sides) > 1 and raw_text and 'FRONT' not in raw_text.upper():
        raw_text = 'FRONT AND BACK OF THE SAME BUSINESS CARD:\n' + raw_text

    parsed = parse_with_deepseek(raw_text)
    card_data = merge_card_dicts(vision_data, parsed, parse_card_text_locally(raw_text))
    if not card_data_filled(card_data) and not (raw_text or '').strip():
        card_data['notes'] = 'Could not read text automatically. Please edit this contact.'

    card_id = str(uuid.uuid4())
    card_data['userId'] = user_id
    card_data['cardId'] = card_id
    card_data['dateAdded'] = datetime.now().isoformat()
    card_data['sides'] = len(sides)
    card_data['imageUrl'] = upload_image_to_s3(sides[0], card_id, user_id, 'front')
    if len(sides) > 1:
        card_data['backImageUrl'] = upload_image_to_s3(sides[1], card_id, user_id, 'back')
    card_data.setdefault('notes', '')
    card_data.setdefault('tags', [])
    card_data.setdefault('followUpDate', '')
    table.put_item(card_data)
    return public_scan_card(card_data)


def scan_business_card(event, context, cors_headers):
    try:
        body = json.loads(event['body'])
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error
        images = body.get('images', [])
        raw_texts = body.get('rawTexts') or body.get('raw_texts') or []
        two_sided = bool(body.get('twoSided') or body.get('two_sided'))

        if not images:
            image_base64 = body.get('image')
            if not image_base64:
                raise KeyError("No images provided")
            images = [image_base64]
        if not raw_texts and body.get('rawText'):
            raw_texts = [body.get('rawText')]

        decoded = [decode_image_payload(image) for image in images]
        if two_sided:
            groups = [list(zip(decoded[:2], (raw_texts + ['', ''])[:2]))]
        else:
            groups = [[(image, raw_texts[index] if index < len(raw_texts) else '')] for index, image in enumerate(decoded)]

        results = []
        for group in groups:
            side_images = [item[0] for item in group]
            side_texts = [item[1] for item in group]
            results.append(persist_scanned_contact(side_images, side_texts, user_id))

        return {
            'statusCode': 200,
            'body': json.dumps({'contacts': results}),
            'headers': cors_headers
        }
    except KeyError as e:
        logger.error(f"KeyError: {str(e)}")
        return {
            'statusCode': 400,
            'body': json.dumps({'error': 'Invalid request'}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Unexpected error: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def extract_raw_text(textract_response):
    text_blocks = [block['Text'] for block in textract_response['Blocks'] if block['BlockType'] == 'LINE']
    return '\n'.join(text_blocks)


INDUSTRY_CHOICES = (
    'Technology', 'Healthcare', 'Finance', 'Manufacturing', 'Retail', 'Education',
    'Government', 'Non-Profit', 'Media', 'Transportation', 'Energy', 'Agriculture',
    'Construction', 'Electrical', 'Plumbing', 'HVAC', 'Architecture & Design',
    'Hospitality', 'Legal', 'Consulting', 'Real Estate', 'Telecommunications',
    'Automotive', 'Other',
)
INDUSTRY_OPTIONS = ', '.join(INDUSTRY_CHOICES)
INDUSTRY_RULES = (
    ('Electrical', r'electric|electrician|switchgear|wiring|voltage|power system|\bcontrols?\b|\bplc\b|scada'),
    ('Plumbing', r'plumb|sanitary|drainage'),
    ('HVAC', r'hvac|air[\s-]?condition|ventilation|chiller|refrigerat'),
    ('Architecture & Design', r'architect|interior'),
    ('Construction', r'construct|builder|contractor|civil|concrete|mason|infrastructure|\bmep\b|site engineer'),
    ('Real Estate', r'real estate|realtor|property'),
    ('Healthcare', r'health|hospital|clinic|pharma|medical|doctor|dental'),
    ('Finance', r'bank|financ|invest|insurance|capital|accountan'),
    ('Legal', r'\blaw\b|legal|attorney|advocate'),
    ('Education', r'school|university|college|education|academy'),
    ('Technology', r'software|technolog|developer|\bit\b|saas|digital|cyber|data'),
    ('Energy', r'\benergy\b|solar|renewable|utility|\boil\b|\bgas\b'),
    ('Telecommunications', r'telecom|wireless|broadband'),
    ('Transportation', r'logistic|transport|shipping|freight|airline|supply chain'),
    ('Hospitality', r'hotel|hospitality|restaurant|tourism'),
    ('Retail', r'retail|\bstore\b|ecommerce|\bshop\b'),
    ('Manufacturing', r'manufactur|factory|industrial'),
    ('Media', r'\bmedia\b|marketing|advertis|publish'),
    ('Agriculture', r'agri|farm|crop'),
    ('Automotive', r'automotive|vehicle|\bmotor\b'),
    ('Consulting', r'consult'),
    ('Government', r'government|municipal|ministry'),
    ('Non-Profit', r'non-?profit|foundation|\bngo\b'),
)
ROLE_RULES = (
    ('Leadership', r'\b(ceo|cto|cfo|coo|founder|owner|partner|president|director|principal|proprietor)\b'),
    ('Management', r'\b(manager|head|supervisor)\b'),
    ('Sales', r'\b(sales|business development|account executive)\b'),
    ('Design', r'\b(design|creative|architect)\b'),
    ('Engineering', r'\b(engineer|developer)\b'),
    ('Field work', r'\b(technician|installer|operator|foreman|electrician|plumber)\b'),
    ('Advisory', r'\b(consult|advisor|analyst)\b'),
    ('Administration', r'\b(admin|assistant|coordinator|receptionist)\b'),
    ('Operations', r'\b(operation|procurement|project|logistics)\b'),
)
SPECIALTY_RULES = (
    ('Controls', r'control|automation|\bplc\b|scada'),
    ('Installation', r'install|wiring|commission'),
    ('Maintenance', r'maintenance|repair|\bservice\b'),
    ('Civil works', r'civil|structural|concrete'),
    ('Project management', r'project manager|project management'),
    ('Site operations', r'\bsite\b|foreman'),
    ('Interior', r'interior'),
    ('Software', r'software|developer|\bsaas\b'),
    ('Sales', r'\bsales\b|business development'),
    ('Design', r'\bdesign\b'),
)
EMAIL_RE = re.compile(r'[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}', re.I)
URL_RE = re.compile(r'(https?://[^\s]+|www\.[^\s]+)', re.I)
PHONE_RE = re.compile(r'(?:\+|00)?\d[\d \t().\-/]{6,}\d')
CARD_FIELD_KEYS = (
    'name', 'company', 'department', 'title', 'email', 'phone', 'address', 'website', 'industry', 'specialty'
)
SIDE_LABEL_PREFIX_RE = re.compile(
    r'^(?:FRONT|BACK)(?:\s+AND\s+BACK)?(?:\s+OF\s+THE\s+SAME\s+BUSINESS\s+CARD)?\s*[:\-–—]?\s*',
    re.I,
)
SIDE_LABEL_ONLY_RE = re.compile(
    r'^(?:FRONT|BACK|FRONT\s+AND\s+BACK(?:\s+OF\s+THE\s+SAME\s+BUSINESS\s+CARD)?)\s*[:\-–—]?\s*$',
    re.I,
)
TEXT_FIELDS_WITH_SIDE_LABELS = ('name', 'company', 'department', 'title')


MARKUP_LINE_RE = re.compile(
    r'^(?:`{3,}.*|[\{\}\[\]]+|"(?:name|company|department|title|email|phone|address|website|industry|rawText)"\s*:.*)$',
    re.I,
)
RETIRED_OPENROUTER_MODELS = {
    'google/gemini-2.0-flash-001',
    'google/gemini-2.0-flash',
}


def looks_like_markup(value):
    """True for markdown fences and JSON syntax that must not become a contact field."""
    text = re.sub(r'\s+', ' ', str(value or '')).strip(' -:|')
    if not text:
        return False
    lowered = text.lower()
    if text.startswith('```') or lowered in ('json', '```json'):
        return True
    if text[0] in '{[' or (text.startswith('"') and ':' in text):
        return True
    return bool(MARKUP_LINE_RE.match(text))


def strip_side_label_prefix(value):
    """Remove OCR FRONT/BACK labels that leak into contact name/company fields."""
    text = re.sub(r'\s+', ' ', str(value or '')).strip(' -:|')
    if not text or looks_like_markup(text):
        return ''
    if SIDE_LABEL_ONLY_RE.match(text):
        return ''
    cleaned = SIDE_LABEL_PREFIX_RE.sub('', text).strip(' -:|')
    if looks_like_markup(cleaned):
        return ''
    return cleaned or ''


def openrouter_models(env_name, default, extras):
    """Preferred model first, then working fallbacks. Skip models OpenRouter no longer serves."""
    preferred = (os.environ.get(env_name) or '').strip()
    seen = []
    for model in (preferred, default, *extras):
        model = (model or '').strip()
        if not model or model in seen or model in RETIRED_OPENROUTER_MODELS:
            continue
        seen.append(model)
    return seen or [default]


def openrouter_text_models():
    return openrouter_models(
        'OPENROUTER_TEXT_MODEL',
        'google/gemini-2.5-flash',
        ('google/gemini-2.5-flash-lite', 'openai/gpt-4o-mini'),
    )


def openrouter_complete(messages, models, **kwargs):
    last_error = None
    for model in models:
        try:
            completion = openrouter_client.chat.completions.create(
                model=model,
                messages=messages,
                **kwargs,
            )
            logger.info('OpenRouter used model %s', model)
            return completion
        except Exception as err:
            last_error = err
            logger.warning('OpenRouter %s failed: %s', model, err)
    if last_error:
        raise last_error
    raise RuntimeError('No OpenRouter model configured')


def scrub_side_labels_from_card(data):
    if not data:
        return data
    for key in TEXT_FIELDS_WITH_SIDE_LABELS:
        if key in data and data.get(key):
            data[key] = strip_side_label_prefix(data.get(key))
    return data


def decode_image_payload(image_base64):
    if not image_base64:
        return b''
    raw = str(image_base64)
    if ',' in raw and raw.lstrip().startswith('data:'):
        raw = raw.split(',', 1)[1]
    return base64.b64decode(raw)


def strip_json_fence(text):
    cleaned = (text or '').strip()
    cleaned = re.sub(r'^```(?:json)?\s*', '', cleaned, flags=re.I)
    cleaned = re.sub(r'\s*```$', '', cleaned)
    match = re.search(r'\{[\s\S]*\}', cleaned)
    return match.group(0) if match else cleaned


def ocr_quality_score(text):
    value = (text or '').strip()
    if not value:
        return -1
    emails = len(EMAIL_RE.findall(value))
    phones = len(PHONE_RE.findall(value))
    urls = len(URL_RE.findall(value))
    alnum = sum(ch.isalnum() for ch in value)
    if alnum < 6:
        return 0
    words = [w for w in re.split(r'\s+', value) if w]
    garbage = 1 - (alnum / max(len(value), 1))
    return emails * 10 + phones * 6 + urls * 4 + min(len(words), 50) * 0.35 - garbage * 12


def card_data_filled(data):
    if not data:
        return False
    return any(str(data.get(key) or '').strip() for key in ('name', 'company', 'title', 'email', 'phone', 'website'))


def merge_ocr_texts(*texts):
    seen = set()
    lines = []
    for text in texts:
        for line in (text or '').splitlines():
            normalized = re.sub(r'\s+', ' ', line).strip()
            key = normalized.lower()
            if not normalized or key in seen:
                continue
            seen.add(key)
            lines.append(normalized)
    return '\n'.join(lines)


def merge_card_dicts(*sources):
    merged = empty_card_data()
    for source in sources:
        if not source:
            continue
        for key in CARD_FIELD_KEYS:
            current = merged.get(key)
            incoming = source.get(key)
            if key in TEXT_FIELDS_WITH_SIDE_LABELS and incoming:
                incoming = strip_side_label_prefix(incoming)
            if key == 'industry':
                if incoming and incoming != 'Other' and (not current or current == 'Other'):
                    merged[key] = incoming
                continue
            if (not current) and incoming not in (None, '', []):
                merged[key] = incoming
            elif key == 'phone' and incoming and current and str(incoming) not in str(current):
                left_digits = re.sub(r'\D', '', str(current))
                right_digits = re.sub(r'\D', '', str(incoming))
                if right_digits and right_digits not in left_digits:
                    merged[key] = f'{current} / {incoming}'
    return scrub_side_labels_from_card(merged)


def public_scan_card(card_data):
    return contact_for_client(card_data)


def contact_for_client(card_data):
    """Return contact metadata only — never embed image bytes in API payloads."""
    if not card_data:
        return card_data
    public_card = scrub_side_labels_from_card(dict(card_data))
    for key in (
        'frontImage', 'backImage', 'originalImageUrl', 'originalBackImageUrl',
        'cachedImageUrl', 'imageDataUrl',
    ):
        public_card.pop(key, None)

    card_id = public_card.get('cardId')
    user_id = public_card.get('userId')
    front_ref = str(public_card.get('imageUrl') or '')
    back_ref = str(public_card.get('backImageUrl') or '')

    has_front = bool(front_ref) and not front_ref.startswith('data:')
    has_back = bool(back_ref) and not back_ref.startswith('data:')
    if front_ref.startswith('data:'):
        has_front = True
    if back_ref.startswith('data:'):
        has_back = True
    if not has_front and user_id and card_id and hasattr(table, 'has_card_image'):
        try:
            has_front = bool(table.has_card_image(user_id, card_id, 'front'))
        except Exception:
            has_front = False
    if not has_back and user_id and card_id and hasattr(table, 'has_card_image'):
        try:
            has_back = bool(table.has_card_image(user_id, card_id, 'back'))
        except Exception:
            has_back = False

    public_card['imageUrl'] = 'db:front' if has_front else ''
    if has_back:
        public_card['backImageUrl'] = 'db:back'
    else:
        public_card.pop('backImageUrl', None)

    public_card['hasImage'] = bool(has_front)
    public_card['hasBackImage'] = bool(has_back)
    return public_card


def extract_text_with_textract(image_bytes):
    if not textract or not image_bytes:
        return ''
    try:
        response = textract.detect_document_text(Document={'Bytes': image_bytes})
        return extract_raw_text(response)
    except Exception as err:
        logger.warning('Textract OCR failed: %s', err)
        return ''


def gemini_generate(parts, models=None):
    api_key = os.environ.get('GEMINI_API_KEY')
    if not api_key:
        return ''
    preferred = os.environ.get('GEMINI_MODEL') or 'gemini-2.0-flash'
    candidates = models or [preferred, 'gemini-2.5-flash', 'gemini-2.0-flash-lite']
    seen = []
    for model in candidates:
        if not model or model in seen:
            continue
        seen.append(model)
        payload = json.dumps({'contents': [{'parts': parts}]}).encode('utf-8')
        url = f'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}'
        req = urllib.request.Request(url, data=payload, headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=50) as resp:
                data = json.loads(resp.read().decode('utf-8'))
            text_parts = data.get('candidates', [{}])[0].get('content', {}).get('parts', [])
            return '\n'.join(part.get('text', '') for part in text_parts).strip()
        except urllib.error.HTTPError as err:
            logger.warning('Gemini %s failed: %s', model, err.read().decode('utf-8', errors='ignore'))
        except Exception as err:
            logger.warning('Gemini %s failed: %s', model, err)
    return ''


def gemini_image_parts(image_bytes_list):
    parts = []
    for image_bytes in image_bytes_list or []:
        if not image_bytes:
            continue
        parts.append({
            'inline_data': {
                'mime_type': 'image/jpeg',
                'data': base64.b64encode(image_bytes).decode('utf-8'),
            }
        })
    return parts


def parse_model_card_json(text):
    parsed = {}
    raw_text = text or ''
    try:
        payload = json.loads(strip_json_fence(text))
        if isinstance(payload, dict):
            parsed = {key: payload.get(key, '') for key in CARD_FIELD_KEYS}
            raw_text = payload.get('rawText') or text
    except Exception:
        parsed = {}
    return parsed, (raw_text or '').strip()


def card_vision_prompt(image_count):
    sides_note = (
        'These photos are the FRONT then BACK of the same business card. Read both sides.'
        if image_count > 1 else
        'Read every visible character on this business card.'
    )
    return (
        f'{sides_note} Extract contact details even if they are small, rotated, on a dark background, '
        'white-on-black, glossy, or split across sides. Read digits carefully: do not swap 8/0/9 or +91/+01. '
        'Keep Indian mobiles as +91 followed by 10 digits. Keep the full address including PIN code and landmark. '
        'Return JSON only with keys: '
        'name, company, department, title, email, phone, address, website, industry, specialty, rawText. '
        'phone may include multiple numbers separated by " / ". '
        f'industry must be one of: {INDUSTRY_OPTIONS}. '
        'specialty is a 2 or 3 word subgroup inside that industry, such as Civil works, Controls, '
        'Installation, Project management, Software, or Sales. Never put a company name in industry or specialty. '
        'rawText may label sides as FRONT/BACK when both sides are present, but name, company, '
        'department, and title must never include the words FRONT or BACK. '
        'Leave unknown keys empty. Do not invent details.'
    )


def extract_card_with_openrouter(image_bytes_list):
    images = [img for img in (image_bytes_list or []) if img]
    if not openrouter_client or not images:
        return {}, ''
    prompt = card_vision_prompt(len(images))
    content = [{'type': 'text', 'text': prompt}]
    for image_bytes in images:
        encoded = base64.b64encode(image_bytes).decode('utf-8')
        content.append({
            'type': 'image_url',
            'image_url': {'url': f'data:image/jpeg;base64,{encoded}'},
        })
    candidates = openrouter_models(
        'OPENROUTER_VISION_MODEL',
        'google/gemini-2.5-flash',
        ('google/gemini-2.5-flash-lite', 'openai/gpt-4o-mini', 'qwen/qwen2.5-vl-32b-instruct'),
    )
    for model in candidates:
        try:
            completion = openrouter_client.chat.completions.create(
                model=model,
                messages=[{'role': 'user', 'content': content}],
                temperature=0,
                max_tokens=1200,
            )
            text = (completion.choices[0].message.content or '').strip()
            if text:
                logger.info('OpenRouter vision used model %s', model)
                return parse_model_card_json(text)
        except Exception as err:
            logger.warning('OpenRouter vision %s failed: %s', model, err)
    return {}, ''


def extract_card_with_gemini(image_bytes_list):
    images = [img for img in (image_bytes_list or []) if img]
    if not images:
        return {}, ''
    text = gemini_generate([{'text': card_vision_prompt(len(images))}, *gemini_image_parts(images)])
    return parse_model_card_json(text)


def extract_text_with_gemini(image_bytes):
    _parsed, text = extract_card_with_gemini([image_bytes] if image_bytes else [])
    return text


def extract_card_text_sources(image_bytes, client_text='', extra_images=None):
    images = [image_bytes, *(extra_images or [])]
    vision_data, vision_text = extract_card_with_openrouter(images)
    if not card_data_filled(vision_data) and not (vision_text or '').strip():
        vision_data, vision_text = extract_card_with_gemini(images)
    textract_texts = [extract_text_with_textract(image) for image in images if image]
    merged = merge_ocr_texts(vision_text, *textract_texts, client_text)
    if ocr_quality_score(merged) < 0:
        logger.warning('No server OCR available; continuing with client text only')
        return vision_data, (client_text or '').strip()
    return vision_data, merged


def empty_card_data():
    return {
        'name': '',
        'company': '',
        'department': '',
        'title': '',
        'email': '',
        'phone': '',
        'address': '',
        'website': '',
        'industry': 'Other',
        'specialty': '',
        'notes': '',
        'tags': [],
        'followUpDate': '',
    }


def parse_card_text_locally(raw_text):
    """Best-effort field extraction when DeepSeek is unavailable."""
    data = empty_card_data()
    text = raw_text or ''
    if not text.strip():
        data['notes'] = 'Could not read text automatically. Please edit this contact.'
        return data

    emails = EMAIL_RE.findall(text)
    if emails:
        data['email'] = emails[0]

    for match in URL_RE.findall(text):
        candidate = match.rstrip('.,;)')
        if '@' in candidate:
            continue
        data['website'] = candidate
        break

    phones = []
    seen_digits = set()
    for match in PHONE_RE.findall(text):
        cleaned = re.sub(r'\s+', ' ', match).strip(' .-')
        digits = re.sub(r'\D', '', cleaned)
        if len(digits) < 8 or len(digits) > 15 or digits in seen_digits:
            continue
        seen_digits.add(digits)
        phones.append(cleaned)
    if phones:
        data['phone'] = ' / '.join(phones[:3])

    skip = {
        data['email'].lower(),
        data['website'].lower(),
        *(phone.lower() for phone in phones),
        *(re.sub(r'\s+', '', phone) for phone in phones),
        'front', 'back',
    }
    leftover = []
    for line in text.splitlines():
        stripped = strip_side_label_prefix(line)
        if not stripped or stripped.lower() in skip or '@' in stripped:
            continue
        if URL_RE.search(stripped) or PHONE_RE.search(stripped):
            continue
        if looks_like_markup(stripped):
            continue
        letters = sum(ch.isalpha() for ch in stripped)
        if letters < 2:
            continue
        leftover.append(stripped[:80])

    company_hint = re.compile(r'\b(inc|ltd|llc|pvt|gmbh|corp|co|company|group|studio|labs?|technologies|solutions)\b', re.I)
    if leftover:
        company_line = next((line for line in leftover if company_hint.search(line)), '')
        name_line = leftover[0]
        if company_line and name_line == company_line and len(leftover) > 1:
            name_line = leftover[1]
        data['name'] = name_line[:80]
        if company_line:
            data['company'] = company_line[:80]
        elif len(leftover) > 1:
            data['company'] = leftover[1][:80]
        title_line = next((line for line in leftover if line not in (data['name'], data['company'])), '')
        if title_line:
            data['title'] = title_line[:80]
        address_hint = re.compile(r'\b(rd|road|st|street|ave|avenue|lane|blvd|po box|city|floor)\b', re.I)
        address_line = next((line for line in leftover if address_hint.search(line) or re.search(r'\d{1,5}\s+[A-Za-z]', line)), '')
        if address_line and address_line not in (data['name'], data['company'], data['title']):
            data['address'] = address_line[:160]
    return scrub_side_labels_from_card(data)


def extract_card_text(image_bytes, client_text='', extra_images=None):
    vision_data, merged = extract_card_text_sources(image_bytes, client_text, extra_images)
    return merged or (client_text or '').strip()

def parse_with_deepseek(raw_text):
    prompt = (
        "Extract the following information from the provided business card text. "
        "The text may include FRONT and BACK sides of the same card — merge both sides into one contact. "
        "Fields: name, company, department, title, email, phone, address, website, industry, specialty. "
        "Put every phone/mobile/fax/WhatsApp number into phone, separated by ' / '. "
        "Categorize the card's industry from the following list: "
        f"{INDUSTRY_OPTIONS}. specialty is a 2 or 3 word subgroup inside that industry "
        "(Civil works, Controls, Installation, Project management, Software, Sales). "
        "Never use a company name as the industry or specialty. "
        "Return the data as a JSON object with these exact keys, including 'industry' and 'specialty'. "
        "Leave keys empty if not found. Never invent missing values. "
        "Extract only the core company name (e.g., 'AWS' from 'AWS Commercial Sales'). "
        "For industry categorization, consider the company, title, and department. "
        "Never put FRONT, BACK, or side labels into name/company/title fields. "
        "Do not include any additional text outside the JSON object."
    )
    if not (raw_text or '').strip():
        return parse_card_text_locally(raw_text)
    messages = [
        {"role": "system", "content": "You are an expert data extraction assistant tasked with parsing raw text from business cards and categorizing industries."},
        {"role": "user", "content": f"{prompt}\n\nText:\n{raw_text}"},
    ]
    if openrouter_client:
        try:
            completion = openrouter_complete(messages, openrouter_text_models(), stream=False)
        except Exception as e:
            logger.error(f"OpenRouter parse error: {str(e)}")
            return parse_card_text_locally(raw_text)
    elif os.environ.get('DEEPSEEK_API_KEY'):
        try:
            completion = client.chat.completions.create(
                model='deepseek-chat',
                messages=messages,
                stream=False,
            )
        except Exception as e:
            logger.error(f"DeepSeek API error: {str(e)}")
            return parse_card_text_locally(raw_text)
    else:
        logger.warning('No OpenRouter or DeepSeek key; using local parser')
        return parse_card_text_locally(raw_text)
    try:
        card_data_str = completion.choices[0].message.content
        cleaned_card_data_str = strip_json_fence(card_data_str)
        try:
            card_data = json.loads(cleaned_card_data_str)
            return card_data
        except json.JSONDecodeError as e:
            logger.error(f"Failed to parse cleaned DeepSeek response as JSON: {cleaned_card_data_str}, Error: {str(e)}")
            return parse_card_text_locally(raw_text)
    except Exception as e:
        logger.error(f"DeepSeek API error: {str(e)}")
        return parse_card_text_locally(raw_text)

def get_contacts(event, cors_headers):
    try:
        params = event.get('queryStringParameters') or {}
        user_id, auth_error = require_user(event, cors_headers, params=params)
        if auth_error:
            return auth_error
        items = [
            contact_for_client(item)
            for item in table.query_by_user(user_id)
            if not is_profile_record(item)
        ]
        return {
            'statusCode': 200,
            'body': json.dumps(items),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error retrieving contacts: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def get_network_analysis(event, cors_headers):
    try:
        params = event.get('queryStringParameters') or {}
        user_id, auth_error = require_user(event, cors_headers, params=params)
        if auth_error:
            return auth_error
        contacts = [item for item in table.query_by_user(user_id) if not is_profile_record(item)]

        nodes = []
        links = []
        company_counts = {}
        company_nodes = set()

        for contact in contacts:
            nodes.append({
                'id': contact['cardId'],
                'name': contact.get('name', 'Unknown'),
                'type': 'person',
                'company': contact.get('company', 'Unknown')
            })
            company = contact.get('company', 'Unknown')
            company_counts[company] = company_counts.get(company, 0) + 1
            company_nodes.add(company)
            links.append({
                'source': contact['cardId'],
                'target': company,
                'type': 'works_at'
            })

        for company in company_nodes:
            nodes.append({
                'id': company,
                'name': company,
                'type': 'company',
                'count': company_counts.get(company, 0)
            })

        clusters = {}
        for contact in contacts:
            company = contact.get('company', 'Unknown')
            if company not in clusters:
                clusters[company] = []
            clusters[company].append(contact['cardId'])

        influence = sorted(
            [{'company': company, 'count': count} for company, count in company_counts.items()],
            key=lambda x: x['count'],
            reverse=True
        )[:5]

        analysis_result = {
            'nodes': nodes,
            'links': links,
            'clusters': clusters,
            'influence': influence,
            'total_contacts': len(contacts),
            'unique_companies': len(company_nodes)
        }

        return {
            'statusCode': 200,
            'body': json.dumps(analysis_result),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error in network analysis: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def delete_all_contacts(event, cors_headers):
    try:
        body = json.loads(event['body'])
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error

        items = table.query_by_user(user_id)
        deleted_count = 0
        
        # Delete each scanned contact and its associated image (keep My Card)
        for item in items:
            if is_profile_record(item):
                continue
            card_id = item['cardId']
            table.delete_item(user_id, card_id)
            delete_stored_image(user_id, card_id)
            deleted_count += 1

        return {
            'statusCode': 200,
            'body': json.dumps({'message': f'Successfully deleted {deleted_count} contacts and their images'}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error deleting all contacts: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def delete_contact(event, cors_headers):
    try:
        card_id = (event.get('pathParameters') or {}).get('cardId')
        user_id, auth_error = require_user(event, cors_headers, params=event.get('queryStringParameters') or {})
        if auth_error:
            return auth_error
        if not card_id:
            raise KeyError("cardId is required")

        table.delete_item(user_id, card_id)
        delete_stored_image(user_id, card_id)

        return {
            'statusCode': 200,
            'body': json.dumps({'message': f"Contact {card_id} and its image deleted successfully"}),
            'headers': cors_headers
        }
    except KeyError as e:
        logger.error(f"KeyError: {str(e)}")
        return {
            'statusCode': 400,
            'body': json.dumps({'error': 'Invalid request'}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error deleting contact: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def update_contact(event, cors_headers):
    """Update a specific contact card."""
    try:
        card_id = (event.get('pathParameters') or {}).get('cardId')
        user_id, auth_error = require_user(event, cors_headers, params=event.get('queryStringParameters') or {})
        if auth_error:
            return auth_error
        if not card_id:
            raise KeyError("cardId is required")

        body = json.loads(event['body'])
        existing_contact = table.get_item(user_id, card_id)
        if not existing_contact:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': f"Contact {card_id} not found"}),
                'headers': cors_headers
            }
        
        # Create updated contact by merging existing contact with new data
        tags = body.get('tags', existing_contact.get('tags', []))
        if isinstance(tags, str):
            tags = [t.strip() for t in tags.split(',') if t.strip()]
        elif not isinstance(tags, list):
            tags = []

        updated_contact = {
            'userId': user_id,
            'cardId': card_id,
            'name': body.get('name', existing_contact.get('name', '')),
            'company': body.get('company', existing_contact.get('company', '')),
            'department': body.get('department', existing_contact.get('department', '')),
            'industry': body.get('industry', existing_contact.get('industry', '')),
            'specialty': (
                body.get('specialty', existing_contact.get('specialty', ''))
                if (
                    body.get('title', existing_contact.get('title', '')) == existing_contact.get('title', '')
                    and body.get('company', existing_contact.get('company', '')) == existing_contact.get('company', '')
                    and body.get('industry', existing_contact.get('industry', '')) == existing_contact.get('industry', '')
                )
                else body.get('specialty', '')
            ),
            'title': body.get('title', existing_contact.get('title', '')),
            'email': body.get('email', existing_contact.get('email', '')),
            'phone': body.get('phone', existing_contact.get('phone', '')),
            'address': body.get('address', existing_contact.get('address', '')),
            'website': body.get('website', existing_contact.get('website', '')),
            'dateAdded': body.get('dateAdded', existing_contact.get('dateAdded', datetime.now().isoformat())),
            'notes': body.get('notes', existing_contact.get('notes', '')),
            'tags': tags,
            'followUpDate': body.get('followUpDate', existing_contact.get('followUpDate', ''))
        }
        
        # Preserve image URLs if they exist in the original contact
        if 'imageUrl' in existing_contact:
            updated_contact['imageUrl'] = existing_contact['imageUrl']
        if 'backImageUrl' in existing_contact:
            updated_contact['backImageUrl'] = existing_contact['backImageUrl']
        if 'sides' in existing_contact:
            updated_contact['sides'] = existing_contact['sides']
            
        # Also preserve any other fields that might exist in the original contact
        for key, value in existing_contact.items():
            if key not in updated_contact:
                updated_contact[key] = value
        if not updated_contact.get('specialty'):
            updated_contact.pop('categorySource', None)

        table.put_item(updated_contact)

        return {
            'statusCode': 200,
            'body': json.dumps({
                'message': f"Contact {card_id} updated successfully",
                'contact': contact_for_client(updated_contact),
            }),
            'headers': cors_headers
        }
    except KeyError as e:
        logger.error(f"KeyError: {str(e)}")
        return {
            'statusCode': 400,
            'body': json.dumps({'error': 'Invalid request'}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error updating contact: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def delete_stored_image(user_id, card_id):
    if hasattr(table, 'delete_card_images'):
        try:
            table.delete_card_images(user_id, card_id)
        except Exception as err:
            logger.warning('Error deleting stored card images: %s', err)
    if not (s3_client and BACKEND_BUCKET_NAME):
        return
    for suffix in ('', '-back'):
        try:
            image_key = f"{user_id}/cards/{card_id}{suffix}.jpg"
            s3_client.delete_object(Bucket=BACKEND_BUCKET_NAME, Key=image_key)
            logger.info(f"Deleted image from S3: {image_key}")
        except Exception as e:
            logger.warning(f"Error deleting image from S3: {str(e)}")


def upload_image_to_s3(image_bytes, card_id, user_id, side='front'):
    """Upload card image to S3 or durable DB image store (never embed in contact JSON)."""
    if s3_client and BACKEND_BUCKET_NAME:
        suffix = '-back' if side == 'back' else ''
        key = f"{user_id}/cards/{card_id}{suffix}.jpg"
        try:
            s3_client.put_object(
                Bucket=BACKEND_BUCKET_NAME,
                Key=key,
                Body=image_bytes,
                ContentType='image/jpeg'
            )
            return f"s3://{BACKEND_BUCKET_NAME}/{key}"
        except Exception as e:
            logger.error(f"Error uploading image to S3: {str(e)}")
            raise e

    if hasattr(table, 'put_card_image'):
        try:
            return table.put_card_image(user_id, card_id, side, image_bytes, 'image/jpeg')
        except Exception as err:
            logger.error('Durable image store failed: %s', err)
            raise err

    # Last resort — should not happen when Postgres/Blob store is configured
    encoded = base64.b64encode(image_bytes).decode('utf-8')
    return f'data:image/jpeg;base64,{encoded}'


def get_image(event, cors_headers):
    try:
        card_id = (event.get('pathParameters') or {}).get('cardId')
        user_id, auth_error = require_user(event, cors_headers, params=event.get('queryStringParameters') or {})
        if auth_error:
            return auth_error
        if not card_id:
            raise KeyError("cardId is required")

        contact = table.get_item(user_id, card_id) or {}
        params = event.get('queryStringParameters') or {}
        side = (params.get('side') or 'front').lower()
        if side not in ('front', 'back'):
            side = 'front'
        image_url = contact.get('backImageUrl') if side == 'back' else contact.get('imageUrl')
        image_url = image_url or ''

        # Preferred path: dedicated card_images table / JSON image map
        if hasattr(table, 'get_card_image'):
            stored = table.get_card_image(user_id, card_id, side)
            if stored and stored.get('bytes'):
                return {
                    'statusCode': 200,
                    'headers': {
                        **cors_headers,
                        'Content-Type': stored.get('content_type') or 'image/jpeg',
                        'Cache-Control': 'private, max-age=3600',
                    },
                    'body': base64.b64encode(stored['bytes']).decode('ascii'),
                    'isBase64Encoded': True,
                }

        if image_url.startswith('data:'):
            header, encoded = image_url.split(',', 1)
            mime = 'image/jpeg'
            if 'image/png' in header:
                mime = 'image/png'
            elif 'image/webp' in header:
                mime = 'image/webp'
            # Migrate legacy embedded images into durable store for next fetch
            try:
                if hasattr(table, 'put_card_image'):
                    raw = base64.b64decode(encoded)
                    table.put_card_image(user_id, card_id, side, raw, mime)
                    patched = dict(contact)
                    patched['imageUrl' if side == 'front' else 'backImageUrl'] = f'db:{side}'
                    table.put_item(patched)
            except Exception as migrate_err:
                logger.warning('Could not migrate legacy data-URL image: %s', migrate_err)
            return {
                'statusCode': 200,
                'headers': {
                    **cors_headers,
                    'Content-Type': mime,
                    'Cache-Control': 'private, max-age=3600',
                },
                'body': encoded,
                'isBase64Encoded': True
            }

        if not (s3_client and BACKEND_BUCKET_NAME):
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Image not found'}),
                'headers': cors_headers
            }

        key = f"{user_id}/cards/{card_id}-back.jpg" if side == 'back' else f"{user_id}/cards/{card_id}.jpg"
        url = s3_client.generate_presigned_url(
            'get_object',
            Params={
                'Bucket': BACKEND_BUCKET_NAME,
                'Key': key
            },
            ExpiresIn=3600
        )
        
        return {
            'statusCode': 302,
            'headers': {
                **cors_headers,
                'Location': url
            },
            'body': ''
        }
    except Exception as e:
        logger.error(f"Error retrieving image: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def query_version(event):
    params = event.get('queryStringParameters') or {}
    return params.get('version', '3.0')


def generate_vcard_from_body(event, cors_headers):
    """POST /vcard — generate a .vcf from submitted profile JSON."""
    try:
        data = parse_json_body(event)
        if not (data.get('name') or data.get('email') or data.get('phone')):
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'name, email, or phone is required'}),
                'headers': cors_headers
            }
        return vcard_response(data, cors_headers, version=data.get('version', '3.0'))
    except Exception as e:
        logger.error(f"Error generating vCard from body: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def get_own_profile(event, cors_headers):
    try:
        params = event.get('queryStringParameters') or {}
        user_id, auth_error = require_user(event, cors_headers, params=params)
        if auth_error:
            return auth_error
        item = table.get_item(user_id, PROFILE_CARD_ID)
        return {
            'statusCode': 200,
            'body': json.dumps({'profile': public_profile_payload(item) if item else None}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error reading profile: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def save_profile(event, cors_headers):
    try:
        body = parse_json_body(event)
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error
        if not (body.get('name') or '').strip():
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'name is required'}),
                'headers': cors_headers
            }

        slug = sanitize_slug(body.get('slug') or body.get('name') or user_id) or sanitize_slug(user_id)
        existing = table.get_item(user_id, PROFILE_CARD_ID) or {}

        if slug:
            alias = table.get_item(f'slug:{slug}', SLUG_ALIAS_CARD_ID)
            if alias and alias.get('ownerUserId') and alias.get('ownerUserId') != user_id:
                return {
                    'statusCode': 409,
                    'body': json.dumps({'error': 'That public link is already taken'}),
                    'headers': cors_headers
                }

        avatar = body.get('avatar') or body.get('avatarUrl') or existing.get('avatar', '')
        if isinstance(avatar, str) and len(avatar) > MAX_AVATAR_CHARS:
            avatar = existing.get('avatar', '') if not str(existing.get('avatar', '')).startswith('data:') else ''

        item = {
            'userId': user_id,
            'cardId': PROFILE_CARD_ID,
            'kind': 'profile',
            'updatedAt': datetime.now(timezone.utc).isoformat(),
            'dateAdded': existing.get('dateAdded', datetime.now(timezone.utc).isoformat()),
        }
        for key in PROFILE_FIELDS:
            if key == 'slug':
                item[key] = slug
            elif key == 'avatar':
                item[key] = avatar
            else:
                item[key] = body.get(key, existing.get(key, ''))

        table.put_item(item)

        old_slug = sanitize_slug(existing.get('slug'))
        if old_slug and old_slug != slug:
            table.delete_item(f'slug:{old_slug}', SLUG_ALIAS_CARD_ID)
        if slug:
            table.put_item({
                'userId': f'slug:{slug}',
                'cardId': SLUG_ALIAS_CARD_ID,
                'kind': 'slug-alias',
                'ownerUserId': user_id
            })

        return {
            'statusCode': 200,
            'body': json.dumps({'message': 'Profile saved', 'profile': public_profile_payload(item)}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error saving profile: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def get_public_profile(event, cors_headers):
    try:
        params = event.get('pathParameters') or {}
        slug = params.get('slug') or event.get('path', '').rstrip('/').split('/')[-1]
        item = lookup_profile(slug)
        if not item:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Profile not found'}),
                'headers': cors_headers
            }
        return {
            'statusCode': 200,
            'body': json.dumps({'profile': public_profile_payload(item)}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error reading public profile: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def get_profile_vcard(event, cors_headers):
    try:
        params = event.get('pathParameters') or {}
        slug = params.get('slug') or event.get('path', '').rstrip('/').split('/')[-1]
        item = lookup_profile(slug)
        if not item:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Profile not found'}),
                'headers': cors_headers
            }
        return vcard_response(item, cors_headers, version=query_version(event))
    except Exception as e:
        logger.error(f"Error generating profile vCard: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def get_vcard(event, cors_headers):
    """Generate and return a vCard file for a scanned contact."""
    try:
        card_id = (event.get('pathParameters') or {}).get('cardId') or event.get('path', '').rstrip('/').split('/')[-1]
        user_id, auth_error = require_user(event, cors_headers, params=event.get('queryStringParameters') or {})
        if auth_error:
            return auth_error

        if card_id == PROFILE_CARD_ID:
            item = lookup_profile(user_id)
            if not item:
                return {
                    'statusCode': 404,
                    'body': json.dumps({'error': 'Profile not found'}),
                    'headers': cors_headers
                }
            return vcard_response(item, cors_headers, version=query_version(event))
        
        response = table.get_item(user_id, card_id)
        
        if not response:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Contact not found'}),
                'headers': cors_headers
            }

        return vcard_response(response, cors_headers, version=query_version(event))
    except Exception as e:
        logger.error(f"Error generating vCard: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }

def complete_text(messages, max_tokens=900, temperature=0.2):
    if not env_any('OPENROUTER_API_KEY', 'openrouter_api_key', 'DEEPSEEK_API_KEY'):
        raise RuntimeError('No language model configured')
    if openrouter_client:
        completion = openrouter_complete(
            messages,
            openrouter_text_models(),
            stream=False,
            temperature=temperature,
            max_tokens=max_tokens,
        )
    else:
        completion = client.chat.completions.create(
            model='deepseek-chat',
            messages=messages,
            stream=False,
            temperature=temperature,
            max_tokens=max_tokens,
        )
    return (completion.choices[0].message.content or '').strip()


def card_clue_text(contact):
    tags = contact.get('tags') or []
    if isinstance(tags, list):
        tags = ' '.join(str(tag) for tag in tags)
    return ' '.join(
        str(contact.get(key) or '')
        for key in ('company', 'title', 'department', 'notes', 'website', 'industry')
    ) + ' ' + str(tags)


def normalize_industry(value):
    text = re.sub(r'\s+', ' ', str(value or '')).strip()
    if not text:
        return 'Other'
    lowered = text.lower()
    if lowered in ('unknown', 'n/a', 'none', 'general'):
        return 'Other'
    for choice in INDUSTRY_CHOICES:
        if lowered == choice.lower():
            return choice
    for choice in INDUSTRY_CHOICES:
        if choice.lower() in lowered:
            return choice
    return 'Other'


def infer_role(contact):
    title = f"{contact.get('title') or ''} {contact.get('department') or ''}"
    for name, pattern in ROLE_RULES:
        if re.search(pattern, title, re.I):
            return name
    return 'General'


def infer_specialty(contact):
    blob = card_clue_text(contact)
    for name, pattern in SPECIALTY_RULES:
        if re.search(pattern, blob, re.I):
            return name
    return infer_role(contact)


def heuristic_category(contact):
    blob = card_clue_text(contact)
    industry = ''
    for name, pattern in INDUSTRY_RULES:
        if re.search(pattern, blob, re.I):
            industry = name
            break
    if not industry:
        industry = normalize_industry(contact.get('industry'))
    return {
        'industry': industry or 'Other',
        'specialty': infer_specialty(contact),
        'role': infer_role(contact),
    }


def clean_specialty(value, contact):
    text = re.sub(r'\s+', ' ', str(value or '')).strip(' .-')
    company = re.sub(r'\s+', ' ', str(contact.get('company') or '')).strip()
    if company and text.lower() == company.lower():
        text = ''
    if not text or len(text) < 2:
        return infer_specialty(contact)
    words = text.split()
    if len(words) > 4:
        text = ' '.join(words[:4])
    return text[:40]


def contact_needs_category(contact):
    industry = (contact.get('industry') or '').strip()
    specialty = (contact.get('specialty') or '').strip()
    source = (contact.get('categorySource') or '').strip()
    if source == 'ai' and specialty and industry not in ('', 'Other', 'Unknown'):
        return False
    return True


def categorize_with_model(contacts):
    assigned = {}
    for start in range(0, len(contacts), 24):
        batch = contacts[start:start + 24]
        lines = []
        for contact in batch:
            lines.append(json.dumps({
                'cardId': contact.get('cardId'),
                'name': contact.get('name') or '',
                'title': contact.get('title') or '',
                'company': contact.get('company') or '',
                'department': contact.get('department') or '',
                'notes': re.sub(r'\s+', ' ', str(contact.get('notes') or ''))[:160],
                'currentIndustry': contact.get('industry') or '',
            }, ensure_ascii=False))
        messages = [
            {
                'role': 'system',
                'content': (
                    'You sort business cards into industries and specialties for a private contact map. '
                    f'Industry must be exactly one of: {INDUSTRY_OPTIONS}. '
                    'Specialty is a short subgroup inside that industry, two or three words, such as '
                    'Civil works, Site operations, Controls, Installation, Project management, Software, Sales, or Design. '
                    'Never use a company name as the industry or the specialty. Use the company only as a clue. '
                    'Return JSON only: {"items":[{"cardId":"...","industry":"...","specialty":"..."}]}'
                ),
            },
            {'role': 'user', 'content': 'Cards:\n' + '\n'.join(lines)},
        ]
        try:
            payload = json.loads(strip_json_fence(complete_text(messages, max_tokens=1400, temperature=0)))
        except Exception as err:
            logger.warning('Category batch failed: %s', err)
            continue
        for item in payload.get('items') or []:
            if isinstance(item, dict) and item.get('cardId'):
                assigned[item['cardId']] = item
    return assigned


def categorize_network(event, cors_headers):
    """Use the language model to label each saved card with an industry and specialty."""
    try:
        body = json.loads(event.get('body') or '{}')
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error
        contacts = [item for item in table.query_by_user(user_id) if not is_profile_record(item)]
        pending = [contact for contact in contacts if contact_needs_category(contact)]
        source = 'cached'
        assigned = {}
        if pending:
            source = 'heuristic'
            if env_any('OPENROUTER_API_KEY', 'openrouter_api_key', 'DEEPSEEK_API_KEY'):
                assigned = categorize_with_model(pending)
                if assigned:
                    source = 'ai'
            for contact in pending:
                card_id = contact.get('cardId')
                guess = heuristic_category(contact)
                chosen = assigned.get(card_id) or {}
                contact['industry'] = normalize_industry(chosen.get('industry') or guess['industry'])
                contact['specialty'] = clean_specialty(chosen.get('specialty') or guess['specialty'], contact)
                contact['categorySource'] = 'ai' if card_id in assigned else 'heuristic'
                try:
                    table.put_item(contact)
                except Exception as err:
                    logger.warning('Could not save category for %s: %s', card_id, err)
        categories = [
            {
                'cardId': contact.get('cardId'),
                'industry': contact.get('industry') or 'Other',
                'specialty': contact.get('specialty') or '',
                'categorySource': contact.get('categorySource') or '',
            }
            for contact in pending
        ]
        return {
            'statusCode': 200,
            'body': json.dumps({'source': source, 'categories': categories}),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('Error categorizing network: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers,
        }


def clip_text(value, limit=220):
    text = re.sub(r'\s+', ' ', str(value or '')).strip()
    if len(text) <= limit:
        return text
    return text[:limit - 1].rstrip() + '…'


def knowledge_line(contact, compact=False):
    prepared = dict(contact or {})
    guess = heuristic_category(prepared)
    if not (prepared.get('industry') or '').strip() or prepared.get('industry') in ('Other', 'Unknown'):
        if guess['industry'] != 'Other':
            prepared['industry'] = guess['industry']
    if not (prepared.get('specialty') or '').strip():
        prepared['specialty'] = guess['specialty']
    note_limit = 80 if compact else 220
    fields = (
        ('name', 80), ('title', 80), ('company', 90), ('department', 60),
        ('industry', 40), ('specialty', 40), ('email', 90), ('phone', 80),
        ('website', 90), ('address', 160), ('notes', note_limit),
        ('followUpDate', 40), ('dateAdded', 40),
    )
    parts = []
    card_id = clip_text(prepared.get('cardId'), 80)
    if card_id:
        parts.append(f'cardId: {card_id}')
    for key, limit in fields:
        value = clip_text(prepared.get(key), limit)
        if value:
            parts.append(f'{key}: {value}')
    tags = prepared.get('tags') or []
    if isinstance(tags, list):
        tags = ', '.join(str(tag) for tag in tags if tag)
    tags = clip_text(tags, 80)
    if tags:
        parts.append(f'tags: {tags}')
    return ' | '.join(parts)


def merge_chat_cards(stored, client_cards):
    by_id = {}
    for contact in stored:
        card_id = contact.get('cardId')
        if card_id:
            by_id[card_id] = dict(contact)
    for contact in client_cards or []:
        if not isinstance(contact, dict) or is_profile_record(contact):
            continue
        card_id = str(contact.get('cardId') or '').strip()
        if not card_id:
            continue
        current = dict(by_id.get(card_id) or {})
        for key in (
            'name', 'title', 'company', 'department', 'industry', 'specialty',
            'email', 'phone', 'website', 'address', 'notes', 'tags', 'followUpDate', 'dateAdded',
        ):
            incoming = contact.get(key)
            if incoming in (None, '', []):
                continue
            if key == 'industry' and str(incoming).strip() in ('Other', 'Unknown'):
                if not current.get(key) or current.get(key) in ('Other', 'Unknown'):
                    current[key] = incoming
                continue
            if not current.get(key) or key in ('specialty', 'industry', 'notes', 'tags', 'title', 'company', 'name'):
                current[key] = incoming
        current['cardId'] = card_id
        by_id[card_id] = current
    return list(by_id.values())


def profile_knowledge(profile):
    if not profile:
        return ''
    parts = []
    for key in ('name', 'title', 'company', 'email', 'phone', 'website', 'address', 'bio'):
        value = clip_text(profile.get(key), 180)
        if value:
            parts.append(f'{key}: {value}')
    return ' | '.join(parts)


CHAT_MATCH_LIMIT = 6


def parse_chat_payload(raw):
    text = (raw or '').strip()
    try:
        payload = json.loads(strip_json_fence(text))
    except Exception:
        return text, []
    if not isinstance(payload, dict):
        return text, []
    reply = str(payload.get('reply') or payload.get('response') or '').strip()
    raw_ids = payload.get('cardIds')
    if raw_ids is None:
        raw_ids = payload.get('matches') or []
    card_ids = []
    if isinstance(raw_ids, list):
        for item in raw_ids:
            if isinstance(item, dict):
                value = item.get('cardId') or item.get('id')
            else:
                value = item
            value = str(value or '').strip()
            if value:
                card_ids.append(value)
    if not reply and not card_ids:
        return text, []
    return reply or text, card_ids


def chat_match_payload(contact):
    return {
        'cardId': contact.get('cardId') or '',
        'name': contact.get('name') or '',
        'title': contact.get('title') or '',
        'company': contact.get('company') or '',
        'phone': contact.get('phone') or '',
        'email': contact.get('email') or '',
        'industry': contact.get('industry') or '',
        'specialty': contact.get('specialty') or '',
    }


def resolve_chat_matches(cards, card_ids):
    by_id = {}
    for contact in cards or []:
        card_id = str(contact.get('cardId') or '').strip()
        if card_id:
            by_id[card_id] = contact
    matches = []
    seen = set()
    for raw_id in card_ids or []:
        card_id = str(raw_id or '').strip()
        if not card_id or card_id in seen:
            continue
        contact = by_id.get(card_id)
        if not contact:
            continue
        seen.add(card_id)
        matches.append(chat_match_payload(contact))
        if len(matches) >= CHAT_MATCH_LIMIT:
            break
    return matches


def handle_chat_message(event, cors_headers):
    """Answer from the user's saved business cards."""
    try:
        body = json.loads(event['body'])
        message = (body.get('message') or '').strip()
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error
        if not message:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'Missing required fields'}),
                'headers': cors_headers
            }

        stored = []
        profile = None
        try:
            stored = [item for item in table.query_by_user(user_id) if not is_profile_record(item)]
            profile = table.get_item(user_id, PROFILE_CARD_ID)
        except Exception as err:
            logger.warning('Chat could not load stored cards: %s', err)

        cards = merge_chat_cards(stored, body.get('contacts') or [])
        compact = len(cards) > 60
        knowledge = []
        mine = profile_knowledge(profile)
        if mine:
            knowledge.append('MY CARD\n' + mine)
        knowledge.append(f'SAVED CARDS ({len(cards)})')
        if cards:
            for index, card in enumerate(cards, 1):
                knowledge.append(f'{index}. {knowledge_line(card, compact=compact)}')
        else:
            knowledge.append('No saved cards yet.')

        system = (
            'You are Folio, the private assistant for one person\'s saved business cards. '
            'The card knowledge in this conversation is your only source. '
            'Answer questions about names, titles, companies, industries, specialties, emails, phones, '
            'addresses, websites, notes, tags, and dates using that knowledge. '
            'If the cards do not contain the answer, say you do not have that in the saved cards. '
            'Never invent a person, phone number, email, or company. '
            'When you mention a person, include the stored phone and email if they exist. '
            'Keep the reply clear and compact. '
            'Return JSON only with this shape: {"reply":"...","cardIds":["..."]}. '
            'Put cardId values from the saved cards into cardIds when the user asks for a referral, '
            'who to call, a trade, an industry, or a specific person. '
            'Leave cardIds empty for summary questions such as which industries appear most. '
            f'Cite at most {CHAT_MATCH_LIMIT} matching cardIds. Never invent a cardId.'
        )
        messages = [
            {'role': 'system', 'content': system},
            {'role': 'user', 'content': '\n'.join(knowledge)},
            {'role': 'user', 'content': message},
        ]
        assistant_response = complete_text(messages, max_tokens=1200, temperature=0.2)
        reply, card_ids = parse_chat_payload(assistant_response)
        matches = resolve_chat_matches(cards, card_ids)
        return {
            'statusCode': 200,
            'body': json.dumps({'response': reply, 'matches': matches}),
            'headers': cors_headers
        }
    except Exception as e:
        logger.error(f"Error handling chat message: {str(e)}")
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Something went wrong'}),
            'headers': cors_headers
        }


def referral_contact_snapshot(contact):
    source = contact or {}
    return {
        'cardId': str(source.get('cardId') or '').strip(),
        'name': str(source.get('name') or '').strip(),
        'title': str(source.get('title') or '').strip(),
        'company': str(source.get('company') or '').strip(),
        'phone': str(source.get('phone') or '').strip(),
        'email': str(source.get('email') or '').strip(),
        'industry': str(source.get('industry') or '').strip(),
        'specialty': str(source.get('specialty') or '').strip(),
        'website': str(source.get('website') or '').strip(),
        'address': str(source.get('address') or '').strip(),
    }


def public_referral_payload(item, viewer_id=None, reveal_contact=False):
    if not item:
        return None
    contact = referral_contact_snapshot(item.get('contact') or {})
    allowed = {
        item.get('fromUserId'),
        item.get('toUserId'),
    }
    if reveal_contact or (viewer_id and viewer_id in allowed):
        safe_contact = contact
    else:
        # Secret link shows enough to act; hide phone/email/address until claim.
        safe_contact = {
            'cardId': '',
            'name': contact.get('name') or '',
            'title': contact.get('title') or '',
            'company': contact.get('company') or '',
            'phone': '',
            'email': '',
            'industry': contact.get('industry') or '',
            'specialty': contact.get('specialty') or '',
            'website': '',
            'address': '',
        }
    return {
        'id': item.get('id'),
        'fromUsername': item.get('fromUsername') or '',
        'toUsername': item.get('toUsername') or '',
        'forName': item.get('forName') or '',
        'note': item.get('note') or '',
        'status': item.get('status') or 'sent',
        'contact': safe_contact,
        'createdAt': item.get('createdAt') or '',
        'openedAt': item.get('openedAt') or '',
        'savedAt': item.get('savedAt') or '',
        'closedAt': item.get('closedAt') or '',
    }


def create_referral(event, cors_headers):
    try:
        body = json.loads(event.get('body') or '{}')
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error

        note = str(body.get('note') or '').strip()
        if not note:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'Add a short note about this referral'}),
                'headers': cors_headers,
            }

        contact = referral_contact_snapshot(body.get('contact') or {})
        if not (contact.get('name') or contact.get('company') or contact.get('phone') or contact.get('email')):
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'Pick a contact to refer'}),
                'headers': cors_headers,
            }

        card_id = contact.get('cardId')
        if card_id:
            stored = table.get_item(user_id, card_id)
            if stored and not is_profile_record(stored):
                contact = referral_contact_snapshot(stored)

        sender = table.get_user_by_id(user_id) or {}
        to_username = str(body.get('toUsername') or '').strip().lstrip('@')
        to_user = table.get_user_by_username(to_username) if to_username else None
        if to_username and not to_user:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Folio user not found'}),
                'headers': cors_headers,
            }
        if to_user and to_user.get('id') == user_id:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'You cannot refer a contact to yourself'}),
                'headers': cors_headers,
            }

        now = datetime.now(timezone.utc).isoformat()
        referral = {
            'id': uuid.uuid4().hex,
            'fromUserId': user_id,
            'fromUsername': sender.get('username') or '',
            'toUserId': to_user.get('id') if to_user else '',
            'toUsername': to_user.get('username') if to_user else '',
            'forName': str(body.get('forName') or '').strip()[:120],
            'note': note[:600],
            'status': 'sent',
            'contact': contact,
            'createdAt': now,
            'openedAt': '',
            'savedAt': '',
            'closedAt': '',
        }
        saved = table.create_referral(referral)
        return {
            'statusCode': 200,
            'body': json.dumps({
                'referral': public_referral_payload(saved, viewer_id=user_id, reveal_contact=True),
            }),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('Create referral failed: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Could not create referral'}),
            'headers': cors_headers,
        }


def list_referrals(event, cors_headers):
    try:
        params = event.get('queryStringParameters') or {}
        user_id, auth_error = require_user(event, cors_headers, params=params)
        if auth_error:
            return auth_error
        listed = table.list_referrals_for_user(user_id)
        return {
            'statusCode': 200,
            'body': json.dumps({
                'given': [
                    public_referral_payload(item, viewer_id=user_id, reveal_contact=True)
                    for item in listed.get('given') or []
                ],
                'received': [
                    public_referral_payload(item, viewer_id=user_id, reveal_contact=True)
                    for item in listed.get('received') or []
                ],
            }),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('List referrals failed: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Could not load referrals'}),
            'headers': cors_headers,
        }


def get_referral_public(event, cors_headers):
    try:
        referral_id = (event.get('pathParameters') or {}).get('referralId')
        if not referral_id:
            path = event.get('path') or ''
            referral_id = path.rstrip('/').split('/')[-1]
        item = table.get_referral(referral_id)
        if not item:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Referral not found'}),
                'headers': cors_headers,
            }

        viewer_id, _ = identity_from_event(event)
        updates = {}
        if not item.get('openedAt'):
            updates['openedAt'] = datetime.now(timezone.utc).isoformat()
            if item.get('status') == 'sent':
                updates['status'] = 'opened'
        if updates:
            item = table.update_referral(item.get('id'), updates) or item

        return {
            'statusCode': 200,
            'body': json.dumps({
                'referral': public_referral_payload(item, viewer_id=viewer_id),
            }),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('Get referral failed: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Could not load referral'}),
            'headers': cors_headers,
        }


def claim_referral(event, cors_headers):
    try:
        body = json.loads(event.get('body') or '{}')
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error

        path = event.get('path') or ''
        referral_id = (event.get('pathParameters') or {}).get('referralId')
        if not referral_id:
            parts = path.rstrip('/').split('/')
            referral_id = parts[-2] if len(parts) >= 2 else ''
        item = table.get_referral(referral_id)
        if not item:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Referral not found'}),
                'headers': cors_headers,
            }
        if item.get('fromUserId') == user_id:
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'You already have this contact'}),
                'headers': cors_headers,
            }
        assigned = (item.get('toUserId') or '').strip()
        if assigned and assigned != user_id:
            return {
                'statusCode': 403,
                'body': json.dumps({'error': 'This referral is assigned to someone else'}),
                'headers': cors_headers,
            }

        # Always mint a new card id for the claimer — never reuse the sender's cardId.
        contact = referral_contact_snapshot(item.get('contact') or {})
        card_id = uuid.uuid4().hex
        now = datetime.now(timezone.utc).isoformat()
        payload = {
            'userId': user_id,
            'cardId': card_id,
            'name': contact.get('name') or '',
            'title': contact.get('title') or '',
            'company': contact.get('company') or '',
            'phone': contact.get('phone') or '',
            'email': contact.get('email') or '',
            'industry': contact.get('industry') or '',
            'specialty': contact.get('specialty') or '',
            'website': contact.get('website') or '',
            'address': contact.get('address') or '',
            'notes': f"Referred by @{item.get('fromUsername') or 'folio'}: {item.get('note') or ''}".strip(),
            'tags': ['referral'],
            'dateAdded': now,
            'sourceReferralId': item.get('id'),
        }
        table.put_item(payload)
        saved_contact = contact_for_client(payload)

        viewer = table.get_user_by_id(user_id) or {}
        updates = {
            'toUserId': user_id,
            'toUsername': viewer.get('username') or item.get('toUsername') or '',
            'status': 'saved',
            'savedAt': datetime.now(timezone.utc).isoformat(),
        }
        if not item.get('openedAt'):
            updates['openedAt'] = updates['savedAt']
        updated = table.update_referral(item.get('id'), updates) or item

        return {
            'statusCode': 200,
            'body': json.dumps({
                'referral': public_referral_payload(updated, viewer_id=user_id, reveal_contact=True),
                'contact': saved_contact,
            }),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('Claim referral failed: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Could not save referral'}),
            'headers': cors_headers,
        }


def update_referral_status(event, cors_headers):
    try:
        body = json.loads(event.get('body') or '{}')
        user_id, auth_error = require_user(event, cors_headers, body=body)
        if auth_error:
            return auth_error

        path = event.get('path') or ''
        referral_id = (event.get('pathParameters') or {}).get('referralId')
        if not referral_id:
            referral_id = path.rstrip('/').split('/')[-1]
        item = table.get_referral(referral_id)
        if not item:
            return {
                'statusCode': 404,
                'body': json.dumps({'error': 'Referral not found'}),
                'headers': cors_headers,
            }
        if user_id not in (item.get('fromUserId'), item.get('toUserId')):
            return {
                'statusCode': 403,
                'body': json.dumps({'error': 'Not allowed'}),
                'headers': cors_headers,
            }

        status = str(body.get('status') or '').strip().lower()
        if status not in ('sent', 'opened', 'saved', 'closed'):
            return {
                'statusCode': 400,
                'body': json.dumps({'error': 'Invalid status'}),
                'headers': cors_headers,
            }
        updates = {'status': status}
        if status == 'closed':
            updates['closedAt'] = datetime.now(timezone.utc).isoformat()
        updated = table.update_referral(item.get('id'), updates) or item
        return {
            'statusCode': 200,
            'body': json.dumps({
                'referral': public_referral_payload(updated, viewer_id=user_id, reveal_contact=True),
            }),
            'headers': cors_headers,
        }
    except Exception as err:
        logger.error('Update referral failed: %s', err)
        return {
            'statusCode': 500,
            'body': json.dumps({'error': 'Could not update referral'}),
            'headers': cors_headers,
        }