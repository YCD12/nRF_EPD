"""Check local assets referenced by the web console, DFU and legacy pages."""
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1] / "html"


class AssetChecker(HTMLParser):
    def __init__(self, page):
        super().__init__()
        self.page = page
        self.errors = []

    def handle_starttag(self, tag, attrs):
        attr = "href" if tag == "link" else "src"
        url = urlsplit(dict(attrs).get(attr) or "")
        if url.scheme or url.netloc or not url.path:
            return
        target = (self.page.parent / unquote(url.path)).resolve()
        if not target.is_relative_to(ROOT) or not target.is_file():
            self.errors.append(f"{self.page.relative_to(ROOT)}:{self.getpos()[0]} missing {url.path}")


if __name__ == "__main__":
    errors = []
    for page in sorted(ROOT.rglob("*.html")):
        checker = AssetChecker(page)
        checker.feed(page.read_text(encoding="utf-8"))
        checker.close()
        errors.extend(checker.errors)
    if errors:
        raise SystemExit("\n".join(errors))
