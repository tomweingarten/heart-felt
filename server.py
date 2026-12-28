#!/usr/bin/env python3
"""Heart Felt server: serves the web app and keeps the session log.

Routes (a leading /biofeedback prefix is accepted and stripped, so it works behind a path mount):
  GET  /                    web app (web/)
  GET  /fonts/*             fonts
  GET  /api/sessions        session summaries, oldest first
  POST /api/sessions        {summary, beats} -> sessions.jsonl + raw/<id>.json
  POST /api/raw             a session's recording (strap packets, events) -> raw/<id>.strap.json.gz
  GET  /api/version         which version of the page this is
  GET  /api/settings        shared settings (resonance rate, ratio, length)
  POST /api/settings        replace settings
  GET  /api/sleep?days=N    nightly HRV + breathing rate from a sleep dashboard (optional)

Settings come from local.json next to this file (see local.example.json); BIOFEEDBACK_* environment variables win.
Sessions are saved in ./data unless "data" says otherwise.
"""
import gzip, hashlib, json, os, re, sys, urllib.request, datetime
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, 'web')
FONTS = os.path.join(WEB, 'fonts')
LOCAL = {}
if os.path.exists(os.path.join(HERE, 'local.json')):
    with open(os.path.join(HERE, 'local.json')) as f:
        LOCAL = json.load(f)
DATA = os.environ.get('BIOFEEDBACK_DATA') or LOCAL.get('data') or os.path.join(HERE, 'data')
SLEEP = os.environ.get('BIOFEEDBACK_SLEEP') or LOCAL.get('sleep')          # base URL; none = practice data only
SLEEP_BREATHING = LOCAL.get('sleep_breathing') or ['resp_rate']            # fields holding the night's breathing rate, best first
PORT = int(os.environ.get('BIOFEEDBACK_PORT') or LOCAL.get('port') or 8093)
MAX_BODY = 5_000_000

os.makedirs(os.path.join(DATA, 'raw'), exist_ok=True)
SESSIONS = os.path.join(DATA, 'sessions.jsonl')
SETTINGS = os.path.join(DATA, 'settings.json')


def version():
    try:                        # written when deploying from git
        with open(os.path.join(HERE, 'version.txt')) as f:
            return f.read().strip()
    except OSError:
        h = hashlib.sha256()
        for name in ('app.js', 'dsp.js', 'h10.js'):
            with open(os.path.join(WEB, name), 'rb') as f:
                h.update(f.read())
        return 'files-' + h.hexdigest()[:8]


