"""Resolve an OPML inventory offline without fetching or exporting its access URLs."""
import argparse,hashlib,hmac,json,os,pathlib,re,secrets,urllib.parse,xml.etree.ElementTree as ET
AUTH={'key','token','access_token','api_key','auth','authorization','access_key','password','secret'}
LIVE={'/anthropic/news':'anthropic-news','/anthropic/engineering':'anthropic-engineering'}
PUBLIC_SITE_ROUTES={('www.anthropic.com','/news'):'/anthropic/news',('www.anthropic.com','/engineering'):'/anthropic/engineering'}

def public_site_route(value):
 """Only exact public pages with a corresponding known route are conclusive."""
 if not value:return None
 try:
  url=urllib.parse.urlsplit(value)
  if url.scheme!='https' or url.username or url.password or url.query or url.fragment or url.port not in (None,443):return None
  return PUBLIC_SITE_ROUTES.get((url.hostname,url.path.rstrip('/')))
 except ValueError:return None
def boolean(value):
 if value.lower() in ('1','true','yes','on'):return True
 if value.lower() in ('0','false','no','off'):return False
 return None
def resolve(data,salt,mapping=None,namespaces=None,greenfield=False,legacy_hosts=None,new_host=None):
 legacy_hosts=legacy_hosts or {}
 if any(value not in ('rssbox','rsshub') for value in legacy_hosts.values()):raise ValueError('invalid-legacy-host-kind')
 if len(data)>4*1024*1024 or b'<!DOCTYPE' in data.upper():raise ValueError('opml-size-or-doctype')
 root=ET.fromstring(data);body=root.find('body')
 if body is None:raise ValueError('missing-opml-body')
 mapping=mapping or {};namespaces=set(namespaces or ());records=[];auth_values=set()
 def walk(node,categories):
  for outline in node.findall('outline'):
   raw=outline.attrib.get('xmlUrl') or outline.attrib.get('xmlurl')
   title=outline.attrib.get('text',outline.attrib.get('title',''))
   if not raw:walk(outline,categories+[title]);continue
   ref='item-'+str(len(records)+1).zfill(4);u=urllib.parse.urlsplit(raw);query=urllib.parse.parse_qsl(u.query,keep_blank_values=True)
   auth_values.update(v for k,v in query if k.lower() in AUTH and len(v)>=8)
   kind=legacy_hosts.get(u.hostname,'unknown');decoded=urllib.parse.unquote(u.path);full=[v for k,v in query if k.lower()=='fulltext'];fulltext=boolean(full[0]) if len(full)==1 else None
   path_hash=hashlib.sha256((str(u.hostname)+'\n'+u.path).encode()).hexdigest()
   # Routing handles bind semantic options, not old query authorization values.
   semantic=[(k,v) for k,v in query if k.lower() not in AUTH]
   handle=hmac.new(salt,json.dumps([path_hash,semantic],sort_keys=True).encode(),hashlib.sha256).hexdigest()[:32]
   source_key=None;canonical=None;state='local-metadata-required';legacy='unknown';namespace_known=False
   unsafe=bool(u.username or u.password or u.fragment or u.scheme!='https')
   unknown=[k for k,v in query if k.lower() not in AUTH|{'fulltext'}]
   if kind=='rssbox':legacy='proxy' if u.path.startswith('/rss/proxy/') else 'rss' if u.path.startswith('/rss/') else 'unknown'
   elif kind=='rsshub':
    legacy='route'
    unsafe=unsafe or bool(re.search(r'[?@#]|(?:token|password|secret|session|imap|inbox)',decoded,re.I))
    if not unsafe:
     canonical=decoded;namespace=decoded.strip('/').split('/')[0];namespace_known=namespace in namespaces
     source_key=LIVE.get(canonical);state='existing-live-adapter' if source_key else 'public-route-adapter-review'
   if greenfield and kind=='rssbox' and legacy in ('rss','proxy'):
    canonical=public_site_route(outline.attrib.get('htmlUrl') or outline.attrib.get('htmlurl'))
    if canonical:
     source_key=LIVE[canonical];state='existing-live-adapter';namespace_known=canonical.split('/')[1] in namespaces
    else:state='opml-origin-unresolved'
   local=mapping.get(ref) or mapping.get(path_hash) or {}
   if set(local)-{'source_key','fulltext'}:raise ValueError('unsanitized-sidecar')
   if local.get('source_key'):
    if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{1,79}',local['source_key']):raise ValueError('unsafe-source-reference')
    source_key=local['source_key'];state='existing-live-adapter' if source_key in LIVE.values() else 'mapped-adapter-review'
   if 'fulltext' in local:
    if type(local['fulltext']) is not bool:raise ValueError('invalid-local-preference')
    fulltext=local['fulltext']
   if unsafe:state='unsafe-route-manual-review';canonical=None;source_key=None
   if unknown:state='query-semantics-review'
   record={'ref':ref,'display_title':title,'category_path':categories,'source_key':source_key,'fulltext':fulltext,'fulltext_explicit':bool(full),'legacy_kind':legacy,'local_path_sha256':path_hash,'canonical_public_route':canonical,'namespace_known':namespace_known,'unknown_query_name_count':len(unknown),'old_auth_values_removed':sum(k.lower() in AUTH for k,v in query),'new_resource_handle':handle,'new_host':new_host,'state':state}
   records.append(record)
 walk(body,[])
 serialized=json.dumps(records,ensure_ascii=False)
 if any(value in serialized for value in auth_values):raise ValueError('auth-value-in-output-label')
 if legacy_hosts and re.search(r'https?://(?:'+ '|'.join(re.escape(host) for host in legacy_hosts) +r')(?=[:/?#"\s]|$)',serialized,re.I):raise ValueError('legacy-address-in-output-label')
 return records
