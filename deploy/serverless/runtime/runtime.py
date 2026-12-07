"""Private, durable RSS translation executor. No login or live model by default."""
import asyncio, collections, hashlib, html, importlib.util, json, os, pathlib, re, sqlite3, threading, time, uuid
import urllib.request, urllib.parse
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

_path=pathlib.Path(__file__).with_name('translation_integrity.py')
_spec=importlib.util.spec_from_file_location('rss_existing_integrity',_path)
_integrity=importlib.util.module_from_spec(_spec);_spec.loader.exec_module(_integrity)
MARKER=re.compile(r'\[\[RSS_PRIVATE_[a-f0-9]{16}_\d+\]\]')
PROTECTED=re.compile(r'```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[[^\]\n]*\]\([^\n]*?\)|https?://[^\s<>]+')
digest=lambda value:hashlib.sha256(value.encode()).hexdigest()
class RetryableBeforeAcceptance(Exception):pass
class TerminalFailure(Exception):pass

def protect(value):
    if MARKER.search(value):raise ValueError('reserved-marker')
    salt=digest(value)[:16];mapping={}
    def replace(m):
        token='[[RSS_PRIVATE_'+salt+'_'+str(len(mapping))+']]';mapping[token]=m.group();return token
    return PROTECTED.sub(replace,value),mapping

def chunks(value,size=1800):
    if not 128<=size<=4000:raise ValueError('chunk-size')
    result=[];pending=''
    for atom in re.split('('+MARKER.pattern+')',value):
        while atom:
            room=size-len(pending)
            if MARKER.fullmatch(atom):
                if len(atom)>room:result.append(pending);pending=''
                pending+=atom;break
            if not room:result.append(pending);pending='';continue
            take=min(room,len(atom))
            if take<len(atom):
                boundary=max(atom.rfind('\n',0,take),atom.rfind(' ',0,take))
                if boundary>take//2:take=boundary+1
            pending+=atom[:take];atom=atom[take:]
    if pending:result.append(pending)
    return result

def restore(value,mapping):
    expected=list(mapping)
    if MARKER.findall(value)!=expected:raise ValueError('protected-block-order')
    return MARKER.sub(lambda m:mapping[m.group()],value)

class Markdown(HTMLParser):
    def __init__(self,base=''):super().__init__(convert_charrefs=True);self.parts=[];self.skip=0;self.pre=0;self.anchors=[];self.base=base
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag in ('script','style','noscript'):self.skip+=1
        if self.skip:return
        if tag in ('p','div','section','article','h1','h2','h3','li','br'):self.parts.append('\n\n')
        if tag=='pre':self.pre+=1;self.parts.append('\n```\n')
        if tag=='code' and not self.pre:self.parts.append('`')
        if tag=='a':
            href=urllib.parse.urljoin(self.base,attrs.get('href',''));safe=urllib.parse.urlsplit(href).scheme in ('http','https');self.anchors.append(href if safe else '');self.parts.append('[' if safe else '')
    def handle_endtag(self,tag):
        if tag in ('script','style','noscript') and self.skip:self.skip-=1;return
        if self.skip:return
        if tag=='pre':self.pre=max(0,self.pre-1);self.parts.append('\n```\n')
        if tag=='code' and not self.pre:self.parts.append('`')
        if tag=='a' and self.anchors:
            href=self.anchors.pop()
            if href:self.parts.append(']('+href+')')
        if tag in ('p','div','section','article','h1','h2','h3','li'):self.parts.append('\n\n')
    def handle_data(self,text):
        if not self.skip:self.parts.append(text)
def markdown(value,base=''):
    parser=Markdown(base);parser.feed(value);return re.sub(r'\n{3,}','\n\n',''.join(parser.parts)).strip()

