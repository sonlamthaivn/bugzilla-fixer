#!/usr/bin/env python3
"""Bugzilla helper for the bugzilla-bugfix skill (Python 3 standard library only).

Reads bugs from links (single bugs, saved searches, query URLs or plain ids), saves their
comments and attachments, makes contact sheets of attached videos, and applies a triage
plan (status, resolution and one comment per bug) through the REST API.

Run `bugzilla.py -h` or `bugzilla.py <command> -h` for usage.
"""
import argparse
import base64
import csv
import datetime as dt
import getpass
import http.cookiejar
import io
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from html import unescape as html_unescape

CONFIG_PATH = os.path.expanduser(os.environ.get("BUGZILLA_KIT_CONFIG", "~/.config/bugzilla-kit/config.json"))
CACHE_ROOT = os.path.expanduser(os.environ.get("BUGZILLA_KIT_CACHE", "~/.cache/bugzilla-kit"))

# Triage action -> target state. "needinfo" is matched case-insensitively against the server's
# resolutions ("NeedInfo", "NEEDINFO"…); a server can override any entry in config.
DEFAULT_ACTIONS = {
    "fixed": {"status": "RESOLVED", "resolution": "FIXED"},
    "needinfo": {"status": "RESOLVED", "resolution": "NeedInfo"},
    "later": {"status": "RESOLVED", "resolution": "LATER"},
    "wontfix": {"status": "RESOLVED", "resolution": "WONTFIX"},
    "duplicate": {"status": "RESOLVED", "resolution": "DUPLICATE"},
}
# "ask": the user (not the tester) must decide first; the bug stays untouched and is reported to them.
NO_CHANGE = {"", "skip", "pending", "todo", "ask"}
# The user asked that comments never promise a build; keep them about the bug itself.
BANNED_PHRASES = ["build tiếp theo", "bản build sau", "bản build mới", "next build"]
OPEN_FALLBACK = {"UNCONFIRMED", "NEW", "ASSIGNED", "CONFIRMED", "IN_PROGRESS", "REOPENED"}
VIDEO_EXT = {".mp4", ".mov", ".webm", ".m4v", ".avi", ".mkv", ".3gp"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
# Files listed in a plan entry's "attachments" are uploaded after its comment, each once.
ATTACH_SUMMARY = "Ảnh minh hoạ"
ATTACH_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
                ".webp": "image/webp", ".mp4": "video/mp4", ".mov": "video/quicktime"}


class BugzillaError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code  # Bugzilla's error code when the server gave one (300 bad login, 306 bad API key…)


class LoginRefused(BugzillaError):
    """Bugzilla's login form said no. reason: "password" (a wrong login or password: Bugzilla does not say
    which, so as not to give accounts away; remaining = tries left before a lockout of `minutes`, when it
    warns), "locked" (too many failures; until = when it opens again) or "disabled" (by an admin; detail =
    their reason)."""
    def __init__(self, message, reason, detail="", remaining=None, minutes=None, until=""):
        super().__init__(message, 300)
        self.reason, self.detail, self.remaining, self.minutes, self.until = reason, detail, remaining, minutes, until


def login_refused(base, page):
    """Why a web login failed, read from Bugzilla's error page (#error_msg in the 4.x and 5.x templates)."""
    title = re.search(r"<title>(.*?)</title>", page, re.S | re.I)
    title = html_unescape(title.group(1)).strip().lower() if title else ""
    found = re.search(r'id="error_msg"[^>]*>(.*?)</(?:td|div)>', page, re.S | re.I)
    text = " ".join(html_unescape(re.sub(r"<[^>]+>", " ", found.group(1) if found else "")).split())
    if "disabled" in title or "account should be restored" in text:
        why = text.split("If you believe your account should be restored")[0].strip()
        return LoginRefused("The account is disabled on %s: %s" % (base, why or text), "disabled", why)
    if "locked" in title or "has been locked out" in text:
        until = re.search(r"locked out of this account until (.+?), as you", text)
        until = until.group(1) if until else ""
        return LoginRefused("Bugzilla locked this login on %s%s (too many failed logins)." % (base, " until " + until if until else ""),
                            "locked", text, until=until)
    left = re.search(r"after (\d+) more attempt", text)
    minutes = re.search(r"locked out of this account for (\d+) minutes", text)
    return LoginRefused("Web login failed for %s (check login/password)." % base, "password", text,
                        int(left.group(1)) if left else None, int(minutes.group(1)) if minutes else None)


# ---------------------------------------------------------------- config

def load_config():
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        cfg = {}
    cfg.setdefault("servers", {})
    cfg.setdefault("products", {})
    return cfg


def save_config(cfg):
    """Writes the config, readable by the user only, through a temporary file of its own: several runs
    may save at the same time."""
    folder = os.path.dirname(os.path.abspath(CONFIG_PATH))
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".config-", suffix=".tmp")  # mode 600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, CONFIG_PATH)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    os.chmod(CONFIG_PATH, 0o600)


def base_of(link):
    """Server base URL of a Bugzilla link (scheme, host and any path prefix before the CGI)."""
    u = urllib.parse.urlsplit(link.strip())
    if u.scheme not in ("http", "https"):
        return None
    path = u.path
    for marker in ("/show_bug.cgi", "/buglist.cgi", "/rest/", "/rest.cgi", "/index.cgi", "/attachment.cgi", "/query.cgi"):
        i = path.find(marker)
        if i >= 0:
            path = path[:i]
            break
    return urllib.parse.urlunsplit((u.scheme, u.netloc, path.rstrip("/"), "", ""))


def default_base(cfg):
    return os.environ.get("BUGZILLA_URL") or cfg.get("default_server") or (
        next(iter(cfg["servers"])) if len(cfg["servers"]) == 1 else None)


def dead_token(error):
    """Bugzilla no longer takes the session token: it expired (unused for 30 days), was logged out, or the
    password changed. 5.0 says so with the user error invalid_cookies_or_token, which has no code of its
    own (32000), hence the text; auth_invalid_token is 307."""
    return error.code in (307, 100307) or bool(re.search(r"cookies or token", str(error), re.I))


# ---------------------------------------------------------------- server

