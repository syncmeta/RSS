import argparse
import base64
from contextlib import closing
import datetime as dt
import gzip
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from xml.etree import ElementTree as ET


API = 'https://api.cloudflare.com/client/v4'
ATOM = 'http://www.w3.org/2005/Atom'
MAX_EXPORT = 128 * 1024 * 1024
MAX_OBJECT = 4 * 1024 * 1024
HEX64 = re.compile(r'[a-f0-9]{64}')


def request(url, *, headers=None, data=None, method=None, limit=MAX_OBJECT):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with urllib.request.urlopen(req, timeout=45) as response:
        result = response.read(limit + 1)
    if len(result) > limit:
        raise ValueError('response too large')
    return result


class Cloudflare:
    def __init__(self, config):
        self.account = os.environ['CLOUDFLARE_ACCOUNT_ID']
        self.headers = {'Authorization': 'Bearer ' + os.environ['CLOUDFLARE_API_TOKEN']}
        self.root = f'{API}/accounts/{self.account}'
        self.database = next(db['database_id'] for db in config['d1_databases'] if db['binding'] == 'STATE')
        self.bucket = next(b['bucket_name'] for b in config['r2_buckets'] if b['binding'] == 'ATOMS')

    def api(self, path, params):
        url = API + path if path == '/graphql' else self.root + path
        headers = {**self.headers, 'Content-Type': 'application/json'}
        payload = json.loads(request(url, headers=headers, data=json.dumps(params).encode()))
        if payload.get('success') is False or payload.get('errors'):
            raise ValueError('Cloudflare rejected operation: ' + path.rsplit('/', 1)[-1])
        return payload.get('result', payload.get('data'))

    def query(self, sql, params=()):
        [result] = self.api(f'/d1/database/{self.database}/query', {'sql': sql, 'params': params})
        if not result.get('success'):
            raise ValueError('D1 query failed')
        return result['results']

    def export(self):
        params = {'output_format': 'polling'}
        for _ in range(90):
            result = self.api(f'/d1/database/{self.database}/export', params)
            if result['status'] == 'complete':
                download = result['result']['signed_url']
                parsed = urllib.parse.urlparse(download)
                if parsed.scheme != 'https' or not (parsed.hostname or '').endswith('.r2.cloudflarestorage.com'):
                    raise ValueError('unexpected D1 export host')
                return request(download, limit=MAX_EXPORT)
            if result['status'] != 'active':
                raise ValueError('D1 export failed')
            params['current_bookmark'] = result['at_bookmark']
            time.sleep(2)
        raise TimeoutError('D1 export polling timed out')

    def object(self, key, *, data=None, limit=MAX_OBJECT):
        url = f'{self.root}/r2/buckets/{self.bucket}/objects/{urllib.parse.quote(key, safe="")}'
        headers = dict(self.headers)
        if data is not None:
            headers.update({'Content-Type': 'application/gzip', 'Cache-Control': 'no-store'})
        return request(url, headers=headers, data=data, method='PUT' if data is not None else 'GET', limit=limit)


def health(cloud):
    now = int(time.time() * 1000)
    [status] = cloud.query('''
        SELECT
          (SELECT count(*) FROM dp_archive
            WHERE state='dead' AND error IN ('denied','integrity')) AS "archive-needs-review",
          (SELECT count(*) FROM dp_archive
            WHERE state IN ('ready','running','dead') AND attempts>=5
              AND (error='retry' OR state='running')) AS "archive-prolonged-retry",
          (SELECT count(*) FROM dp_archive
            WHERE state='ready' AND next_ms BETWEEN 1 AND ?-1800000) AS "archive-overdue",
          (SELECT count(*) FROM dp_job j JOIN dp_feed f ON f.handle=j.feed
            WHERE f.enabled=1 AND j.state='dead') AS "source-stopped",
          (SELECT count(*) FROM dp_control c LEFT JOIN dp_scheduler_status s USING(role)
            WHERE c.role IN ('fetch','archive','translation') AND c.paused=0
              AND COALESCE(s.last_attempt_ms,0)<?-5400000) AS "scheduler-stalled",
          (SELECT count(*) FROM dp_scheduler_status
            WHERE role='archive' AND last_error LIKE 'publication-feed-write:%'
              AND COALESCE(last_success_ms,0)<?-1800000) AS "publication-blocked"
    ''', (now, now, now))
    return {kind: count for kind, count in status.items() if count}