def parse_atom(data):
    if len(data)>2*1024*1024 or b'<!DOCTYPE' in data.upper():raise ValueError('feed-boundary')
    root=ET.fromstring(data);ns='{http://www.w3.org/2005/Atom}';items=[]
    if root.tag!=ns+'feed':raise ValueError('canonical-atom-required')
    for e in root.findall(ns+'entry')[:24]:
        identity=e.findtext(ns+'id');title=e.findtext(ns+'title') or '';content=e.find(ns+'content');summary=e.find(ns+'summary');link=e.find(ns+'link')
        node=content if content is not None else summary
        body=(node.text or '') if node is not None else ''
        if node is not None and node.attrib.get('type')=='xhtml':
            fragment=ET.fromstring(ET.tostring(node))
            for child in fragment.iter():child.tag=child.tag.rsplit('}',1)[-1]
            body=''.join(ET.tostring(child,encoding='unicode') for child in fragment)
        if node is not None and node.attrib.get('type') in ('html','xhtml'):body=markdown(body,link.attrib.get('href','') if link is not None else '')
        if not identity or not title or not body:continue
        items.append({'id':identity,'title':title,'body':body,'link':link.attrib.get('href','') if link is not None else '',
                      'published':e.findtext(ns+'published') or e.findtext(ns+'updated'),'updated':e.findtext(ns+'updated')})
    return items

def fetch_public(url,allow_local=False):
    u=urllib.parse.urlsplit(url)
    allowed=u.scheme=='https' and u.hostname in ('github.com','www.anthropic.com') and not(u.query or u.fragment or u.username or u.password or u.port)
    if allow_local:allowed=allowed or (u.scheme=='http' and u.hostname=='127.0.0.1' and not(u.username or u.password))
    if not allowed:raise ValueError('public-upstream-not-allowed')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args,**kwargs):return None
    with urllib.request.build_opener(NoRedirect()).open(urllib.request.Request(url,headers={'User-Agent':'RSSPrivateExecutor/1.0'}),timeout=15) as r:
        if r.status!=200:raise ValueError('upstream-status')
        data=r.read(2*1024*1024+1)
    if len(data)>2*1024*1024:raise ValueError('upstream-size')
    return data