class Server:
    def __init__(self, base, cfg=None):
        cfg = cfg or load_config()
        self.base = base.rstrip("/")
        entry = cfg["servers"].get(self.base, {})
        self.login = os.environ.get("BUGZILLA_LOGIN") or entry.get("login")
        self.password = os.environ.get("BUGZILLA_PASSWORD") or entry.get("password")
        self.api_key = os.environ.get("BUGZILLA_API_KEY") or entry.get("api_key")
        # A session token stands in for the password in REST calls (_new_token). The saved one belongs to the
        # saved account; another account (from the environment) gets its own, in memory only.
        self.keep = bool(self.login) and (self.login, self.password) == (entry.get("login"), entry.get("password"))
        self.token = entry.get("token") if self.keep else None
        self._kept = self.token  # the token as the config has it
        self._tried_token = False
        self.actions = dict(DEFAULT_ACTIONS)
        self.actions.update(entry.get("actions", {}))
        self._opener = None
        self._jar = None
        self._workflow = None
        self._resolutions = None
        self._me = None

    # -- transport
    def _auth(self):
        if self.api_key:
            return {"Bugzilla_api_key": self.api_key}
        if self.login and self.password and not self.token and not self._tried_token:
            self._new_token()
        if self.token:
            return {"Bugzilla_token": self.token}
        if self.login and self.password:
            return {"Bugzilla_login": self.login, "Bugzilla_password": self.password}
        raise BugzillaError(
            "No credentials for %s. Sign in from Bugzilla Fixer, or run in a terminal: "
            "bugzilla.py config set-server %s --login <email> (it asks for the password)" % (self.base, self.base))

    def _new_token(self):
        """A REST session from the web login, whose form carries the password in its body: Bugzilla takes
        "<user id>-<login cookie>" as Bugzilla_token (User.login's tokens live in the same table), so the
        password stays out of URLs, which servers and proxies write to their logs. Kept with the account
        once a call works with it: the next runs use it until Bugzilla drops it (dead_token)."""
        self._tried_token = True
        try:
            self.web()
        except LoginRefused:
            raise  # the saved password no longer works: one failed login per run, as with the password itself
        except BugzillaError:
            return  # no web login here: REST calls carry the password as before
        cookies = {c.name: c.value for c in self._jar}
        user, cookie = cookies.get("Bugzilla_login", ""), cookies.get("Bugzilla_logincookie", "")
        if user.isdigit() and cookie:
            self.token = "%s-%s" % (user, cookie)

    def _keep_token(self):
        """Writes the token into the account's config entry (none: removes it), unless the account there
        changed meanwhile (a new login, a logout)."""
        self._kept = self.token
        if not self.keep:
            return
        cfg = load_config()
        entry = cfg["servers"].get(self.base)
        if not entry or (entry.get("login"), entry.get("password")) != (self.login, self.password):
            return
        if entry.get("token") == self.token:
            return
        if self.token:
            entry["token"] = self.token
        else:
            entry.pop("token", None)
        save_config(cfg)

    def rest(self, method, path, params=None, body=None, auth=True, timeout=120):
        while True:
            try:
                res = self._call(method, path, params, body, auth, timeout)
            except BugzillaError as e:
                # A token Bugzilla dropped: a new one from the saved password (once per run), else the password.
                if not (auth and self.token and not self.api_key and dead_token(e)):
                    raise
                self.token = None
                if self._kept:
                    self._keep_token()
                continue
            if auth and not self.api_key and self.token != self._kept:
                self._keep_token()
            return res

    def _call(self, method, path, params, body, auth, timeout):
        query = list((params or {}).items()) if isinstance(params, dict) else list(params or [])
        if auth:
            query += list(self._auth().items())
        url = "%s/rest/%s?%s" % (self.base, path.lstrip("/"), urllib.parse.urlencode(query, doseq=True))
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method,
                                     headers={"Content-Type": "application/json", "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                res = json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            text, code = e.read().decode("utf-8", "replace"), None
            try:
                parsed = json.loads(text)
                text, code = parsed.get("message", text), parsed.get("code")
            except (ValueError, AttributeError):
                pass
            raise BugzillaError("%s /rest/%s: HTTP %s %s" % (method, path, e.code, text[:300]), code)
        except (urllib.error.URLError, OSError) as e:
            raise BugzillaError("%s /rest/%s: %s" % (method, path, getattr(e, "reason", e)))
        except ValueError:
            raise BugzillaError("%s /rest/%s: the answer is not JSON (is this a Bugzilla address?)" % (method, path))
        if isinstance(res, dict) and res.get("error"):
            raise BugzillaError("%s /rest/%s: %s" % (method, path, res.get("message")), res.get("code"))
        return res

    def web(self):
        """Cookie session for the CGI pages (saved searches); they reject login parameters in URLs."""
        if self._opener:
            return self._opener
        if not (self.login and self.password):
            raise BugzillaError("Bug list links need a login/password in config (an API key only works for REST).")
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        opener.addheaders = [("User-Agent", "bugzilla-kit")]
        token = ""
        try:
            # The first visit sets the login-request cookie; the next page carries the matching form token.
            for _ in range(3):
                html = opener.open(self.base + "/index.cgi?GoAheadAndLogIn=1", timeout=60).read().decode("utf-8", "replace")
                m = re.search(r'name="Bugzilla_login_token"\s*value="([^"]*)"', html)
                token = m.group(1) if m else ""
                if token:
                    break
            form = urllib.parse.urlencode({"Bugzilla_login": self.login, "Bugzilla_password": self.password,
                                           "Bugzilla_login_token": token, "GoAheadAndLogIn": "Log in"}).encode()
            page = opener.open(self.base + "/index.cgi", data=form, timeout=60).read().decode("utf-8", "replace")
        except (urllib.error.URLError, OSError) as e:
            raise BugzillaError("Web login to %s: %s" % (self.base, getattr(e, "reason", e)))
        if not any(c.name == "Bugzilla_logincookie" for c in jar):
            raise login_refused(self.base, page)
        self._opener, self._jar = opener, jar
        return opener

    # -- metadata
    def me(self):
        if self._me is None:
            try:
                self._me = self.rest("GET", "whoami").get("name") or self.login or ""
            except BugzillaError:
                self._me = self.login or ""
        return self._me

    def workflow(self):
        """{status: {"open": bool, "to": [statuses]}} from the server's bug_status field."""
        if self._workflow is None:
            values = self.rest("GET", "field/bug/bug_status")["fields"][0]["values"]
            self._workflow = {v["name"]: {"open": bool(v.get("is_open")),
                                          "to": [c["name"] for c in (v.get("can_change_to") or [])]}
                              for v in values if v.get("name")}
        return self._workflow

    def resolutions(self):
        if self._resolutions is None:
            values = self.rest("GET", "field/bug/resolution")["fields"][0]["values"]
            self._resolutions = [v["name"] for v in values if v.get("name")]
        return self._resolutions

    def target(self, action):
        if action not in self.actions:
            raise BugzillaError("Unknown action %r (use %s)" % (action, ", ".join(sorted(self.actions) + ["comment", "skip"])))
        t = dict(self.actions[action])
        names = {r.lower(): r for r in self.resolutions()}
        if t.get("resolution"):
            real = names.get(t["resolution"].lower())
            if not real:
                raise BugzillaError("Resolution %r is not defined on %s (has: %s)"
                                    % (t["resolution"], self.base, ", ".join(self.resolutions())))
            t["resolution"] = real
        return t

    def is_open(self, status):
        wf = self.workflow()
        return wf[status]["open"] if status in wf else status in OPEN_FALLBACK

    # -- data
    def bugs(self, ids):
        out = {}
        ids = list(dict.fromkeys(int(i) for i in ids))
        for i in range(0, len(ids), 50):
            chunk = ids[i:i + 50]
            for b in self.rest("GET", "bug", {"id": ",".join(map(str, chunk))}).get("bugs", []):
                out[b["id"]] = b
        missing = [i for i in ids if i not in out]
        if missing:
            raise BugzillaError("Bugs not found or not visible: %s" % ", ".join(map(str, missing)))
        return [out[i] for i in ids]

    def comments(self, bug_id):
        return self.rest("GET", "bug/%d/comment" % bug_id)["bugs"][str(bug_id)]["comments"]

    def attachments(self, bug_id):
        return self.rest("GET", "bug/%d/attachment" % bug_id, {"exclude_fields": "data"})["bugs"].get(str(bug_id), [])

    def attachment_data(self, att_id):
        a = self.rest("GET", "bug/attachment/%d" % att_id)["attachments"][str(att_id)]
        return base64.b64decode(a["data"])

    def attach(self, bug_id, path, summary):
        with open(path, "rb") as f:
            data = base64.b64encode(f.read()).decode("ascii")
        ext = os.path.splitext(path)[1].lower()
        ctype = ATTACH_TYPES.get(ext) or mimetypes.guess_type(path)[0] or "application/octet-stream"
        return self.rest("POST", "bug/%d/attachment" % bug_id, body={
            "ids": [bug_id], "data": data, "file_name": os.path.basename(path), "summary": summary,
            "content_type": ctype, "is_patch": False})

    def list_ids(self, link):
        """Bug ids of a buglist.cgi link (saved search or query), read as CSV through the web session."""
        u = urllib.parse.urlsplit(link)
        drop = {"list_id", "ctype", "Bugzilla_login", "Bugzilla_password", "Bugzilla_api_key", "Bugzilla_login_token",
                "Bugzilla_token"}
        query = [(k, v) for k, v in urllib.parse.parse_qsl(u.query, keep_blank_values=True) if k not in drop]
        query.append(("ctype", "csv"))
        url = self.base + "/buglist.cgi?" + urllib.parse.urlencode(query)
        text = self.web().open(url, timeout=180).read().decode("utf-8-sig", "replace")
        if text.lstrip().startswith("<"):
            title = re.search(r"<title>([^<]*)", text)
            raise BugzillaError("The bug list did not return CSV (%s). Check the link or the saved-search owner."
                                % (title.group(1).strip() if title else "HTML page"))
        return [int(r["bug_id"]) for r in csv.DictReader(io.StringIO(text)) if (r.get("bug_id") or "").strip().isdigit()]


# ---------------------------------------------------------------- targets

def parse_target(arg):
    """('ids', base|None, [ids]) or ('list', base, url)."""
    arg = arg.strip()
    if re.fullmatch(r"#?\d+([\s,;]+#?\d+)*", arg):
        return ("ids", None, [int(x) for x in re.findall(r"\d+", arg)])
    base = base_of(arg)
    if not base:
        raise BugzillaError("Not a bug id or Bugzilla link: %s" % arg)
    u = urllib.parse.urlsplit(arg)
    qs = urllib.parse.parse_qs(u.query)
    if u.path.endswith("show_bug.cgi"):
        ids = [int(x) for v in qs.get("id", []) for x in re.findall(r"\d+", v)]
        if ids:
            return ("ids", base, ids)
    if u.path.endswith("buglist.cgi"):
        return ("list", base, arg)
    m = re.search(r"/rest/bug/(\d+)", u.path)
    if m:
        return ("ids", base, [int(m.group(1))])
    raise BugzillaError("Unsupported Bugzilla link (use show_bug.cgi or buglist.cgi): %s" % arg)


def resolve_targets(args_targets, url=None):
    cfg = load_config()
    parsed = [parse_target(t) for t in args_targets]
    bases = {p[1] for p in parsed if p[1]}
    if url:
        bases.add(url.rstrip("/"))
    if len(bases) > 1:
        raise BugzillaError("Links point to different servers: %s" % ", ".join(sorted(bases)))
    base = bases.pop() if bases else default_base(cfg)
    if not base:
        raise BugzillaError("Which Bugzilla? Pass a full link or --url, or set a default with config set-server --default.")
    server = Server(base, cfg)
    explicit, listed = [], []
    for kind, _, value in parsed:
        if kind == "ids":
            explicit += value
        else:
            listed += server.list_ids(value)
    return server, list(dict.fromkeys(explicit)), [i for i in dict.fromkeys(listed) if i not in explicit]


# ---------------------------------------------------------------- media

def have(tool):
    return shutil.which(tool) is not None


def video_duration(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True)
    try:
        return float(out.stdout.strip())
    except ValueError:
        return 0.0


def contact_sheet(path, out, count=12, cols=6, width=170, every=None, start=None, end=None):
    """Tile frames of a video into one image; `every` seconds or `count` frames spread over the clip."""
    if not (have("ffmpeg") and have("ffprobe")):
        raise BugzillaError("ffmpeg/ffprobe not installed (brew install ffmpeg)")
    duration = video_duration(path)
    span = max(0.1, (end or duration or 1.0) - (start or 0.0))
    if every:
        count = max(1, int(span / every) + 1)
        fps = 1.0 / every
    else:
        fps = count / span
    rows = max(1, -(-count // cols))
    cmd = ["ffmpeg", "-v", "error", "-y"]
    if start:
        cmd += ["-ss", str(start)]
    cmd += ["-i", path]
    if end:
        cmd += ["-t", str(span)]
    cmd += ["-vf", "fps=%f,scale=%d:-2,tile=%dx%d:padding=4:color=red" % (fps, width, cols, rows), "-frames:v", "1", out]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 or not os.path.exists(out):
        raise BugzillaError("ffmpeg failed for %s: %s" % (path, res.stderr.strip()[:300]))
    return {"sheet": out, "frames": count, "duration": round(duration, 2), "cols": cols}


# ---------------------------------------------------------------- fetch

VIEW_MAX = 960  # longest side of the downscaled copy that gets looked at (saves image tokens)


def short(email):
    return (email or "").split("@")[0]


def safe_name(name):
    return re.sub(r"[^\w.\-]+", "_", name or "file").strip("_") or "file"


def cf_fields(bug):
    return {k[3:]: v for k, v in bug.items() if k.startswith("cf_") and v not in (None, "", "---", [], {})}


# Reports of bugs seen once, sometimes or not reproducible (matched without diacritics, so typed
# Vietnamese with or without accents both count). Flagged bugs follow references/intermittent-bugs.md.
INTERMITTENT = re.compile("|".join([
    r"\b(chi|moi)\s+(gap|bi|thay|xay ra|xuat hien)\s+(duoc\s+)?(1|mot|vai|2|hai)\s+lan",
    r"\b(thu|test)\s+(lai\s+)?(nhieu|vai|may)\s+lan",
    r"\bthinh thoang\b", r"\bdoi (khi|luc)\b", r"\bluc (duoc|co) luc (khong|ko)\b",
    r"\bkhong phai luc nao\b", r"\bngau nhien\b", r"\bkho tai hien\b",
    r"\b(khong|chua|ko|k)\s+(the\s+)?tai hien\b", r"\btai hien\s+(lai\s+)?(khong|chua|ko)\s+duoc\b",
    r"\b(ti|ty) le\s+(gap|loi|xay ra|xuat hien|tai hien|bi|\d)", r"\b\d+\s*/\s*\d+\s*lan\b",
    r"\bintermittent", r"\bsometimes\b", r"\boccasionally\b", r"\brandomly\b", r"\bflaky\b",
    r"\b(can'?t|cannot|could not|couldn'?t|hard to) reproduce", r"\bnot reproducible\b",
]))


def plain(text):
    text = unicodedata.normalize("NFD", str(text or "").lower().replace("đ", "d"))
    return "".join(ch for ch in text if unicodedata.category(ch) != "Mn")


def is_intermittent(bug, comments, me):
    texts = [bug.get("summary", "")] + [c.get("text", "") for c in comments if c.get("creator") != me]
    return any(INTERMITTENT.search(plain(t)) for t in texts)


def bug_flags(bug, comments, me):
    flags = []
    if bug["status"] == "REOPENED":
        flags.append("reopened")
    if me and any(c.get("creator") == me for c in comments):
        flags.append("commented-before")
    last = comments[-1] if comments else None
    if (bug.get("resolution") or "").lower() == "needinfo":
        flags.append("needinfo-answered" if last and last.get("creator") != me else "needinfo-waiting")
    if is_intermittent(bug, comments, me):
        flags.append("intermittent")
    if me and bug.get("assigned_to") and bug["assigned_to"] != me:
        flags.append("assigned:" + short(bug["assigned_to"]))
    return flags


def image_view(path):
    """Downscaled copy (longest side VIEW_MAX) to look at; the original stays for details/crops."""
    if not (have("ffmpeg") and have("ffprobe")):
        return None
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                            "-of", "csv=p=0:s=x", path], capture_output=True, text=True).stdout.strip()
    try:
        w, h = (int(x) for x in probe.split("x")[:2])
    except ValueError:
        return None
    if max(w, h) <= VIEW_MAX:
        return None
    scale = VIEW_MAX / float(max(w, h))
    out = os.path.splitext(path)[0] + ".view.jpg"
    res = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-vf",
                          "scale=%d:%d" % (max(2, int(w * scale) // 2 * 2), max(2, int(h * scale) // 2 * 2)),
                          "-frames:v", "1", out], capture_output=True, text=True)
    return out if res.returncode == 0 and os.path.exists(out) else None


def clean_text(text):
    text = re.sub(r"[ \t]+\n", "\n", (text or "").strip())
    return re.sub(r"\n{3,}", "\n\n", text)


def write_bug_md(path, server, bug, comments, atts, flags, me):
    lines = ["# Bug %d: %s" % (bug["id"], bug["summary"]), "",
             "- Link: %s/show_bug.cgi?id=%d" % (server.base, bug["id"]),
             "- Product: %s / %s" % (bug.get("product"), bug.get("component")),
             "- Status: %s%s · Severity: %s · Priority: %s" % (
                 bug["status"], (" " + bug["resolution"]) if bug.get("resolution") else "",
                 bug.get("severity"), bug.get("priority")),
             "- Assignee: %s%s · Reporter: %s" % (bug.get("assigned_to"), " (you)" if bug.get("assigned_to") == me else "",
                                                  bug.get("creator")),
             "- Platform: %s / %s · Version: %s" % (bug.get("platform"), bug.get("op_sys"), bug.get("version")),
             "- Created: %s · Changed: %s" % (bug.get("creation_time"), bug.get("last_change_time"))]
    extra = cf_fields(bug)
    if extra:
        lines.append("- Custom: " + " · ".join("%s=%s" % kv for kv in extra.items()))
    for key in ("dupe_of", "depends_on", "blocks", "see_also"):
        if bug.get(key):
            lines.append("- %s: %s" % (key, bug[key]))
    if flags:
        lines.append("- Flags: " + ", ".join(flags))
    lines += ["", "## Comments", ""]
    for c in comments:
        who = short(c.get("creator")) + (" (you)" if c.get("creator") == me else "")
        att = " [attachment %s]" % c["attachment_id"] if c.get("attachment_id") else ""
        lines += ["### #%s %s, %s%s" % (c.get("count"), who, c.get("time"), att), "", clean_text(c.get("text")), ""]
    if atts:
        lines += ["## Attachments", ""]
        lines += ["- " + att_line(a) for a in atts]
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines).rstrip() + "\n")


