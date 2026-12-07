"""Claim and return RSS translation work from the user's own execution host."""

import json
import os
from pathlib import Path
import re
import sqlite3
from contextlib import closing
import urllib.parse
import urllib.request

from runtime import MARKER, TerminalFailure, chunks, markdown, protect, restore

MAX_SOURCE_CHARS = 60_000


class ResultJournal:
    """Private SQLite receipt for one executor; caller runs a single consumer."""

    def __init__(self, path):
        self.path = Path(path)
        parent = self.path.parent
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if parent.is_symlink() or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o077:
            raise PermissionError('private-journal-directory-required')
        if self.path.is_symlink():
            raise PermissionError('private-journal-file-required')
        if not self.path.exists():
            os.close(os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute('PRAGMA application_id=1381192530')
                db.execute('CREATE TABLE result (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)')
        if self.path.stat().st_uid != os.getuid() or self.path.stat().st_mode & 0o077:
            raise PermissionError('private-journal-file-required')
        with closing(sqlite3.connect(self.path)) as db:
            if db.execute('PRAGMA application_id').fetchone()[0] != 1381192530:
                raise ValueError('foreign-journal')

    def get(self):
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute('SELECT data FROM result WHERE id=1').fetchone()
        return json.loads(row[0]) if row else None

    def save(self, result):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('PRAGMA synchronous=FULL')
            db.execute('INSERT INTO result VALUES(1,?)', (json.dumps(result, ensure_ascii=False),))

    def clear(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('DELETE FROM result WHERE id=1')


class RejectRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class WorkerBridge:
    """Uses an RSS-only credential. The translation provider is supplied locally."""

    def __init__(self, endpoint, token):
        url = urllib.parse.urlsplit(endpoint)
        if (url.scheme != 'https' or not url.hostname or url.username or url.password
                or url.port not in (None, 443) or url.path != '/v1/work' or url.query or url.fragment):
            raise ValueError('invalid-worker-endpoint')
        if not re.fullmatch(r'[A-Za-z0-9_-]{43}', token):
            raise ValueError('invalid-worker-credential')
        self.endpoint = endpoint
        self.token = token
        self.opener = urllib.request.build_opener(RejectRedirect())

    def call(self, command):
        data = json.dumps(command, ensure_ascii=False).encode()
        if len(data) > 240_000:
            raise ValueError('translation-result-too-large')
        request = urllib.request.Request(self.endpoint, method='POST', data=data, headers={
            'Authorization': 'Bearer ' + self.token,
            'Content-Type': 'application/json',
        })
        with self.opener.open(request, timeout=15) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
        if len(raw) > 2 * 1024 * 1024:
            raise ValueError('translation-job-too-large')
        return json.loads(raw)


def atom_value(node):
    if isinstance(node, str):
        return node
    if isinstance(node, dict) and isinstance(node.get('#text'), str):
        value = node['#text']
        return markdown(value) if node.get('@_type') == 'html' else value
    return ''


def translate_field(value, translate, remaining):
    protected, replacements = protect(value)
    translated = []
    for piece in chunks(protected):
        if remaining[0] <= 0:
            raise TerminalFailure('job-call-limit')
        remaining[0] -= 1
        result = translate(piece)
        if (not isinstance(result, str) or not result.strip()
                or MARKER.findall(result) != MARKER.findall(piece)
                or len(result) > len(piece) * 6 + 1000):
            raise TerminalFailure('invalid-translation')
        translated.append(result)
    return restore(''.join(translated), replacements)


def build_result(job, translate, max_calls=8):
    if not 1 <= max_calls <= 34:
        raise ValueError('job-call-limit')
    source = job['source']
    title = atom_value(source.get('title')).strip()
    body = (atom_value(source.get('content')) or atom_value(source.get('summary'))).strip()
    if not title or not body or len(body) > MAX_SOURCE_CHARS:
        raise TerminalFailure('unsupported-source-content')
    remaining = [max_calls]
    return {
        'op': 'finish', 'contentHash': job['contentHash'], 'lease': job['lease'],
        'title': translate_field(title, translate, remaining),
        'text': translate_field(body, translate, remaining),
    }


def work_once(bridge, translate, journal, max_calls=8):
    """A host-local journal stores a completed result before network I/O.

    journal implements get(), save(result), clear() over a private durable file.
    If the process dies during a model call, the Worker lease is left to expire.
    If it dies during final delivery, the saved result is sent with the same lease.
    """
    result = journal.get()
    if result is None:
        job = bridge.call({'op': 'claim'})
        if job is None:
            return 'idle'
        try:
            result = build_result(job, translate, max_calls=max_calls)
            journal.save(result)
        except Exception:
            bridge.call({'op': 'uncertain', 'contentHash': job['contentHash'], 'lease': job['lease']})
            return 'held'
    reply = bridge.call(result)
    if reply.get('accepted') is not True:
        return 'held'
    journal.clear()
    return 'archived-queue'
