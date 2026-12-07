"""Project an RSSBox export into bounded Atom history pages."""

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from hashlib import sha256
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from xml.etree import ElementTree as ET
import re

from lxml import html


ATOM = "http://www.w3.org/2005/Atom"
ET.register_namespace("", ATOM)
PRIVATE_QUERY = re.compile(
    r"^(access.?token|api.?key|auth(?:orization)?|code|key|password|secret|"
    r"session(?:id)?|sig(?:nature)?|token|jwt|pass|member.?token|subscriber.?token)$",
    re.IGNORECASE,
)
TRACKING_QUERY = re.compile(
    r"^(utm_.+|fbclid|gclid|ref|source|referrer|smid|campaign_id|emc|partner)$", re.IGNORECASE
)
FORBIDDEN = {"script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "math"}
TAGS = {
    "a", "abbr", "article", "audio", "b", "blockquote", "br", "caption", "cite", "code",
    "dd", "del", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3",
    "h4", "h5", "h6", "hr", "i", "img", "li", "mark", "ol", "p", "picture", "pre",
    "s", "small", "source", "span", "strong", "sub", "sup", "table", "tbody", "td",
    "tfoot", "th", "thead", "time", "tr", "u", "ul", "video",
}
ATTRIBUTES = {"alt", "title", "width", "height", "controls", "datetime", "colspan", "rowspan"}
URL_ATTRIBUTES = {"href", "src", "poster"}


def atom_tag(name):
    return "{" + ATOM + "}" + name


def add(element, name, value, **attributes):
    child = ET.SubElement(element, atom_tag(name), attributes)
    if value is not None:
        child.text = value
    return child


def clean_xml(value):
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", "", value or "")


def clean_url(value, base="", private_values=()):
    if not value:
        return ""
    try:
        url = urlsplit(urljoin(base, value.strip()))
        if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password:
            return ""
        query = urlencode([(k, v) for k, v in parse_qsl(url.query, keep_blank_values=True)
                           if not PRIVATE_QUERY.fullmatch(k) and not TRACKING_QUERY.fullmatch(k)])
        cleaned = urlunsplit((url.scheme, url.netloc, url.path, query, ""))
        return cleaned if not any(secret in cleaned for secret in private_values) else ""
    except (TypeError, ValueError):
        return ""


def link_key(link):
    clean = clean_url(link)
    if not clean:
        return None
    url = urlsplit(clean)
    host = url.hostname.removeprefix("www.")
    if host == "twitter.com":
        host = "x.com"
    return host + url.path.removesuffix("/") + (
        "?" + urlencode(sorted(parse_qsl(url.query, keep_blank_values=True))) if url.query else ""
    )


def publication_date(value):
    if not value:
        return None
    try:
        result = datetime.fromisoformat(value)
    except ValueError:
        try:
            result = parsedate_to_datetime(value)
        except (TypeError, ValueError):
            return None
    if result.tzinfo is None:
        result = result.replace(tzinfo=timezone.utc)
    return result.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def redact(value, private_values):
    value = clean_xml(value)
    for secret in private_values:
        value = value.replace(secret, "")
    return value


def clean_html(value, base, private_values):
    value = redact(value, private_values)
    if not value.strip():
        return ""
    try:
        container = html.fragment_fromstring(value, create_parent="div")
    except (ValueError, html.etree.ParserError):
        return "<p>" + escape_text(value) + "</p>"
    for element in list(container.iterdescendants()):
        if not isinstance(element.tag, str) or element.tag in FORBIDDEN:
            parent = element.getparent()
            if parent is not None:
                parent.remove(element)
            continue
        if element.tag not in TAGS:
            element.drop_tag()
            continue
        original = list(element.attrib.items())
        element.attrib.clear()
        for key, raw in original:
            if key in URL_ATTRIBUTES:
                safe = clean_url(raw, base, private_values)
                if safe:
                    element.set(key, safe)
            elif key in ATTRIBUTES:
                element.set(key, raw)
    return html.tostring(container, encoding="unicode", method="html")


def escape_text(value):
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def history_entry(row, private_values):
    published = publication_date(row.get("pubdate")) or publication_date(row.get("updated"))
    if not published:
        return None
    link = clean_url(row.get("link"), private_values=private_values)
    guid = redact(row.get("guid"), private_values).strip()
    if guid.startswith(("http://", "https://")):
        guid = clean_url(guid, private_values=private_values)
    if not guid or len(guid) > 4096:
        guid = "urn:rssbox:" + sha256(f"{row['feed']}:{row['id']}".encode()).hexdigest()

    title = redact(row.get("translated_title") or row.get("original_title") or "", private_values).strip()
    translation = row.get("translated_content") or ""
    body = clean_html(translation or row.get("original_content") or row.get("original_summary"),
                      link, private_values)
    if not body:
        body = clean_html(row.get("original_content") or row.get("original_summary"), link, private_values)
    if not title or not body:
        return None
    entry = ET.Element(atom_tag("entry"))
    add(entry, "id", guid)
    add(entry, "title", title, type="text")
    add(entry, "updated", published)
    add(entry, "published", published)
    if link:
        add(entry, "link", None, rel="alternate", href=link)
    if row.get("author"):
        add(add(entry, "author", None), "name", redact(row["author"], private_values))
    add(entry, "content", body, type="html")
    enclosures = row.get("enclosures_xml") or ""
    if enclosures and "<!" not in enclosures:
        try:
            media = ET.fromstring("<enclosures>" + enclosures + "</enclosures>")
        except ET.ParseError:
            media = None
        if media is not None:
            for item in media.iter("enclosure"):
                url = clean_url(item.get("url"), link, private_values)
                if url and item.get("type"):
                    attrs = {"href":url,"rel":"enclosure","type":item.get("type")}
                    if (item.get("length") or "").isdigit():
                        attrs["length"] = item.get("length")
                    add(entry,"link",None,**attrs)
    return entry


def encode_feed(title, identity, entries):
    root = ET.Element(atom_tag("feed"))
    add(root, "id", identity)
    add(root, "title", title)
    add(root, "updated", max(entry.findtext(atom_tag("published")) for entry in entries))
    add(add(root, "author", None), "name", title)
    root.extend(entries)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def history_pages(entries, *, max_bytes, max_entries):
    page, size = [], 0
    for entry in entries:
        length = len(ET.tostring(entry, encoding="utf-8"))
        if page and (size + length > max_bytes or len(page) >= max_entries):
            yield page
            page, size = [], 0
        page.append(entry)
        size += length
    if page:
        yield page
