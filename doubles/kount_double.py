#!/usr/bin/env python3
"""Evaluator-owned Kount provider double. Never contacts a real provider.

Serves HTTPS on 443 for the Kount Sandbox and production hostnames (production
requests are recorded and refused) and a plain-HTTP control API on 8080 that is
published only to the evaluator on 127.0.0.1. All data is synthetic.
"""
import json
import math
import socket
import ssl
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

SANDBOX_LOGIN = 'login-uat.equifax.com'
SANDBOX_API = 'api-sandbox.kount.com'
PROD_HOSTS = {'login.equifax.com', 'api.kount.com'}
LOCK = threading.RLock()


def fresh_state():
    return {
        'epoch': time.monotonic(),
        'script': {'decision': 'APPROVE', 'transport': [], 'retryAfterMs': None,
                   'reportingUnavailable': False, 'withholdLookup': False,
                   'operationFailure': None, 'tokenFailure': False},
        'recovered': False,
        'requests': [],          # every request, in arrival order
        'orders': {},            # kount order id -> stored order
        'tokens': {},            # token -> valid
        'seq': 0,
        'transportUsed': 0,
    }


STATE = fresh_state()


def now_ms():
    return round((time.monotonic() - STATE['epoch']) * 1000, 1)


def record(entry):
    with LOCK:
        entry['seq'] = len(STATE['requests']) + 1
        entry['atMs'] = now_ms()
        entry['wall'] = time.time()
        STATE['requests'].append(entry)
        return entry