def att_line(a, root=None):
    kind = "video" if a.get("sheet") or a["content_type"].startswith("video/") else \
        "image" if a["content_type"].startswith("image/") else a["content_type"]
    rel = (lambda p: os.path.relpath(p, root)) if root else (lambda p: p)
    line = "%s %s \"%s\"" % (kind, a["id"], a.get("summary", ""))
    if a.get("obsolete"):
        return line + " (obsolete, not downloaded)"
    if a.get("sheet"):
        line += ": %s (%s frames/%ss)" % (rel(a["sheet"]), a.get("frames"), a.get("duration"))
    elif a.get("view"):
        line += ": %s" % rel(a["view"])
    elif a.get("path"):
        line += ": " + rel(a["path"])
    return line


def write_digest(path, server, records, skipped, me):
    """Everything needed for triage in one compact file, so one read covers the whole list."""
    root = os.path.dirname(os.path.abspath(path))
    out = ["# %d bugs from %s (you: %s). Paths are relative to %s; originals sit next to views/sheets."
           % (len(records), server.base, me or "?", root), ""]
    for r in records:
        meta = [r.get("component") or "", r.get("severity") or "", r["custom"].get("device", "") if r.get("custom") else ""]
        out.append("## %s [%s%s] %s" % (r["id"], r["status"], (" " + r["resolution"]) if r.get("resolution") else "",
                                        r["summary"]))
        out.append("%s · by %s%s" % (" · ".join(m for m in meta if m), short(r.get("creator")),
                                     (" · flags: " + ", ".join(r["flags"])) if r["flags"] else ""))
        for c in r["comments"]:
            text = clean_text(c.get("text"))
            text = re.sub(r"^Created attachment \d+\n?", "", text).strip()
            if not text:
                continue
            who = short(c.get("creator")) + (" (you)" if c.get("creator") == me else "")
            out.append("- %s: %s" % (who, text.replace("\n", "\n  ")))
        for a in r["attachments"]:
            out.append("- " + att_line(a, root))
        out.append("")
    if skipped:
        groups = {}
        for s in skipped:
            key = s["reason"].split(" (")[0]
            groups.setdefault(key, []).append(str(s["id"]))
        out.append("Skipped: " + "; ".join("%s: %s" % (k, ", ".join(v)) for k, v in groups.items()))
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out).rstrip() + "\n")


