"""CORS allowlist, rate limits, and safe client helpers."""
import os
import time
from collections import defaultdict
from threading import Lock

_lock = Lock()
_buckets = defaultdict(list)

DEFAULT_ORIGINS = (
    'https://folio-lemon-xi.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
)


def allowed_origins():
    raw = (os.environ.get('FOLIO_ALLOWED_ORIGINS') or '').strip()
    extras = [part.strip() for part in raw.split(',') if part.strip()]
    vercel = (os.environ.get('VERCEL_URL') or '').strip()
    origins = list(DEFAULT_ORIGINS)
    if vercel:
        origins.append(f'https://{vercel.lstrip("https://").lstrip("http://")}')
    origins.extend(extras)
    # Preserve order, drop empties/dupes
    seen = set()
    out = []
    for origin in origins:
        if origin and origin not in seen:
            seen.add(origin)
            out.append(origin)
    return out


def cors_headers_for(event, content_type='application/json'):
    headers = {
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'POST, GET, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Credentials': 'true',
        'Content-Type': content_type,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Frame-Options': 'DENY',
    }
    request_headers = {
        str(key).lower(): value for key, value in (event.get('headers') or {}).items()
    }
    origin = (request_headers.get('origin') or '').strip()
    allow = allowed_origins()
    if origin and origin in allow:
        headers['Access-Control-Allow-Origin'] = origin
        headers['Vary'] = 'Origin'
    elif not origin:
        # Same-origin browser navigation / curl — no ACAO needed
        pass
    else:
        # Unknown origin: do not reflect *; keep API usable from Folio itself
        headers['Access-Control-Allow-Origin'] = allow[0]
        headers['Vary'] = 'Origin'
    return headers


def client_ip(event):
    headers = {
        str(key).lower(): value for key, value in (event.get('headers') or {}).items()
    }
    forwarded = (headers.get('x-forwarded-for') or '').split(',')[0].strip()
    if forwarded:
        return forwarded
    return (headers.get('x-real-ip') or event.get('requestContext', {}).get('identity', {}).get('sourceIp') or 'unknown').strip()


def rate_limit(key, limit, window_sec):
    """Return (allowed: bool, retry_after_sec: int). Best-effort per warm instance."""
    now = time.time()
    cutoff = now - window_sec
    with _lock:
        hits = [stamp for stamp in _buckets[key] if stamp > cutoff]
        if len(hits) >= limit:
            _buckets[key] = hits
            retry = int(max(1, window_sec - (now - hits[0])))
            return False, retry
        hits.append(now)
        _buckets[key] = hits
        # Bound memory
        if len(_buckets) > 5000:
            stale = [k for k, v in _buckets.items() if not v or v[-1] < cutoff]
            for k in stale[:1000]:
                _buckets.pop(k, None)
        return True, 0


def rate_limit_response(cors_headers, retry_after=60):
    headers = dict(cors_headers or {})
    headers['Retry-After'] = str(max(1, int(retry_after)))
    return {
        'statusCode': 429,
        'body': '{"error":"Too many requests. Please wait and try again."}',
        'headers': headers,
    }