def usage(cloud, start, end):
    if end <= start:
        raise ValueError('invalid D1 measurement window')
    data = cloud.api('/graphql', {'query': '''
        query($account:String!,$database:String!,$start:Time!,$end:Time!) {
          viewer { accounts(filter:{accountTag:$account}) {
            d1AnalyticsAdaptiveGroups(limit:1,filter:{databaseId:$database,datetime_geq:$start,datetime_lt:$end}) {
              sum { rowsRead rowsWritten }
            }
          } }
        }
    ''', 'variables': {'account': cloud.account, 'database': cloud.database,
                      'start': start.isoformat().replace('+00:00', 'Z'),
                      'end': end.isoformat().replace('+00:00', 'Z')}})
    rows = data['viewer']['accounts'][0]['d1AnalyticsAdaptiveGroups']
    if len(rows) != 1:
        raise ValueError('D1 analytics missing for window')
    return rows[0]['sum']


def cos_bucket(config, credentials, sdk_path):
    if sdk_path:
        sys.path.insert(0, str(sdk_path))
    from qcloud_cos import CosConfig, CosS3Client
    credential = json.loads(credentials.read_text())
    if credential['kind'] != 'scoped-cam-key' or credential['scopeSha256'] != config['COS_SCOPE_SHA256']:
        raise ValueError('COS backup needs the scoped publisher key')
    return CosS3Client(CosConfig(Region='ap-guangzhou', SecretId=credential['id'], SecretKey=credential['key'],
                                Timeout=45)), config['COS_BUCKET']


def cos_read(client, bucket, key, limit=MAX_OBJECT):
    body = client.get_object(Bucket=bucket, Key=key)['Body'].get_raw_stream()
    try:
        data = body.read(limit + 1)
        if len(data) > limit:
            raise ValueError('COS object too large')
        return data
    finally:
        body.close()


def restore_database(snapshot):
    with gzip.GzipFile(fileobj=BytesIO(snapshot)) as stream:
        sql = stream.read(MAX_EXPORT + 1)
    if len(sql) > MAX_EXPORT:
        raise ValueError('D1 snapshot too large')
    restored = sqlite3.connect(':memory:')
    restored.row_factory = sqlite3.Row
    try:
        restored.executescript(sql.decode('utf-8'))
        if restored.execute('PRAGMA quick_check').fetchone()[0] != 'ok' or restored.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('D1 snapshot failed integrity checks')
        return restored
    except Exception:
        restored.close()
        raise


def verify_feed(restored, cloud, client, bucket, prefix, source, public_origin):
    feed = restored.execute('''
        SELECT f.token_hash, p.object_key FROM dp_feed f JOIN dp_publication p ON p.feed=f.handle
        WHERE f.source_ref=? AND f.enabled=1 AND f.token_hash=p.capability
    ''', (source,)).fetchone()
    if not feed or not HEX64.fullmatch(feed['token_hash']) or not re.fullmatch(r'o/[a-f0-9]{64}', feed['object_key']):
        raise ValueError('published feed mapping missing from backup')

    def verified_object(key):
        backup = cloud.object(key)
        if 'o/' + hashlib.sha256(backup).hexdigest() != key or backup != cos_read(client, bucket, prefix + key):
            raise ValueError('backup payload differs between R2 and COS')
        return backup

    archived = ET.fromstring(verified_object(feed['object_key']))
    archived_entries = archived.findall(f'{{{ATOM}}}entry')
    article_ids = [entry.findtext(f'{{{ATOM}}}id') for entry in archived_entries]
    if not article_ids or len(article_ids) != len(set(article_ids)) or None in article_ids:
        raise ValueError('invalid restored Atom entry IDs')
    feed_url = public_origin.rstrip('/') + '/feeds/' + feed['token_hash'] + '.atom'
    ET.SubElement(archived, f'{{{ATOM}}}link', {'rel': 'self', 'type': 'application/atom+xml', 'href': feed_url})
    regenerated = ET.fromstring(ET.tostring(archived, encoding='utf-8'))
    restored_ids = [entry.findtext(f'{{{ATOM}}}id') for entry in regenerated.findall(f'{{{ATOM}}}entry')]
    live = request(feed_url, headers={'Accept-Encoding': 'gzip'})
    visible = ET.fromstring(gzip.decompress(live) if live.startswith(b'\x1f\x8b') else live)
    actual_ids = [entry.findtext(f'{{{ATOM}}}id') for entry in visible.findall(f'{{{ATOM}}}entry')]
    if restored_ids != actual_ids or not any(link.get('rel') == 'self' and link.get('href') == feed_url
                                             for link in visible.findall(f'{{{ATOM}}}link')):
        raise ValueError('restored Atom differs from the subscribed feed')

    titles = {e.findtext(f'{{{ATOM}}}id'): e.findtext(f'{{{ATOM}}}title') for e in archived_entries}
    translations = restored.execute('''
        SELECT r.wire_id,t.content_hash,t.output_key FROM dp_feed f JOIN dp_revision r ON r.feed=f.handle
        JOIN dp_translation t USING(content_hash) JOIN dp_archive a ON a.object_key=t.output_key
        WHERE f.source_ref=? AND t.state='done' AND a.state='done' ORDER BY a.rowid DESC
    ''', (source,))
    for title in translations:
        if title['wire_id'] in titles:
            translation = json.loads(verified_object(title['output_key']))
            if translation['source'] == title['content_hash'] and translation['title'] == titles[title['wire_id']]:
                return {'source': source, 'entry_ids_matched': len(restored_ids), 'translation_verified': True}
    raise ValueError('restored translation did not match a visible article')