def collect_bug(server, bug, out, me, no_media):
    bid = bug["id"]
    comments = server.comments(bid)
    flags = bug_flags(bug, comments, me)
    bug_dir = os.path.join(out, str(bid))
    os.makedirs(bug_dir, exist_ok=True)
    atts = []
    for a in server.attachments(bid):
        rec = {"id": a["id"], "file_name": a["file_name"], "content_type": a["content_type"],
               "summary": a.get("summary", ""), "obsolete": bool(a.get("is_obsolete")), "size": a.get("size")}
        if not rec["obsolete"] and not no_media:
            os.makedirs(os.path.join(bug_dir, "att"), exist_ok=True)
            path = os.path.join(bug_dir, "att", "%d-%s" % (a["id"], safe_name(a["file_name"])))
            if not (os.path.exists(path) and a.get("size") and os.path.getsize(path) == a["size"]):
                with open(path, "wb") as f:
                    f.write(server.attachment_data(a["id"]))
            rec["path"] = path
            ext = os.path.splitext(path)[1].lower()
            try:
                if ext in VIDEO_EXT or a["content_type"].startswith("video/"):
                    rec.update(contact_sheet(path, os.path.splitext(path)[0] + ".sheet.jpg"))
                elif ext in IMAGE_EXT or a["content_type"].startswith("image/"):
                    view = image_view(path)
                    if view:
                        rec["view"] = view
            except BugzillaError as e:
                print("warning: %s" % e, file=sys.stderr)
        atts.append(rec)
    write_bug_md(os.path.join(bug_dir, "bug.md"), server, bug, comments, atts, flags, me)
    return {"id": bid, "summary": bug["summary"], "status": bug["status"],
            "resolution": bug.get("resolution"), "product": bug.get("product"),
            "component": bug.get("component"), "severity": bug.get("severity"),
            "assigned_to": bug.get("assigned_to"), "creator": bug.get("creator"),
            "creator_name": (bug.get("creator_detail") or {}).get("real_name") or "",
            "creation_time": bug.get("creation_time"), "last_change_time": bug.get("last_change_time"),
            "custom": cf_fields(bug), "flags": flags,
            "md": os.path.join(bug_dir, "bug.md"), "comments": comments, "attachments": atts}