def read_sessions():
    if not os.path.exists(SESSIONS):
        return []
    out = []
    with open(SESSIONS) as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB, **kw)

    def log_message(self, fmt, *args):
        if not self.path.startswith('/api/') or self.command != 'GET':
            sys.stderr.write('%s %s\n' % (self.command, fmt % args))

    def end_headers(self):
        # A reopened tab may skip revalidating and run old code from the cache, so only the fonts may be kept.
        self.send_header('Cache-Control', 'max-age=604800' if self.path.endswith('.woff2') else 'no-store')
        super().end_headers()

    def _strip(self):
        p = urlparse(self.path)
        path = p.path
        if path.startswith('/biofeedback'):
            path = path[len('/biofeedback'):] or '/'
        return path, parse_qs(p.query)

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n <= 0 or n > MAX_BODY:
            raise ValueError('bad length')
        return json.loads(self.rfile.read(n))

    def do_GET(self):
        path, q = self._strip()
        if path == '/api/sessions':
            return self._json(read_sessions())
        if path == '/api/session':   # one past session: its beats, and when the heart line was hidden if it was recorded
            sid = (q.get('id') or [''])[0]
            if not re.fullmatch(r'[\w-]{6,64}', sid):
                return self._json({'error': 'bad id'}, 400)
            raw = os.path.join(DATA, 'raw', sid)
            try:
                with open(raw + '.json') as f:
                    out = {'beats': json.load(f).get('beats') or []}
            except (OSError, ValueError):
                return self._json({'error': 'not found'}, 404)
            try:
                with gzip.open(raw + '.strap.json.gz', 'rt') as f:
                    rec = json.load(f)
                out.update({k: rec.get(k) for k in ('tPaced', 'end', 'events')})
            except (OSError, ValueError, EOFError):
                pass
            return self._json(out)
        if path == '/api/version':
            return self._json({'version': version()})
        if path == '/version.js':   # the version of the code the page is running, loaded along with it
            body = f'export default {json.dumps(version())};\n'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            return self.wfile.write(body)
        if path == '/api/settings':
            try:
                with open(SETTINGS) as f:
                    return self._json(json.load(f))
            except (OSError, ValueError):
                return self._json({})
        if path == '/api/sleep':
            if not SLEEP:
                return self._json({'rows': []})
            days = max(1, min(400, int((q.get('days') or ['90'])[0])))
            start = (datetime.date.today() - datetime.timedelta(days=days)).isoformat()
            try:
                with urllib.request.urlopen(f'{SLEEP}/api/timeline?start={start}&limit=2000', timeout=10) as r:
                    rows = json.load(r)
            except Exception as e:  # sleep dashboard down: the page shows practice data alone
                return self._json({'error': str(e), 'rows': []})
            rows = sorted(({'date': r['date'], 'hrv_rmssd': r.get('hrv_rmssd'), 'resting_hr': r.get('resting_hr'),
                            'resp_rate': next((r[k] for k in SLEEP_BREATHING if r.get(k) is not None), None)} for r in rows),
                          key=lambda r: r['date'])
            return self._json({'rows': rows})
        if path.startswith('/fonts/'):
            name = os.path.basename(path)
            fp = os.path.join(FONTS, name)
            if re.fullmatch(r'[\w.-]+\.woff2', name) and os.path.isfile(fp):
                with open(fp, 'rb') as f:
                    data = f.read()
                self.send_response(200)
                self.send_header('Content-Type', 'font/woff2')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            return self._json({'error': 'not found'}, 404)
        self.path = path
        return super().do_GET()

    def do_POST(self):
        path, _ = self._strip()
        # JSON only: a cross-site form or text/plain POST can't set this without a CORS preflight, which we never answer.
        if (self.headers.get('Content-Type') or '').split(';')[0].strip() != 'application/json':
            return self._json({'error': 'json only'}, 415)
        try:
            body = self._body()
        except (ValueError, json.JSONDecodeError):
            return self._json({'error': 'bad request'}, 400)
        if path == '/api/raw':
            sid = str(body.get('id') or '') if isinstance(body, dict) else ''
            if not re.fullmatch(r'[\w-]{6,64}', sid):
                return self._json({'error': 'bad id'}, 400)
            out = os.path.join(DATA, 'raw', sid + '.strap.json.gz')
            if not os.path.exists(out):
                tmp = out + '.tmp'
                with gzip.open(tmp, 'wt') as f:
                    json.dump(body, f, separators=(',', ':'))
                os.replace(tmp, out)
            return self._json({'ok': True})
        if path == '/api/sessions':
            s = body.get('summary') or {}
            sid = str(s.get('id') or '')
            if not re.fullmatch(r'[\w-]{6,64}', sid):
                return self._json({'error': 'bad id'}, 400)
            if any(x.get('id') == sid for x in read_sessions()):
                return self._json({'ok': True, 'duplicate': True})
            with open(os.path.join(DATA, 'raw', sid + '.json'), 'w') as f:
                json.dump({'summary': s, 'beats': body.get('beats') or [], 'blocks': body.get('blocks'),
                           'chest': body.get('chest')}, f)
            with open(SESSIONS, 'a') as f:
                f.write(json.dumps(s) + '\n')
            return self._json({'ok': True})
        if path == '/api/settings':
            if not isinstance(body, dict):
                return self._json({'error': 'bad request'}, 400)
            tmp = SETTINGS + '.tmp'
            with open(tmp, 'w') as f:
                json.dump(body, f, indent=1)
            os.replace(tmp, SETTINGS)
            return self._json({'ok': True})
        return self._json({'error': 'not found'}, 404)


if __name__ == '__main__':
    print(f'Heart Felt on http://127.0.0.1:{PORT}, data {DATA}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