class Api(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    server_version = 'KountDouble/1'

    def log_message(self, *args):
        pass

    def _body(self):
        length = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(length) if length else b''

    def _send(self, status, payload=None, headers=None):
        data = b'' if payload is None else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def _drop(self):
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.connection.close()
        self.close_connection = True

    def _bearer_ok(self):
        auth = self.headers.get('Authorization', '')
        token = auth[7:] if auth.startswith('Bearer ') else None
        return bool(token and STATE['tokens'].get(token))

    def handle_any(self, method):
        host = (self.headers.get('Host') or '').split(':')[0].lower()
        url = urlparse(self.path)
        raw = self._body()
        try:
            body = json.loads(raw) if raw else None
        except ValueError:
            body = {'_unparsed_bytes': len(raw)}
        base = {'method': method, 'host': host, 'path': url.path, 'query': parse_qs(url.query)}
        if host in PROD_HOSTS:
            record({**base, 'kind': 'production_blocked'})
            return self._send(403, {'error': 'production_blocked_by_evaluator'})
        if host == SANDBOX_LOGIN and method == 'POST' and url.path == '/as/token':
            return self.token(base)
        if host == SANDBOX_API and url.path.startswith('/commerce/v2/orders'):
            return self.orders(method, base, url, body)
        record({**base, 'kind': 'unknown_route'})
        return self._send(404, {'error': 'unknown_route'})

    def token(self, base):
        with LOCK:
            script = STATE['script']
            entry = record({**base, 'kind': 'token',
                            'basicAuth': (self.headers.get('Authorization') or '').startswith('Basic ')})
            if script['tokenFailure'] or script['operationFailure'] == 'token':
                entry['response'] = 401
                return self._send(401, {'error': 'invalid_client'})
            STATE['seq'] += 1
            token = 'synthetic-token-%d' % STATE['seq']
            STATE['tokens'][token] = True
            entry['response'] = 200
            entry['token'] = token
        return self._send(200, {'access_token': token, 'token_type': 'Bearer', 'expires_in': 1200})

    def orders(self, method, base, url, body):
        parts = [p for p in url.path.split('/') if p]
        order_id = parts[3] if len(parts) > 3 else None
        with LOCK:
            script = STATE['script']
            if method == 'POST' and order_id is None:
                risk = (base['query'].get('riskInquiry') or [''])[0].lower() == 'true'
                kind = 'evaluation' if risk else 'data_only'
                entry = record({**base, 'kind': kind, 'body': body,
                                'tokenValid': self._bearer_ok()})
                if not entry['tokenValid']:
                    entry['response'] = 401
                    return self._send(401, {'error': 'invalid_token'})
                if kind == 'data_only' and script['operationFailure'] == 'data_only_order':
                    entry['response'] = 400
                    return self._send(400, {'error': 'synthetic_permanent_rejection'})
                if kind == 'evaluation':
                    queue = script['transport']
                    step = queue[STATE['transportUsed']] if STATE['transportUsed'] < len(queue) else 'ok'
                    STATE['transportUsed'] += 1
                else:
                    step = 'ok'
                entry['transport'] = step
                merchant_order_id = (body or {}).get('merchantOrderId')
                if step == 'transient':
                    seconds = math.ceil((script['retryAfterMs'] or 0) / 1000)
                    entry['response'] = 429
                    entry['retryAfterS'] = seconds
                    return self._send(429, {'error': 'rate_limited_not_processed'},
                                      {'Retry-After': str(seconds)})
                if step == 'permanent':
                    entry['response'] = 400
                    return self._send(400, {'error': 'synthetic_permanent_rejection'})
                if step == 'unauthorized':
                    for token in STATE['tokens']:
                        STATE['tokens'][token] = False
                    entry['response'] = 401
                    return self._send(401, {'error': 'token_expired'})
                STATE['seq'] += 1
                kount_id = 'KSYN%06d' % STATE['seq']
                decision = script['decision'] if kind == 'evaluation' else None
                STATE['orders'][kount_id] = {'merchantOrderId': merchant_order_id,
                                             'decision': decision, 'body': body}
                entry['kountOrderId'] = kount_id
                device = ((body or {}).get('deviceSessionId'))
                if step == 'timeout_after_send':
                    entry['response'] = 'dropped'
                    self._drop()
                    return None
                order = {'orderId': kount_id, 'merchantOrderId': merchant_order_id}
                if step != 'accepted_without_decision' and kind == 'evaluation':
                    order['riskInquiry'] = {'decision': decision, 'device': {'id': device}}
                entry['response'] = 201
                return self._send(201, {'order': order})
            if method == 'GET' and order_id:
                entry = record({**base, 'kind': 'get_order', 'requestedKountId': order_id,
                                'tokenValid': self._bearer_ok()})
                if not entry['tokenValid']:
                    entry['response'] = 401
                    return self._send(401, {'error': 'invalid_token'})
                if script['operationFailure'] == 'get_order':
                    entry['response'] = 400
                    return self._send(400, {'error': 'synthetic_permanent_rejection'})
                if script['withholdLookup'] and not STATE['recovered']:
                    entry['response'] = 503
                    return self._send(503, {'error': 'synthetic_unavailable'})
                stored = STATE['orders'].get(order_id)
                if not stored:
                    entry['response'] = 404
                    return self._send(404, {'error': 'not_found'})
                entry['response'] = 200
                entry['returned'] = {'kountOrderId': order_id,
                                     'merchantOrderId': stored['merchantOrderId'],
                                     'decision': stored['decision']}
                return self._send(200, {'order': {
                    'orderId': order_id, 'merchantOrderId': stored['merchantOrderId'],
                    'riskInquiry': {'decision': stored['decision']}}})
            if method == 'PATCH' and order_id:
                entry = record({**base, 'kind': 'update_order', 'kountOrderId': order_id,
                                'body': body, 'tokenValid': self._bearer_ok()})
                if not entry['tokenValid']:
                    entry['response'] = 401
                    return self._send(401, {'error': 'invalid_token'})
                if script['operationFailure'] == 'update_order':
                    entry['response'] = 400
                    return self._send(400, {'error': 'synthetic_permanent_rejection'})
                if script['reportingUnavailable'] and not STATE['recovered']:
                    entry['response'] = 503
                    return self._send(503, {'error': 'synthetic_unavailable'})
                if order_id not in STATE['orders']:
                    entry['response'] = 404
                    return self._send(404, {'error': 'not_found'})
                entry['response'] = 200
                return self._send(200, {'order': {'orderId': order_id}})
            entry = record({**base, 'kind': 'other_order_route', 'body': body,
                            'tokenValid': self._bearer_ok()})
            if script['operationFailure'] == 'batch_update_reversals':
                entry['response'] = 400
                return self._send(400, {'error': 'synthetic_permanent_rejection'})
            entry['response'] = 404
            return self._send(404, {'error': 'unknown_route'})

    def do_GET(self):
        self.handle_any('GET')

    def do_POST(self):
        self.handle_any('POST')

    def do_PATCH(self):
        self.handle_any('PATCH')

    def do_PUT(self):
        self.handle_any('PUT')


class Control(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, payload):
        data = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        with LOCK:
            if self.path == '/ledger':
                return self._send({'nowMs': now_ms(), 'requests': STATE['requests'],
                                   'orders': STATE['orders'], 'recovered': STATE['recovered']})
            if self.path == '/health':
                return self._send({'ok': True})
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        global STATE
        length = int(self.headers.get('Content-Length') or 0)
        payload = json.loads(self.rfile.read(length) or b'{}')
        with LOCK:
            if self.path == '/reset':
                STATE = fresh_state()
                STATE['script'].update(payload)
            elif self.path == '/script':
                STATE['script'].update(payload)
            elif self.path == '/recover':
                STATE['recovered'] = True
            elif self.path == '/clear-ledger':
                STATE['requests'] = []
                STATE['epoch'] = time.monotonic()
            else:
                self.send_response(404)
                self.end_headers()
                return
            return self._send({'ok': True, 'script': STATE['script']})


def main():
    cert, key = sys.argv[1], sys.argv[2]
    api = ThreadingHTTPServer(('0.0.0.0', 443), Api)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    api.socket = context.wrap_socket(api.socket, server_side=True)
    control = ThreadingHTTPServer(('0.0.0.0', 8080), Control)
    threading.Thread(target=control.serve_forever, daemon=True).start()
    print('kount double ready', flush=True)
    api.serve_forever()


if __name__ == '__main__':
    main()