SCHEMA='''
CREATE TABLE IF NOT EXISTS revision(item_id TEXT,rev TEXT,title TEXT,body TEXT,link TEXT,published TEXT,updated TEXT,mapping TEXT,eligible INTEGER,wire_id TEXT,feed_key TEXT,PRIMARY KEY(item_id,rev));
CREATE TABLE IF NOT EXISTS current(item_id TEXT PRIMARY KEY,rev TEXT);
CREATE TABLE IF NOT EXISTS chunk(key TEXT PRIMARY KEY,input TEXT,output TEXT,state TEXT,attempts INTEGER DEFAULT 0,next_at REAL DEFAULT 0,lease REAL,owner TEXT,error TEXT);
CREATE TABLE IF NOT EXISTS part(item_id TEXT,rev TEXT,position INTEGER,key TEXT,PRIMARY KEY(item_id,rev,position));
CREATE TABLE IF NOT EXISTS budget(day TEXT,key TEXT,attempt INTEGER,PRIMARY KEY(day,key,attempt));
CREATE TABLE IF NOT EXISTS feed(feed_key TEXT PRIMARY KEY,wire_id TEXT);
'''
class Queue:
    def __init__(self,path,clock=time.time):
        self.path=pathlib.Path(path);self.clock=clock;self.lock=threading.Lock();self.path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        if self.path.parent.stat().st_uid!=os.getuid() or self.path.parent.stat().st_mode&0o077 or self.path.parent.is_symlink() or self.path.is_symlink():raise PermissionError('private-state-directory-required')
        if self.path.exists():
            if self.path.stat().st_uid!=os.getuid() or self.path.stat().st_mode&0o077:raise PermissionError('private-state-file-required')
            check=sqlite3.connect(self.path.as_uri()+'?mode=ro',uri=True)
            try:
                if check.execute('PRAGMA application_id').fetchone()[0]!=0x52535351:raise ValueError('foreign-database')
            finally:check.close()
        else:os.close(os.open(self.path,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600))
        self.db=sqlite3.connect(self.path,check_same_thread=False,isolation_level=None);self.db.row_factory=sqlite3.Row
        self.db.execute('PRAGMA application_id=1381192529');self.db.execute('PRAGMA journal_mode=WAL');self.db.execute('PRAGMA synchronous=FULL');self.db.executescript(SCHEMA)
    def close(self):self.db.close()
    def ingest(self,item,locale='zh-CN',prompt='full-v1',size=1800,feed_key='default',feed_identity=None):
        if not all(isinstance(item.get(k),str) and item[k] for k in ('id','title','body','published','updated')):raise ValueError('incomplete-item')
        if len(item['body'])>512000:raise ValueError('input-size')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,80}',feed_key):raise ValueError('feed-key')
        item={**item,'wire_id':item['id'],'id':digest(json.dumps([feed_key,item['id']]))}
        rev=digest(json.dumps([item['title'],item['body'],locale,prompt],ensure_ascii=False))
        try:
            protected,mapping=protect(item['body']);title,tmap=protect(item['title']);mapping.update(tmap);parts=[(-1,title)]+list(enumerate(chunks(protected,size)));eligible=len(item['body'])<=60000 and len(parts)<=33
        except ValueError:
            if not MARKER.search(item['body']+item['title']):raise
            mapping={};parts=[];eligible=False
        with self.lock,self.db:
            self.db.execute('BEGIN IMMEDIATE')
            try:
                self.db.execute('INSERT OR IGNORE INTO feed VALUES(?,?)',(feed_key,feed_identity or 'urn:rss-private:'+feed_key))
                if feed_identity and self.db.execute('SELECT wire_id FROM feed WHERE feed_key=?',(feed_key,)).fetchone()[0]!=feed_identity:raise ValueError('feed-identity-change')
                self.db.execute('INSERT OR IGNORE INTO revision VALUES(?,?,?,?,?,?,?,?,?,?,?)',(item['id'],rev,item['title'],item['body'],item.get('link',''),item['published'],item['updated'],json.dumps(mapping),int(eligible),item['wire_id'],feed_key))
                self.db.execute('INSERT INTO current VALUES(?,?) ON CONFLICT(item_id) DO UPDATE SET rev=excluded.rev',(item['id'],rev))
                if eligible:
                    for position,text in parts:
                        key=digest(json.dumps([text,locale,prompt]));self.db.execute("INSERT OR IGNORE INTO chunk(key,input,state) VALUES(?,?,'pending')",(key,text));self.db.execute('INSERT OR IGNORE INTO part VALUES(?,?,?,?)',(item['id'],rev,position,key))
                self.db.commit()
            except BaseException:self.db.rollback();raise
        return rev
    async def work(self,translate=None,max_calls=8,max_chunks=1,timeout=20):
        if translate is None:return {'disabled':True,'calls':0}
        if not 0<=max_calls<=60 or not 1<=max_chunks<=32:raise ValueError('limits')
        calls=0
        for _ in range(max_chunks):
            now=self.clock();day=time.strftime('%Y-%m-%d',time.gmtime(now));owner=uuid.uuid4().hex
            with self.lock:
                self.db.execute('BEGIN IMMEDIATE')
                try:
                    self.db.execute("UPDATE chunk SET state='uncertain',error='expired-inflight',owner=NULL WHERE state='running' AND lease<=?",(now,))
                    if self.db.execute('SELECT COUNT(*) FROM budget WHERE day=?',(day,)).fetchone()[0]>=max_calls:self.db.commit();break
                    row=self.db.execute("SELECT * FROM chunk WHERE state IN ('pending','retry') AND next_at<=? AND attempts<3 AND EXISTS(SELECT 1 FROM part p JOIN current a ON p.item_id=a.item_id AND p.rev=a.rev WHERE p.key=chunk.key AND NOT EXISTS(SELECT 1 FROM part p2 JOIN chunk c2 ON p2.key=c2.key WHERE p2.item_id=p.item_id AND p2.rev=p.rev AND c2.state IN ('failed','uncertain'))) ORDER BY rowid LIMIT 1",(now,)).fetchone()
                    if row is None:self.db.commit();break
                    self.db.execute("UPDATE chunk SET state='running',owner=?,lease=?,attempts=attempts+1 WHERE key=?",(owner,now+timeout+30,row['key']))
                    self.db.execute('INSERT INTO budget VALUES(?,?,?)',(day,row['key'],row['attempts']+1));self.db.commit()
                except BaseException:self.db.rollback();raise
            state='done';output=None;error=None;next_at=0;calls+=1
            try:
                output=await asyncio.wait_for(translate(row['input']),timeout)
                if not isinstance(output,str) or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f]',output) or MARKER.findall(output)!=MARKER.findall(row['input']) or len(output)>len(row['input'])*6+1000 or _integrity.translation_error(row['input'],output):raise TerminalFailure('invalid-output')
            except RetryableBeforeAcceptance:state='retry' if row['attempts']<2 else 'failed';error='not-accepted';next_at=now+60
            except TerminalFailure:state='failed';error='invalid-or-rejected'
            except BaseException as exc:
                if isinstance(exc,(KeyboardInterrupt,SystemExit)):raise
                state='uncertain';error='unknown-provider-outcome'
            with self.lock:
                self.db.execute("UPDATE chunk SET state=?,output=?,owner=NULL,lease=NULL,error=?,next_at=? WHERE key=? AND owner=? AND state='running'",(state,output if state=='done' else None,error,next_at,row['key'],owner))
        return {'disabled':False,'calls':calls}
    def render(self,feed_key='default'):
        c=sqlite3.connect(self.path.as_uri()+'?mode=ro',uri=True,timeout=.1);c.row_factory=sqlite3.Row;c.execute('PRAGMA query_only=ON');c.execute('BEGIN')
        try:
            rows=c.execute('SELECT r.* FROM current a JOIN revision r ON a.item_id=r.item_id AND a.rev=r.rev WHERE r.feed_key=? ORDER BY julianday(r.published) DESC,r.wire_id LIMIT 24',(feed_key,)).fetchall()
            ns='http://www.w3.org/2005/Atom';ET.register_namespace('',ns);feed=ET.Element('{'+ns+'}feed')
            def add(parent,key,value,attrs=None):ET.SubElement(parent,'{'+ns+'}'+key,attrs or {}).text=value
            configured=c.execute('SELECT wire_id FROM feed WHERE feed_key=?',(feed_key,)).fetchone()
            add(feed,'id',configured[0] if configured else 'urn:rss-private:'+feed_key);add(feed,'title','Private bilingual RSS');add(feed,'updated',max((r['updated'] for r in rows),default='1970-01-01T00:00:00Z'));a=ET.SubElement(feed,'{'+ns+'}author');add(a,'name','Personal RSS')
            for r in rows:
                parts=c.execute('SELECT p.position,c.state,c.output FROM part p JOIN chunk c ON c.key=p.key WHERE p.item_id=? AND p.rev=? ORDER BY p.position',(r['item_id'],r['rev'])).fetchall()
                complete=bool(r['eligible'] and parts and all(p['state']=='done' for p in parts));title=r['title'];body=r['body']
                if complete:
                    mapping=json.loads(r['mapping']);translated=''.join(p['output'] for p in parts if p['position']>=0);title_out=next(p['output'] for p in parts if p['position']==-1)
                    for token,value in mapping.items():translated=translated.replace(token,value);title_out=title_out.replace(token,value)
                    title=title+' / '+title_out;body='<section lang="zh-CN"><h3>译文</h3><pre>'+html.escape(translated)+'</pre></section><section><h3>原文</h3><pre>'+html.escape(r['body'])+'</pre></section>'
                e=ET.SubElement(feed,'{'+ns+'}entry');add(e,'id',r['wire_id']);add(e,'title',title);add(e,'published',r['published']);add(e,'updated',r['updated']);ET.SubElement(e,'{'+ns+'}link',{'href':r['link']});add(e,'content',body,{'type':'html' if complete else 'text'})
            return ET.tostring(feed,encoding='utf-8',xml_declaration=True)
        finally:c.rollback();c.close()
    def counts(self):
        with self.lock:return {'items':self.db.execute('SELECT COUNT(*) FROM current').fetchone()[0],'revisions':self.db.execute('SELECT COUNT(*) FROM revision').fetchone()[0],**{r[0]:r[1] for r in self.db.execute('SELECT state,COUNT(*) FROM chunk GROUP BY state')}}

async def synthetic_translate(value):return '[模拟中文] '+value

if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--state',required=True);parser.add_argument('--public-atom');parser.add_argument('--synthetic',action='store_true');parser.add_argument('--output');args=parser.parse_args();q=Queue(pathlib.Path(args.state).resolve())
    if args.public_atom:
        for item in parse_atom(fetch_public(args.public_atom)):q.ingest(item)
    result=asyncio.run(q.work(synthetic_translate if args.synthetic else None,max_calls=8,max_chunks=8))
    if args.output:
        fd=os.open(args.output,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
        with os.fdopen(fd,'wb') as f:f.write(q.render())
    print(json.dumps({'work':result,'counts':q.counts(),'live_model_called':False}));q.close()