def backup(cloud, config, args):
    client, bucket = cos_bucket(config, args.cos_key, args.cos_sdk)
    prefix = config['COS_PREFIX']
    today = dt.datetime.now(dt.timezone.utc).date()
    filename = f'd1-{today.weekday()}.sql.gz'
    r2_key = 'archive/recovery/' + filename
    cos_key = prefix + 'o/recovery/' + filename
    snapshot = gzip.compress(cloud.export(), compresslevel=6, mtime=0)
    checksum = hashlib.sha256(snapshot).hexdigest()
    with closing(restore_database(snapshot)) as restored:
        feeds = restored.execute('SELECT count(*) FROM dp_feed WHERE enabled=1').fetchone()[0]
        if not feeds:
            raise ValueError('D1 export contains no enabled feeds')
    cloud.object(r2_key, data=snapshot)
    client.put_object(Bucket=bucket, Key=cos_key, Body=snapshot, ContentType='application/gzip',
                      CacheControl='no-store', ContentMD5=base64.b64encode(hashlib.md5(snapshot).digest()).decode(),
                      Metadata={'x-cos-meta-sha256': checksum, 'x-cos-meta-captured-utc': today.isoformat()})
    r2 = cloud.object(r2_key, limit=MAX_EXPORT)
    cos = cos_read(client, bucket, cos_key, MAX_EXPORT)
    if any(hashlib.sha256(data).hexdigest() != checksum for data in (r2, cos)):
        raise ValueError('D1 backup readback checksum mismatch')
    receipt = {'date_utc': today.isoformat(), 'verified_copies': 2, 'bytes': len(snapshot), 'enabled_feeds': feeds}
    if args.exercise:
        public_origin = args.public_origin or config['COS_PUBLIC_ORIGIN']
        endpoint = urllib.parse.urlsplit(public_origin)
        if endpoint.scheme != 'https' or not endpoint.hostname or endpoint.path not in ('', '/') or any(
            (endpoint.username, endpoint.password, endpoint.query, endpoint.fragment)
        ):
            raise ValueError('restore exercise requires an HTTPS reading origin')
        with closing(restore_database(r2)) as restored:
            receipt.update(verify_feed(restored, cloud, client, bucket, prefix, args.exercise, public_origin))
    return receipt


def utc(value):
    parsed = dt.datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise argparse.ArgumentTypeError('use an explicit timezone')
    return parsed.astimezone(dt.timezone.utc)


def main():
    parser = argparse.ArgumentParser(description='Maintain the private RSS pipeline')
    parser.add_argument('--config', type=Path, required=True, help='private production Wrangler JSON')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('health')
    measure = commands.add_parser('usage')
    measure.add_argument('--start', required=True, type=utc)
    measure.add_argument('--end', required=True, type=utc)
    snapshot = commands.add_parser('backup')
    snapshot.add_argument('--cos-key', required=True, type=Path)
    snapshot.add_argument('--cos-sdk', type=Path)
    snapshot.add_argument('--exercise', metavar='SOURCE_REF')
    snapshot.add_argument('--public-origin', help='override COS_PUBLIC_ORIGIN for the restore exercise')
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text())
        cloud = Cloudflare(config)
        if args.command == 'health':
            result = health(cloud)
        elif args.command == 'usage':
            result = usage(cloud, args.start, args.end)
        else:
            result = backup(cloud, config['vars'], args)
        print(json.dumps(result, ensure_ascii=False))
    except urllib.error.HTTPError as error:
        parser.exit(1, f'RSS operation failed with HTTP {error.code}\n')
    except (ValueError, TimeoutError) as error:
        parser.exit(1, f'RSS operation failed: {error}\n')
    except sqlite3.Error:
        parser.exit(1, 'RSS operation failed: SQLite could not restore snapshot\n')
    except Exception as error:
        parser.exit(1, f'RSS operation failed: {type(error).__name__}\n')


if __name__ == '__main__':
    main()
