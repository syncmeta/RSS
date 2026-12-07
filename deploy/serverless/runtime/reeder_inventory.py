"""Build a private inventory and preserve OPML structure when replacing feed URLs."""
import argparse
import hashlib
import json
import os
import secrets
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit
from xml.etree import ElementTree as ET

from resolve_opml_offline import AUTH

# Public source URLs used for matching known publishers.
PUBLISHERS = {
    "linux.do": ("linux-do", "https://linux.do/c/news/34.rss", "original", None),
    "www.ben-evans.com": ("ben-evans-essays", "https://www.ben-evans.com/benedictevans?format=rss", "translate", None),
    "www.axios.com": ("axios", "https://api.axios.com/feed/", "translate", None),
    "newsletter.semianalysis.com": ("semianalysis", "https://newsletter.semianalysis.com/feed", "translate", None),
    "lg.substack.com": ("looking-glass", "https://lg.substack.com/feed", "translate", None),
    "worksinprogress.co": ("works-in-progress", "https://worksinprogress.co/rss.xml", "translate", "article"),
    "asteriskmag.com": ("asterisk", "https://asteriskmag.com/feed", "translate", ".content-blocks"),
    "claude.dev": ("claude-dev", "https://claude.dev/rss.xml", "translate", ".prose"),
    "www.newyorker.com": ("new-yorker", "https://www.newyorker.com/feed/everything", "translate", "article"),
    "www.experimental-history.com": ("experimental-history", "https://www.experimental-history.com/feed", "translate", None),
    "marginalrevolution.com": ("marginal-revolution", "https://marginalrevolution.com/feed", "translate", None),
    "www.construction-physics.com": ("construction-physics", "https://www.construction-physics.com/feed", "translate", None),
    "www.astralcodexten.com": ("astral-codex-ten", "https://www.astralcodexten.com/feed", "translate", None),
    "www.noahpinion.blog": ("noahpinion", "https://www.noahpinion.blog/feed", "translate", None),
    "www.chinatalk.media": ("chinatalk", "https://www.chinatalk.media/feed", "translate", None),
}
ARTICLE_HOSTS = {
    "works-in-progress": ["worksinprogress.co", "www.worksinprogress.co", "worksinprogress.org", "www.worksinprogress.org"],
    "asterisk": ["asteriskmag.com", "www.asteriskmag.com"],
    "claude-dev": ["claude.dev"],
    "new-yorker": ["www.newyorker.com", "newyorker.com"],
}
RSSHUB_SOURCES = {
    "Twitter @郭明錤｜Ming-Chi Kuo": ("mingchikuo","original","/twitter/user/mingchikuo"),
    "X / Andrej Karpathy": ("karpathy","translate","/twitter/user/karpathy"),
    "X / Mark Gurman": ("markgurman","translate","/twitter/user/markgurman"),
    "X / Andrew Ng": ("andrewng","translate","/twitter/user/AndrewYNg"),
    "端傳媒": ("initium","original","/theinitium/channel/latest/zh-hant"),
    "财新网 - 首页": ("caixin-home","original","/caixin/article"),
    "财新周刊": ("caixin-weekly","original","/caixin/channel/weekly"),
    "南方周末-热门文章": ("infzm-hot","original","/infzm/hot"),
    "紐約時報 - The Upshot": ("nyt-upshot","translate","/nytimes/fulltext/theupshot"),
    "紐約時報 - DealBook": ("nyt-dealbook","translate","/nytimes/fulltext/dealbook"),
    "紐約時報 - 首頁（全文）": ("nyt-homepage","translate","/nytimes/fulltext/homepage"),
    "Anthropic Research": ("anthropic-research","translate","/anthropic/research"),
}
PRIVATE_PUBLISHERS = {
    "Founder Park": ("founder-park","original"),
    "Stratechery": ("stratechery","translate"),
    "Sinocism": ("sinocism","translate"),
    "The Diff": ("the-diff","translate"),
}


def identity(raw_url):
    url = urlsplit(raw_url)
    query = urlencode(sorted((key, value) for key, value in parse_qsl(url.query)
                             if key.lower() not in AUTH))
    return hashlib.sha256(f"{url.hostname}\n{url.path}\n{query}".encode()).hexdigest()