def summary(records):
 return {'items':len(records),'rss':sum(x['legacy_kind']=='rss' for x in records),'proxy':sum(x['legacy_kind']=='proxy' for x in records),'direct_routes':sum(x['legacy_kind']=='route' for x in records),'explicit_fulltext_true':sum(x['fulltext_explicit'] and x['fulltext'] is True for x in records),'live_adapter_matches':sum(x['state']=='existing-live-adapter' for x in records),'canonical_routes_resolved':sum(x['canonical_public_route'] is not None for x in records),'local_metadata_required':sum(x['state']=='local-metadata-required' for x in records),'opml_origin_unresolved':sum(x['state']=='opml-origin-unresolved' for x in records),'query_semantics_review':sum(x['state']=='query-semantics-review' for x in records),'auth_values_removed':sum(x['old_auth_values_removed'] for x in records),'old_url_values_written':False,'network_calls':0}
def private_write(path,value):
 fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
 with os.fdopen(fd,'w') as f:json.dump(value,f,ensure_ascii=False,indent=2)
if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--opml',required=True);p.add_argument('--output-dir',required=True);p.add_argument('--mapping');p.add_argument('--rsshub-catalog');p.add_argument('--expect-items',type=int);p.add_argument('--salt-file');p.add_argument('--greenfield',action='store_true');p.add_argument('--rssbox-host');p.add_argument('--rsshub-host');p.add_argument('--new-host');args=p.parse_args()
 directory=pathlib.Path(args.output_dir);directory.mkdir(mode=0o700,parents=True,exist_ok=True)
 if directory.is_symlink() or directory.stat().st_uid!=os.getuid() or directory.stat().st_mode&0o077:raise PermissionError('private-output-directory-required')
 repository=pathlib.Path(__file__).resolve().parents[1]
 if directory.resolve()==repository or repository in directory.resolve().parents:raise PermissionError('private-output-outside-project-required')
 if any((directory/name).exists() for name in ('resolved.private.json','inventory.private.json','receipt.json')):raise FileExistsError('outputs-must-be-new')
 saltfile=pathlib.Path(args.salt_file) if args.salt_file else directory/'handle-salt'
 if not saltfile.exists():
  if args.salt_file:raise FileNotFoundError('existing-salt-required')
  fd=os.open(saltfile,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
  with os.fdopen(fd,'wb') as f:f.write(secrets.token_bytes(32))
 if saltfile.is_symlink() or saltfile.stat().st_uid!=os.getuid() or saltfile.stat().st_mode&0o077 or saltfile.stat().st_size<32:raise PermissionError('private-salt-required')
 mapping=json.loads(pathlib.Path(args.mapping).read_text()) if args.mapping else None
 namespaces=[x.name for x in pathlib.Path(args.rsshub_catalog).iterdir() if x.is_dir()] if args.rsshub_catalog else []
 hosts={host.lower():kind for host,kind in ((args.rssbox_host,'rssbox'),(args.rsshub_host,'rsshub')) if host}
 records=resolve(pathlib.Path(args.opml).read_bytes(),saltfile.read_bytes(),mapping,namespaces,greenfield=args.greenfield,legacy_hosts=hosts,new_host=args.new_host)
 if args.expect_items is not None and len(records)!=args.expect_items:raise ValueError('unexpected-item-count')
 private_write(directory/'resolved.private.json',records)
 inventory=[{**{k:r[k] for k in ('ref','display_title','category_path','fulltext','legacy_kind')},'source_key':r['source_key'] if r['state']=='existing-live-adapter' else None,'resource_handle':r['new_resource_handle']} for r in records]
 private_write(directory/'inventory.private.json',inventory)
 receipt=summary(records);private_write(directory/'receipt.json',receipt);print(json.dumps(receipt))