def cmd_fetch(args):
    from concurrent.futures import ThreadPoolExecutor
    server, explicit, listed = resolve_targets(args.targets, args.url)
    me = server.me()
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    out = os.path.abspath(os.path.expanduser(args.out or os.path.join(
        CACHE_ROOT, urllib.parse.urlsplit(server.base).netloc.replace(":", "_"), stamp)))
    os.makedirs(out, exist_ok=True)
    all_ids = explicit + listed
    bugs = server.bugs(all_ids) if all_ids else []
    kept, skipped = [], []
    for bug in bugs:
        reason = None
        if bug["id"] in listed and not args.include_closed:
            answered = (bug.get("resolution") or "").lower() == "needinfo"
            if not server.is_open(bug["status"]) and not answered:
                reason = "closed (%s %s)" % (bug["status"], bug.get("resolution") or "")
            elif me and not args.all_assignees and bug.get("assigned_to") != me:
                reason = "assigned to " + bug.get("assigned_to", "?")
        if reason:
            skipped.append({"id": bug["id"], "status": bug["status"], "resolution": bug.get("resolution"),
                            "assigned_to": bug.get("assigned_to"), "summary": bug["summary"], "reason": reason})
        else:
            kept.append(bug)
    with ThreadPoolExecutor(max_workers=6) as pool:
        records = list(pool.map(lambda b: collect_bug(server, b, out, me, args.no_media), kept))
    for r in list(records):
        if "needinfo-waiting" in r["flags"] and r["id"] in listed and not args.include_closed:
            records.remove(r)
            skipped.append({"id": r["id"], "status": r["status"], "resolution": r.get("resolution"),
                            "assigned_to": r.get("assigned_to"), "summary": r["summary"],
                            "reason": "NeedInfo, no answer since your comment"})
    for r in records:
        r["explicit"] = r["id"] in explicit
    data = {"server": server.base, "login": me, "fetched_at": dt.datetime.now().isoformat(timespec="seconds"),
            "targets": args.targets, "bugs": records, "skipped": skipped}
    with open(os.path.join(out, "bugs.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    write_digest(os.path.join(out, "digest.md"), server, records, skipped, me)
    plan_path = os.path.join(out, "plan.json")
    if not os.path.exists(plan_path):
        plan = {"server": server.base,
                "bugs": {str(r["id"]): {"action": "", "comment": "", "note": "%s | %s" % (r["status"], r["summary"])}
                         for r in records}}
        with open(plan_path, "w", encoding="utf-8") as f:
            json.dump(plan, f, indent=2, ensure_ascii=False)
            f.write("\n")
    cfg = load_config()
    print("Work dir: %s  (read digest.md; fill plan.json)" % out)
    for p in sorted({r["product"] for r in records if r.get("product")}):
        repo = cfg["products"].get(p)
        print("Repo for %r: %s" % (p, ("%s [branch %s]" % (repo.get("repo"), repo.get("branch") or "any")) if repo
                                   else "NOT MAPPED -> bugzilla.py map set %r <repo> --branch <b>" % p))
    print("%d to triage, %d skipped (as %s)" % (len(records), len(skipped), me or "?"))
    for r in records:
        if r["flags"]:
            print("  %s %s" % (r["id"], ",".join(r["flags"])))


# ---------------------------------------------------------------- apply

def lint_comment(text):
    problems = []
    low = text.lower()
    for p in BANNED_PHRASES:
        if p in low:
            problems.append("mentions %r (keep comments about the bug, not the build)" % p)
    if len(text) > 700:
        problems.append("is %d characters; keep it short (a few sentences)" % len(text))
    return problems


def attachment_files(entry, base_dir=None):
    """Paths in a plan entry's "attachments" (relative ones are relative to the plan's folder)."""
    out = []
    for p in entry.get("attachments") or []:
        p = os.path.expanduser(str(p))
        out.append(p if os.path.isabs(p) else os.path.join(base_dir or os.getcwd(), p))
    return out


def inside(path, root):
    """Whether path is in the folder root, with links and .. resolved."""
    path, root = (os.path.normcase(os.path.realpath(p)) for p in (path, root))
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:  # another drive
        return False


def not_attached_yet(server, bid, files, me):
    """Files that this user has not attached to the bug yet (same name and size), so re-runs upload nothing twice."""
    mine = {(a.get("file_name"), a.get("size")) for a in server.attachments(bid)
            if (a.get("creator") or a.get("attacher")) == me and not a.get("is_obsolete")}
    return [f for f in files if (os.path.basename(f), os.path.getsize(f)) not in mine]


def apply_one(server, bid, entry, dry_run=False, force=False, base_dir=None, roots=None):
    """roots: folders the attachments must be in (None: anywhere)."""
    action = (entry.get("action") or "").strip().lower()
    if action in NO_CHANGE:
        result = {"ask": "needs-your-confirmation", "skip": "skipped"}.get(action, "pending")
        return {"id": bid, "result": result, "question": (entry.get("question") or entry.get("comment") or "").strip()}
    comment = (entry.get("comment") or "").strip()
    if not comment:
        return {"id": bid, "result": "error", "error": "comment is required for action %r" % action}
    problems = lint_comment(comment)
    if problems and not force:
        return {"id": bid, "result": "error", "error": "comment " + "; ".join(problems) + " (use --force to send anyway)"}
    files = attachment_files(entry, base_dir)
    if roots is not None:
        outside = [f for f in files if not any(inside(f, r) for r in roots)]
        if outside:
            return {"id": bid, "result": "error",
                    "error": "attachment outside %s: %s" % (", ".join(roots) or "the allowed folders", ", ".join(outside))}
    missing = [f for f in files if not os.path.isfile(f)]
    if missing:
        return {"id": bid, "result": "error", "error": "attachment not found: " + ", ".join(missing)}
    bug = server.bugs([bid])[0]
    me = server.me()
    already = any(c.get("creator") == me and (c.get("text") or "").strip() == comment for c in server.comments(bid))
    before = (bug["status"] + " " + (bug.get("resolution") or "")).strip()
    body = {}
    if action == "comment":
        target_desc = before
    else:
        target = server.target(action)
        target_desc = (target["status"] + " " + (target.get("resolution") or "")).strip()
        if action == "duplicate":
            dupe = entry.get("dupe_of")
            if not str(dupe or "").isdigit():
                return {"id": bid, "result": "error", "error": "duplicate needs dupe_of"}
            body["dupe_of"] = int(dupe)
        elif bug["status"] != target["status"] or (bug.get("resolution") or "") != (target.get("resolution") or ""):
            allowed = server.workflow().get(bug["status"], {}).get("to", [])
            if bug["status"] != target["status"] and allowed and target["status"] not in allowed:
                return {"id": bid, "result": "error", "before": before,
                        "error": "workflow does not allow %s -> %s (allowed: %s)" % (bug["status"], target["status"], ", ".join(allowed))}
            body["status"] = target["status"]
            if target.get("resolution"):
                body["resolution"] = target["resolution"]
    if not already:
        body["comment"] = {"body": comment}
    if files:
        files = not_attached_yet(server, bid, files, me)
    if not body and not files:
        return {"id": bid, "result": "unchanged", "before": before, "after": target_desc}
    if dry_run:
        res = {"id": bid, "result": "would-update", "before": before, "after": target_desc,
               "comment": "already posted" if already else comment}
        if files:
            res["attach"] = [os.path.basename(f) for f in files]
        return res
    if body:
        server.rest("PUT", "bug/%d" % bid, body=body)
    for i, f in enumerate(files, 1):
        server.attach(bid, f, ATTACH_SUMMARY + (" %d" % i if len(files) > 1 else ""))
    after = server.bugs([bid])[0]
    res = {"id": bid, "result": "updated", "before": before,
           "after": (after["status"] + " " + (after.get("resolution") or "")).strip(),
           "comment": "already posted" if already else "added"}
    if files:
        res["attached"] = len(files)
    return res


def cmd_apply(args):
    with open(args.plan, encoding="utf-8") as f:
        plan = json.load(f)
    cfg = load_config()
    base = (args.url or plan.get("server") or default_base(cfg) or "").rstrip("/")
    if not base:
        raise BugzillaError("The plan has no server; pass --url.")
    server = Server(base, cfg)
    only = {int(x) for x in re.findall(r"\d+", ",".join(args.only or []))}
    plan_dir = os.path.dirname(os.path.abspath(args.plan))
    results = []
    for key, entry in plan.get("bugs", {}).items():
        if not str(key).strip().isdigit():  # a note or a typo, not a bug: never one of --only
            if not only:
                results.append({"id": key, "action": "", "result": "error", "error": "not a bug id"})
                print("%-6s %-9s %-13s %s" % (key, "-", "error", "not a bug id"))
            continue
        bid = int(key)
        if only and bid not in only:
            continue
        if not isinstance(entry, dict):
            entry = {}
        try:
            res = apply_one(server, bid, entry, args.dry_run, args.force, plan_dir, args.attach_root)
        except BugzillaError as e:
            res = {"id": bid, "result": "error", "error": str(e)}
        res["action"] = entry.get("action", "")
        results.append(res)
        detail = res.get("error") or res.get("question") or (
            "%s -> %s" % (res.get("before"), res.get("after")) if res.get("before") else "")
        if res.get("attached") or res.get("attach"):
            detail += " (+%d attachment(s))" % (res.get("attached") or len(res["attach"]))
        print("%-6s %-9s %-13s %s" % (bid, res["action"] or "-", res["result"], detail))
    counts = {}
    for r in results:
        counts[r["result"]] = counts.get(r["result"], 0) + 1
    print("\n" + ", ".join("%s: %d" % kv for kv in sorted(counts.items())))
    asks = [r for r in results if r["result"] == "needs-your-confirmation"]
    if asks:
        print("\nNeeds the user's confirmation (left unchanged on Bugzilla):")
        for r in asks:
            print("  %s: %s" % (r["id"], r.get("question") or "(write the question in plan.json)"))
    if not args.dry_run:
        log = os.path.join(os.path.dirname(os.path.abspath(args.plan)),
                           "applied-%s.json" % dt.datetime.now().strftime("%Y%m%d-%H%M%S"))
        with open(log, "w", encoding="utf-8") as f:
            json.dump({"server": server.base, "results": results}, f, indent=2, ensure_ascii=False)
        print("Log: %s" % log)
    if any(r["result"] == "error" for r in results):
        sys.exit(1)


def cmd_update(args):
    """One bug without a plan file."""
    cfg = load_config()
    kind, base, value = parse_target(args.bug)
    if kind != "ids" or len(value) != 1:
        raise BugzillaError("update takes one bug id or show_bug link")
    base = (base or args.url or default_base(cfg) or "").rstrip("/")
    server = Server(base, cfg)
    entry = {"action": args.action, "comment": args.comment, "dupe_of": args.dupe_of, "attachments": args.attach or []}
    res = apply_one(server, value[0], entry, args.dry_run, args.force)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    if res["result"] == "error":
        sys.exit(1)


# ---------------------------------------------------------------- report

def cmd_report(args):
    with open(args.plan, encoding="utf-8") as f:
        plan = json.load(f)
    work = os.path.dirname(os.path.abspath(args.plan))
    info = {}
    try:
        with open(os.path.join(work, "bugs.json"), encoding="utf-8") as f:
            info = {str(b["id"]): b for b in json.load(f)["bugs"]}
    except (OSError, ValueError, KeyError):
        pass
    server = (plan.get("server") or "").rstrip("/")
    rows = []
    for key, entry in plan.get("bugs", {}).items():
        b = info.get(key, {})
        rows.append([key, server + "/show_bug.cgi?id=" + key if server else "", b.get("summary") or entry.get("note", ""),
                     ((b.get("status") or "") + " " + (b.get("resolution") or "")).strip(),
                     entry.get("action") or "pending",
                     ((entry.get("question") if entry.get("action") == "ask" else entry.get("comment")) or "").replace("\n", " ")])
    head = ["Bug", "Link", "Tiêu đề", "Trạng thái trước", "Xử lý", "Comment"]
    if args.csv:
        with open(os.path.expanduser(args.csv), "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(head)
            w.writerows(rows)
        print("CSV: %s" % os.path.expanduser(args.csv))
    print("| Bug | Xử lý | Tiêu đề | Comment |\n|---|---|---|---|")
    for r in rows:
        print("| %s | %s | %s | %s |" % (r[0], r[4], r[2].replace("|", "/"), r[5].replace("|", "/")))


# ---------------------------------------------------------------- config / map / misc

def mask(value):
    return (value[:2] + "***" + value[-1:]) if value and len(value) > 3 else ("***" if value else None)


def cmd_config(args):
    cfg = load_config()
    if args.config_cmd == "show":
        shown = {"path": CONFIG_PATH, "default_server": cfg.get("default_server"),
                 "servers": {k: {"login": v.get("login"), "password": mask(v.get("password")),
                                 "api_key": mask(v.get("api_key")), "token": mask(v.get("token")), "actions": v.get("actions")}
                             for k, v in cfg["servers"].items()},
                 "products": cfg["products"]}
        print(json.dumps(shown, indent=2, ensure_ascii=False))
    elif args.config_cmd == "set-server":
        base = base_of(args.server) or args.server.rstrip("/")
        entry = cfg["servers"].setdefault(base, {})
        password = args.password
        if args.login and password is None and args.api_key is None:
            # Asked here: in argv, other users of the machine and the shell history would see it.
            if not sys.stdin.isatty():
                raise BugzillaError("Run this in a terminal: it asks for the password.")
            password = getpass.getpass("Bugzilla password for %s: " % args.login)
        given = {"login": args.login, "password": password, "api_key": args.api_key}
        if any(given[k] is not None and given[k] != entry.get(k) for k in ("login", "password")):
            entry.pop("token", None)  # the session of the account before
        for key, value in given.items():
            if value is not None:
                entry[key] = value
        if args.default or not cfg.get("default_server"):
            cfg["default_server"] = base
        server = Server(base, cfg)
        if server.login and server.password and not server.api_key:
            server.web()  # the login form checks the password before anything is saved
        save_config(cfg)
        print("Saved %s in %s" % (base, CONFIG_PATH))
        print("Logged in as: %s" % (server.me() or "?"))
    elif args.config_cmd == "check":
        base = (args.server and (base_of(args.server) or args.server)) or default_base(cfg)
        if not base:
            raise BugzillaError("No server configured.")
        server = Server(base, cfg)
        print("Server: %s\nLogged in as: %s" % (server.base, server.me()))
        for action in ("fixed", "needinfo", "later", "wontfix"):
            try:
                t = server.target(action)
                print("  %-8s -> %s %s" % (action, t["status"], t.get("resolution", "")))
            except BugzillaError as e:
                print("  %-8s -> ERROR %s" % (action, e))


def cmd_login(args):
    """Checks an account and saves it for the server, which becomes the default. The secrets come as JSON
    on stdin ({"login", "password", "api_key"}), never in argv, where other users of the machine can read
    them. Prints JSON: {"ok": true, "server", "login", "name", "api_key"} or {"ok": false, "reason",
    "message", ...} and exits 1. reason: input, server, api_key, or the login form's answer (LoginRefused):
    password (+ remaining, minutes), locked (+ until) or disabled (+ detail)."""
    def fail(reason, message, **more):
        print(json.dumps({"ok": False, "reason": reason, "message": str(message), **more}))
        sys.exit(1)

    base = base_of(args.server)
    if not base:
        fail("input", "Not a Bugzilla address (http:// or https://): %s" % args.server)
    try:
        given = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
    except ValueError:
        fail("input", "Expected JSON on stdin")
    login = str(given.get("login") or "").strip()
    password = str(given.get("password") or "")
    api_key = str(given.get("api_key") or "").strip()
    if not login or not password:
        fail("input", "Login and password are required (bug list links need the password).")
    server = Server(base, {"servers": {}, "products": {}})
    server.login, server.password, server.api_key = login, password, api_key or None
    try:
        version = server.rest("GET", "version", auth=False).get("version")
    except (BugzillaError, AttributeError) as e:
        fail("server", e)
    try:
        server.web()
    except LoginRefused as e:
        fail(e.reason, e, detail=e.detail, remaining=e.remaining, minutes=e.minutes, until=e.until)
    except BugzillaError as e:
        fail("server", e)
    name, real = login, ""
    try:
        users = server.rest("GET", "user", {"names": login}).get("users") or []
        if users:
            name, real = users[0].get("name") or login, users[0].get("real_name") or ""
    except BugzillaError as e:
        if api_key:
            fail("api_key", e)
    if api_key:
        try:
            owner = server.rest("GET", "whoami").get("name") or ""
        except BugzillaError:
            owner = ""  # servers before 5.1 have no whoami: the key works, whose it is stays unchecked
        if owner and owner.lower() != name.lower():
            fail("api_key", "The API key belongs to %s, not %s." % (owner, name))
    cfg = load_config()
    entry = cfg["servers"].setdefault(base, {})
    entry.update({"login": name, "password": password, "name": real})
    for key, value in (("api_key", api_key), ("token", server.token)):
        if value:
            entry[key] = value
        else:
            entry.pop(key, None)
    cfg["default_server"] = base
    save_config(cfg)
    print(json.dumps({"ok": True, "server": base, "login": name, "name": real, "api_key": bool(api_key),
                      "version": version or ""}))


def cmd_logout(args):
    """Forgets the account of a server (the default one without an argument); the address stays, so the
    next login can offer it. Its session token ends on Bugzilla too (that session only), when reachable."""
    cfg = load_config()
    base = (base_of(args.server) or args.server.rstrip("/")) if args.server else default_base(cfg)
    entry = cfg["servers"].get(base or "")
    if entry is not None:
        token = entry.get("token")
        for key in ("login", "password", "api_key", "name", "token"):
            entry.pop(key, None)
        save_config(cfg)
        if token:
            try:
                Server(base, {"servers": {}, "products": {}}).rest(
                    "GET", "logout", {"Bugzilla_token": token}, auth=False, timeout=5)
            except BugzillaError:
                pass  # offline: the session expires by itself
    print(json.dumps({"ok": True, "server": base or ""}))


def cmd_map(args):
    cfg = load_config()
    if args.map_cmd == "show":
        print(json.dumps(cfg["products"], indent=2, ensure_ascii=False))
    elif args.map_cmd == "get":
        entry = cfg["products"].get(args.product)
        if not entry:
            sys.exit(1)
        print(json.dumps(entry, ensure_ascii=False))
    elif args.map_cmd == "set":
        repo = os.path.abspath(os.path.expanduser(args.repo))
        if not os.path.isdir(repo):
            raise BugzillaError("Not a directory: %s" % repo)
        entry = {"repo": repo}
        if args.branch:
            entry["branch"] = args.branch
        if args.note:
            entry["note"] = args.note
        cfg["products"][args.product] = entry
        save_config(cfg)
        print("%r -> %s" % (args.product, json.dumps(entry, ensure_ascii=False)))


def cmd_statuses(args):
    cfg = load_config()
    base = (args.url or default_base(cfg) or "").rstrip("/")
    server = Server(base, cfg)
    for name, v in server.workflow().items():
        print("%-12s %-6s -> %s" % (name, "open" if v["open"] else "closed", ", ".join(v["to"])))
    print("resolutions: " + ", ".join(server.resolutions()))


def cmd_ids(args):
    server, explicit, listed = resolve_targets(args.targets, args.url)
    print(" ".join(str(i) for i in explicit + listed))


def cmd_frames(args):
    out = args.out or os.path.splitext(args.video)[0] + ".frames.jpg"
    res = contact_sheet(args.video, out, count=args.count, cols=args.cols, width=args.width,
                        every=args.every, start=args.start, end=args.end)
    print(json.dumps(res, ensure_ascii=False))


def utf8_output():
    """Vietnamese text out to any console or pipe: Windows would use its code page and fail on it."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def main(argv=None):
    utf8_output()
    p = argparse.ArgumentParser(prog="bugzilla.py", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--url", help="Bugzilla base URL when targets are plain ids")
    sub = p.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch", help="read bugs (links / saved searches / ids) with comments and media")
    f.add_argument("targets", nargs="+", help="show_bug.cgi or buglist.cgi links, or bug ids")
    f.add_argument("--out", help="work dir (default ~/.cache/bugzilla-kit/<host>/<timestamp>)")
    f.add_argument("--include-closed", action="store_true", help="keep closed bugs from lists")
    f.add_argument("--all-assignees", action="store_true", help="keep list bugs assigned to other people")
    f.add_argument("--no-media", action="store_true", help="skip downloading attachments")
    f.set_defaults(func=cmd_fetch)

    a = sub.add_parser("apply", help="apply plan.json: status/resolution + one comment per bug")
    a.add_argument("plan")
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--only", nargs="*", help="bug ids to apply")
    a.add_argument("--force", action="store_true", help="send comments that fail the style lint")
    a.add_argument("--attach-root", dest="attach_root", action="append", metavar="DIR",
                   help="upload only attachments inside this folder (repeatable; default: any file the plan lists)")
    a.set_defaults(func=cmd_apply)

    u = sub.add_parser("update", help="one bug: --action fixed|needinfo|later|wontfix|duplicate|comment")
    u.add_argument("bug")
    u.add_argument("--action", required=True)
    u.add_argument("--comment", required=True)
    u.add_argument("--dupe-of")
    u.add_argument("--attach", nargs="*", help="files (e.g. screenshots) to attach after the comment")
    u.add_argument("--dry-run", action="store_true")
    u.add_argument("--force", action="store_true")
    u.set_defaults(func=cmd_update)

    r = sub.add_parser("report", help="summary table of a plan (and optional CSV for a sheet)")
    r.add_argument("plan")
    r.add_argument("--csv")
    r.set_defaults(func=cmd_report)

    c = sub.add_parser("config", help="credentials and defaults (~/.config/bugzilla-kit/config.json)")
    csub = c.add_subparsers(dest="config_cmd", required=True)
    csub.add_parser("show")
    cs = csub.add_parser("set-server")
    cs.add_argument("server")
    cs.add_argument("--login", help="with --login, the password is asked in the terminal")
    cs.add_argument("--password", help=argparse.SUPPRESS)  # still taken; visible to other users in argv
    cs.add_argument("--api-key", dest="api_key")
    cs.add_argument("--default", action="store_true")
    cc = csub.add_parser("check")
    cc.add_argument("server", nargs="?")
    c.set_defaults(func=cmd_config)

    li = sub.add_parser("login", help="check an account and save it (JSON on stdin: login, password, api_key)")
    li.add_argument("server", help="Bugzilla address, or any link to it")
    li.set_defaults(func=cmd_login)

    lo = sub.add_parser("logout", help="forget the saved account of a server (default: the default server)")
    lo.add_argument("server", nargs="?")
    lo.set_defaults(func=cmd_logout)

    m = sub.add_parser("map", help="Bugzilla product -> local repo")
    msub = m.add_subparsers(dest="map_cmd", required=True)
    msub.add_parser("show")
    mg = msub.add_parser("get")
    mg.add_argument("product")
    ms = msub.add_parser("set")
    ms.add_argument("product")
    ms.add_argument("repo")
    ms.add_argument("--branch")
    ms.add_argument("--note")
    m.set_defaults(func=cmd_map)

    s = sub.add_parser("statuses", help="server workflow and resolutions")
    s.set_defaults(func=cmd_statuses)

    i = sub.add_parser("ids", help="print the bug ids behind links")
    i.add_argument("targets", nargs="+")
    i.set_defaults(func=cmd_ids)

    fr = sub.add_parser("frames", help="custom contact sheet of a video (e.g. --every 1 for timing bugs)")
    fr.add_argument("video")
    fr.add_argument("--out")
    fr.add_argument("--count", type=int, default=12)
    fr.add_argument("--every", type=float)
    fr.add_argument("--cols", type=int, default=6)
    fr.add_argument("--width", type=int, default=170)
    fr.add_argument("--start", type=float)
    fr.add_argument("--end", type=float)
    fr.set_defaults(func=cmd_frames)

    args = p.parse_args(argv)
    try:
        args.func(args)
    except BugzillaError as e:
        print("error: %s" % e, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