def describe(outline, *, rsshub_host=None, mail_host=None):
    html = urlsplit(outline.get("htmlUrl", ""))
    hostname = html.hostname
    xml = urlsplit(outline.get("xmlUrl"))
    title = outline.get("title", outline.get("text", ""))
    if rsshub_host and xml.hostname == rsshub_host and xml.path in ("/geekpark/179","/geekpark/304","/geekpark/74"):
        column = xml.path.rsplit("/",1)[1]
        return {"kind":"publisher", "source_ref":"publisher-geekpark-"+column, "mode":"original",
                "config":{"title":title, "url":"https://mainssl.geekpark.net/api/v1/columns/"+column,
                          "format":"geekpark-column"}}
    if rsshub_host and xml.hostname == rsshub_host and xml.path == "/latepost":
        return {"kind":"publisher", "source_ref":"publisher-latepost", "mode":"original",
                "config":{"title":title, "url":"https://www.latepost.com/site/index","format":"latepost"}}
    if title in RSSHUB_SOURCES:
        slug,mode,path = RSSHUB_SOURCES[title]
        options = [(key,value) for key,value in parse_qsl(xml.query)
                   if key in ("fulltext","filter_title")]
        return {"kind":"rsshub", "source_ref":"hub-"+slug, "mode":mode, "route":path, "options":options}
    if title in PRIVATE_PUBLISHERS:
        slug,mode = PRIVATE_PUBLISHERS[title]
        return {"kind":"private-publisher", "source_ref":"publisher-"+slug, "mode":mode}
    if rsshub_host and xml.hostname == rsshub_host:
        options = [(k,v) for k,v in parse_qsl(xml.query) if k.lower() not in AUTH]
        return {"kind":"rsshub", "route":xml.path, "options":options}
    if hostname in PUBLISHERS:
        slug, url, mode, selector = PUBLISHERS[hostname]
        source = {"title":title, "url":url}
        if slug == "semianalysis":
            source["largeFeed"] = True
        if selector:
            source.update(articleSelector=selector, articleHosts=ARTICLE_HOSTS[slug])
        return {"kind":"publisher", "source_ref":"publisher-"+slug, "mode":mode, "config":source}
    if mail_host and hostname == mail_host:
        return {"kind":"mail-worker"}
    if hostname == "m.okjike.com" and html.path.rstrip("/") == "/topics/63579abb6724cc583b9bba9a":
        return {"kind":"publisher","source_ref":"publisher-jike-ai","mode":"original",
                "config":{"title":title,"url":"https://m.okjike.com/topics/63579abb6724cc583b9bba9a","format":"jike-topic"}}
    if hostname in ("www.thediff.co", "sinocism.com", "stratechery.com",
                    "www.nytimes.com", "x.com", "m.okjike.com"):
        return {"kind":"source-review", "public_site":hostname}
    return {"kind":"source-review", "public_site":hostname}


def read_opml(path):
    data = path.read_bytes()
    if len(data) > 4*1024*1024 or b"<!DOCTYPE" in data.upper():
        raise ValueError("invalid OPML")
    root = ET.fromstring(data)
    if root.tag != "opml" or root.find("body") is None:
        raise ValueError("invalid OPML")
    return root


def inventory(root, previous, *, rsshub_host=None, mail_host=None):
    rows = {}
    for outline in root.iter("outline"):
        raw = outline.get("xmlUrl")
        if not raw:
            continue
        key = identity(raw)
        if key not in rows:
            row = describe(outline, rsshub_host=rsshub_host, mail_host=mail_host)
            row["title"] = outline.get("title", outline.get("text", ""))
            row["handle"] = key[:32]
            row["capability"] = previous[key]["capability"] if key in previous else secrets.token_hex(32)
            rows[key] = row
    return rows


def write_opml(root, rows, published, output, *, public_origin, private_hosts=()):
    from re import fullmatch
    origin = urlsplit(public_origin)
    if origin.scheme != "https" or not origin.hostname or origin.path not in ("", "/") or any(
        (origin.username, origin.password, origin.query, origin.fragment)
    ):
        raise ValueError("invalid HTTPS reading origin")
    for outline in root.iter("outline"):
        raw = outline.get("xmlUrl")
        if not raw:
            continue
        row = rows[identity(raw)]
        cap = row["capability"]
        if row["handle"] not in published or not fullmatch(r"[a-f0-9]{64}",cap):
            raise ValueError("OPML requires published feeds for every entry")
        outline.set("xmlUrl",f"{public_origin.rstrip('/')}/feeds/{cap}.atom")
        homepage = urlsplit(outline.get("htmlUrl",""))
        if (homepage.hostname in private_hosts or
                homepage.username or homepage.password or any(key.lower() in AUTH for key,_ in parse_qsl(homepage.query))):
            outline.attrib.pop("htmlUrl",None)
    ET.ElementTree(root).write(output, encoding="utf-8", xml_declaration=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opml", type=Path)
    parser.add_argument("inventory", type=Path)
    parser.add_argument("--published", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--public-origin")
    parser.add_argument("--rsshub-host")
    parser.add_argument("--mail-host")
    parser.add_argument("--private-html-host", action="append", default=[])
    args = parser.parse_args()
    if len({bool(args.published), bool(args.output), bool(args.public_origin)}) != 1:
        parser.error("--published, --output and --public-origin must be supplied together")
    os.umask(0o077)
    root = read_opml(args.opml)
    previous = json.loads(args.inventory.read_text()) if args.inventory.exists() else {}
    rows = inventory(root,previous,rsshub_host=args.rsshub_host,mail_host=args.mail_host)
    tmp = args.inventory.with_suffix(".tmp")
    tmp.write_text(json.dumps(rows,ensure_ascii=False,indent=2))
    tmp.replace(args.inventory)
    if args.output:
        private_hosts = {host for host in (args.rsshub_host, args.mail_host, *args.private_html_host) if host}
        write_opml(root,rows,set(json.loads(args.published.read_text())),args.output,
                   public_origin=args.public_origin,private_hosts=private_hosts)


if __name__ == "__main__":
    main()
