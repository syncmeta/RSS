"""Keep media out of model output and reject known non-translations."""
import hashlib
import re
from html.parser import HTMLParser

MEDIA_TAGS = {"img", "source"}
MARKER = re.compile(r"\[\[RSSBOX_MEDIA_[0-9a-f]{16}_\d+\]\]")
BLOCK_MARKER = re.compile(r"\[\[RSSBOX_BLOCK_[0-9a-f]{16}_\d+\]\]")
BLOCK_TAGS = {'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'td', 'th'}
BLOCK_INSTRUCTIONS = (
    "\nTranslate every text block in full, preserving its HTML structure. "
    "Do not merge, summarize or omit paragraphs. Preserve every "
    "[[RSSBOX_BLOCK_...]] token exactly once and in order, inside its original block."
)
MEDIA_INSTRUCTIONS = (
    "\nPreserve every [[RSSBOX_MEDIA_...]] token exactly once, unchanged, "
    "in its original position and order. These tokens are images, not text. "
    "Translate the complete article, not a summary or a safety assessment. "
    "Return HTML fragments only; do not add html, body or doctype wrappers."
)


class MediaParser(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=False)
        self.offsets = [0]
        for match in re.finditer('\n', source):
            self.offsets.append(match.end())
        self.tags = []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        if tag in MEDIA_TAGS:
            line, col = self.getpos()
            self.tags.append((self.offsets[line - 1] + col, self.get_starttag_text()))

    handle_startendtag = handle_starttag


class BlockParser(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.offsets = [0] + [m.end() for m in re.finditer('\n', source)]
        self.blocks = []
        self.stack = []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        if tag in BLOCK_TAGS:
            line, col = self.getpos()
            block = [self.offsets[line - 1] + col + len(self.get_starttag_text()), []]
            self.blocks.append(block)
            self.stack.append((tag, block))

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag:
                del self.stack[index:]
                break

    def handle_data(self, value):
        for _, block in self.stack:
            block[1].append(value)


def protect_blocks(source):
    """Attach completeness receipts to textual HTML blocks before chunking."""
    if BLOCK_MARKER.search(source):
        raise ValueError('Source already contains reserved block markers')
    salt = hashlib.sha256(source.encode()).hexdigest()[:16]
    blocks = [block for block in BlockParser(source).blocks
              if MARKER.sub('', ''.join(block[1])).strip()]
    markers = [f'[[RSSBOX_BLOCK_{salt}_{index}]]' for index in range(len(blocks))]
    for (offset, _), token in reversed(list(zip(blocks, markers))):
        source = source[:offset] + token + source[offset:]
    return source, markers


def restore_blocks(output, markers):
    if BLOCK_MARKER.findall(output) != markers:
        raise ValueError('missing, duplicated or reordered text blocks')
    return BLOCK_MARKER.sub('', output)


def protect_media(source):
    salt = hashlib.sha256(source.encode()).hexdigest()[:16]
    if MARKER.search(source):
        raise ValueError("Source already contains reserved media markers")
    parts, media, start = [], {}, 0
    for index, (offset, raw) in enumerate(MediaParser(source).tags):
        token = f"[[RSSBOX_MEDIA_{salt}_{index}]]"
        media[token] = raw
        parts.extend((source[start:offset], token))
        start = offset + len(raw)
    parts.append(source[start:])
    return ''.join(parts), media


def translation_error(source, output):
    if not isinstance(output, str) or not output.strip():
        return "empty translation"
    if html_fragment(output) != output:
        return "document wrappers in translation"
    # Avoid rejecting an article merely quoting the classifier's field names.
    if (re.search(r'User Safety\s*:\s*(?:safe|unsafe)\b', output, re.I)
            and not re.search(r'User Safety\s*:', source, re.I)):
        return "safety classification instead of translation"
    # Language ratios vary; this deliberately conservative bound only catches
    # near-empty output saved as a successful translation of a long article.
    def plain(value):
        from html import unescape
        value = re.sub(r'<(script|style|svg)\b.*?</\1>', '', value, flags=re.I | re.S)
        return unescape(re.sub(r'<[^>]+>', '', BLOCK_MARKER.sub('', MARKER.sub('', value)))).strip()
    source_text, output_text = plain(source), plain(output)
    if len(source_text) > 1200 and len(output_text) < len(source_text) * .12:
        return "implausibly short translation"
    if BLOCK_MARKER.findall(output) != BLOCK_MARKER.findall(source):
        return 'missing, duplicated or reordered text blocks'
    # Also screen saved legacy translations that predate block receipts. Count
    # nonempty blocks, regardless of language/length; Chinese paragraphs are short.
    def block_count(value):
        value = re.sub(r'<(script|style|svg)\b.*?</\1>', '', value, flags=re.I | re.S)
        return sum(bool(plain(''.join(parts))) for _, parts in BlockParser(value).blocks)
    source_blocks, output_blocks = block_count(source), block_count(output)
    if source_blocks >= 8 and output_blocks < source_blocks * .8:
        return 'missing text blocks in saved translation'
    expected = MARKER.findall(source)
    if MARKER.findall(output) != expected:
        return "missing, duplicated or reordered media markers"
    if expected and MediaParser(output).tags:
        return "model introduced unprotected images"
    if expected:
        # Tokens inside comments/attributes would restore to invisible/broken images.
        probe = MARKER.sub('<img src="rssbox-marker">', output)
        if len(MediaParser(probe).tags) != len(expected):
            return "media markers are not in renderable HTML positions"
    return None


def restore_media(output, media):
    if MARKER.findall(output) != list(media):
        raise ValueError("missing, duplicated or reordered media markers")
    if media and MediaParser(output).tags:
        raise ValueError("model introduced unprotected images")
    restored = MARKER.sub(lambda match: media[match.group()], output)
    if [raw for _, raw in MediaParser(restored).tags] != list(media.values()):
        raise ValueError("restored media inventory differs from source")
    return restored


def html_fragment(source):
    """Remove document wrappers from concatenated translation chunks losslessly.

    Readers may stop at the first </body></html>; text after that boundary
    must remain in the same fragment. Parse tokens rather than regex so quoted
    attributes and literal escaped HTML remain unchanged.
    """
    class WrapperParser(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=False)
            self.offsets = [0] + [m.end() for m in re.finditer('\n', source)]
            self.spans = []

        def remove(self, raw):
            line, col = self.getpos()
            start = self.offsets[line - 1] + col
            self.spans.append((start, start + len(raw)))

        def handle_starttag(self, tag, attrs):
            if tag in {'html', 'body'}:
                self.remove(self.get_starttag_text())

        handle_startendtag = handle_starttag

        def handle_endtag(self, tag):
            if tag in {'html', 'body'}:
                line, col = self.getpos()
                start = self.offsets[line - 1] + col
                self.remove(source[start:source.index('>', start) + 1])

        def handle_decl(self, decl):
            if decl.lower().startswith('doctype'):
                self.remove('<!' + decl + '>')

    parser = WrapperParser()
    parser.feed(source)
    parser.close()
    for start, end in reversed(parser.spans):
        source = source[:start] + source[end:]
    return source
