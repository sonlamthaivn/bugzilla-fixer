#!/usr/bin/env python3
"""Offline self-test of bugzilla.py (against a local mock Bugzilla) and cocos_prefab.py.

Run: python3 selftest.py   - touches no real server and no real config.
"""
import base64
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp(prefix="bugzilla-kit-test-")
os.environ["BUGZILLA_KIT_CONFIG"] = os.path.join(TMP, "config.json")
os.environ["BUGZILLA_KIT_CACHE"] = os.path.join(TMP, "cache")
for var in ("BUGZILLA_URL", "BUGZILLA_LOGIN", "BUGZILLA_PASSWORD", "BUGZILLA_API_KEY"):
    os.environ.pop(var, None)

spec = importlib.util.spec_from_file_location("bugzilla", os.path.join(HERE, "bugzilla.py"))
bz = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bz)

ME = "dev@example.com"
STATE = {"puts": [], "bugs": {}, "comments": {}, "atts": {}}
# Bugzilla's sessions, kept across tests: the tokens it takes ("<user id>-<login cookie>"), every REST URL
# it was sent and how many times its login form was posted. take: False = a server that takes no token.
SESSIONS = {"tokens": set(), "next": 1, "urls": [], "posts": 0, "take": True}
DEAD = "The cookies or token provide were not valid or have expired. You may login again to get new cookies or a new token."
WORKFLOW = [
    ("CONFIRMED", True, ["IN_PROGRESS", "RESOLVED", "CLOSED"]),
    ("IN_PROGRESS", True, ["CONFIRMED", "RESOLVED"]),
    ("REOPENED", True, ["CONFIRMED", "IN_PROGRESS", "RESOLVED", "CLOSED"]),
    ("RESOLVED", False, ["CONFIRMED", "REOPENED", "CLOSED"]),
    ("VERIFIED", False, ["REOPENED"]),
]


def reset():
    STATE["puts"] = []
    STATE["bugs"] = {i: {"id": i, "summary": "Bug %d" % i, "status": "CONFIRMED", "resolution": "",
                         "assigned_to": ME, "product": "Game", "component": "UI"} for i in range(1, 10)}
    STATE["bugs"][8]["status"] = "VERIFIED"
    STATE["bugs"][8]["resolution"] = "FIXED"
    STATE["comments"] = {i: [{"count": 0, "creator": "qa@example.com", "text": "steps", "time": "t"}] for i in range(1, 10)}
    STATE["atts"] = {i: [] for i in range(1, 10)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    # Bugzilla 5.0's error pages for a refused login (the invalid one in the 4.x table layout).
    INVALID = ('<title>Invalid Login Or Password</title><table><tr><td id="error_msg" class="throw_error">'
               "The login or password you entered is not valid.%s</td></tr></table>")
    WARNING = (" If you do not enter the correct password after 2 more attempt(s), you will be locked out of"
               " this account for 30 minutes. To avoid being locked out, you can reset your password.")
    LOCKED = ('<title>Account Locked</title><div id="error_msg" class="throw_error">Your IP (127.0.0.1) has been'
              " locked out of this account until 2026-12-08 16:05:12 ICT, as you have exceeded the maximum number"
              " of login attempts.</div>")
    DISABLED = ('<title>Account Disabled</title><div id="error_msg" class="throw_error">Left the company &amp; the'
                " team. <hr> If you believe your account should be restored, please send email to"
                " admin@example.com explaining why.</div>")

    def web_login(self, method):
        """index.cgi: the login form (a token and a request cookie), then the logged-in cookie for ME/pw, or the
        error page: locked@ and gone@ are locked and disabled accounts, the password "almost" gets the warning."""
        if method == "GET":
            body = b'<form><input type="hidden" name="Bugzilla_login_token" value="tok"></form>'
            cookies = ["Bugzilla_login_request_cookie=r1; Path=/"]
        else:
            SESSIONS["posts"] += 1
            form = urllib.parse.parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
            who, password = form.get("Bugzilla_login", [""])[0], form.get("Bugzilla_password", [""])[0]
            good = (who, password, form.get("Bugzilla_login_token")) == (ME, "pw", ["tok"])
            page = (self.LOCKED if who.startswith("locked@") else self.DISABLED if who.startswith("gone@")
                    else self.INVALID % (self.WARNING if password == "almost" else ""))
            body, cookies = ("<html>welcome</html>" if good else page).encode(), []
            if good:  # a new session: user id 1 and a login cookie of its own
                cookie = "c%d" % SESSIONS["next"]
                SESSIONS["next"] += 1
                SESSIONS["tokens"].add("1-" + cookie)
                cookies = ["Bugzilla_login=1; Path=/", "Bugzilla_logincookie=%s; Path=/" % cookie]
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        for cookie in cookies:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(body)

    def route(self, method):
        u = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/index.cgi":
            return self.web_login(method)
        SESSIONS["urls"].append(self.path)
        if u.path == "/rest/version":
            return self.reply(200, {"version": "5.0.6"})
        if u.path == "/rest/logout":  # ends the session of the token only
            SESSIONS["tokens"].discard(q.get("Bugzilla_token", [""])[0])
            return self.reply(200, {})
        if "Bugzilla_api_key" in q:
            if q["Bugzilla_api_key"] != ["key1"]:
                return self.reply(400, {"error": True, "code": 306, "message": "The API key you specified is invalid."})
        elif "Bugzilla_token" in q:
            if not SESSIONS["take"] or q["Bugzilla_token"][0] not in SESSIONS["tokens"]:
                return self.reply(400, {"error": True, "code": 32000, "message": DEAD})
        elif q.get("Bugzilla_login") != [ME] or q.get("Bugzilla_password") != ["pw"]:
            return self.reply(401, {"error": True, "code": 300, "message": "login required"})
        path = u.path[len("/rest/"):]
        if path == "whoami":
            return self.reply(200, {"name": ME})
        if path == "user":
            return self.reply(200, {"users": [{"id": 1, "name": ME, "real_name": "Trần Minh Dũng"}]})
        if path == "field/bug/bug_status":
            return self.reply(200, {"fields": [{"values": [
                {"name": n, "is_open": o, "can_change_to": [{"name": t} for t in to]} for n, o, to in WORKFLOW]}]})
        if path == "field/bug/resolution":
            return self.reply(200, {"fields": [{"values": [{"name": r} for r in
                                                           ("", "FIXED", "NeedInfo", "WONTFIX", "DUPLICATE", "LATER")]}]})
        if path == "bug" and method == "GET":
            ids = [int(x) for x in q["id"][0].split(",")]
            return self.reply(200, {"bugs": [dict(STATE["bugs"][i]) for i in ids if i in STATE["bugs"]]})
        parts = path.split("/")
        if parts[0] == "bug" and len(parts) == 3 and parts[2] == "comment":
            bid = int(parts[1])
            return self.reply(200, {"bugs": {str(bid): {"comments": STATE["comments"][bid]}}})
        if parts[0] == "bug" and len(parts) == 3 and parts[2] == "attachment" and method == "GET":
            bid = int(parts[1])
            return self.reply(200, {"bugs": {str(bid): STATE["atts"][bid]}})
        if parts[0] == "bug" and len(parts) == 3 and parts[2] == "attachment" and method == "POST":
            bid = int(parts[1])
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            data = base64.b64decode(body["data"])
            att_id = 100 + sum(len(v) for v in STATE["atts"].values())
            STATE["atts"][bid].append({"id": att_id, "file_name": body["file_name"], "size": len(data),
                                       "creator": ME, "is_obsolete": False, "summary": body["summary"],
                                       "content_type": body["content_type"]})
            STATE["comments"][bid].append({"count": len(STATE["comments"][bid]), "creator": ME, "time": "t",
                                           "text": "Created attachment %d\n%s" % (att_id, body["summary"])})
            return self.reply(201, {"ids": [att_id]})
        if parts[0] == "bug" and len(parts) == 2 and method == "PUT":
            bid = int(parts[1])
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            STATE["puts"].append((bid, body))
            bug = STATE["bugs"][bid]
            if "dupe_of" in body:
                bug.update(status="RESOLVED", resolution="DUPLICATE")
            if "status" in body:
                bug["status"] = body["status"]
            if "resolution" in body:
                bug["resolution"] = body["resolution"]
            if "comment" in body:
                STATE["comments"][bid].append({"count": len(STATE["comments"][bid]), "creator": ME,
                                               "text": body["comment"]["body"], "time": "t"})
            return self.reply(200, {"bugs": [{"id": bid, "changes": {}}]})
        return self.reply(404, {"error": True, "message": "no route " + path})

    def do_GET(self):
        self.route("GET")

    def do_PUT(self):
        self.route("PUT")

    def do_POST(self):
        self.route("POST")


def run(name, fn):
    reset()
    fn()
    print("PASS", name)


def main():
    httpd = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_port
    cfg = bz.load_config()
    cfg["servers"][base] = {"login": ME, "password": "pw"}
    cfg["default_server"] = base
    bz.save_config(cfg)
    assert os.name == "nt" or oct(os.stat(os.environ["BUGZILLA_KIT_CONFIG"]).st_mode & 0o777) == "0o600"
    server = bz.Server(base)

    def targets():
        assert bz.parse_target("17645") == ("ids", None, [17645])
        assert bz.parse_target("#1, 2;3") == ("ids", None, [1, 2, 3])
        assert bz.parse_target("http://h:8888/show_bug.cgi?id=42") == ("ids", "http://h:8888", [42])
        kind, b, link = bz.parse_target("https://h/bz/buglist.cgi?cmdtype=dorem&namedcmd=X&list_id=1")
        assert (kind, b) == ("list", "https://h/bz")
        assert bz.base_of("http://h:8888/bugzilla/show_bug.cgi?id=1") == "http://h:8888/bugzilla"
    run("links and ids are parsed; base URL keeps a path prefix", targets)

    def mapping():
        t = server.target("needinfo")
        assert (t["status"], t["resolution"]) == ("RESOLVED", "NeedInfo"), t
        assert server.target("later")["resolution"] == "LATER"
    run("actions map to the server's resolution names (NeedInfo, LATER)", mapping)

    plan = {
        "1": {"action": "fixed", "comment": "Đã sửa: nút to hơn."},
        "2": {"action": "needinfo", "comment": "Cần thêm thông tin: màn nào?"},
        "3": {"action": "later", "comment": "Để lại xử lý sau: hiệu năng."},
        "4": {"action": "wontfix", "comment": "Không phải lỗi: sandbox."},
        "5": {"action": "ask", "question": "Giữ hay bỏ avatar?"},
        "6": {"action": "", "comment": ""},
        "7": {"action": "comment", "comment": "Ghi chú thêm."},
        "8": {"action": "fixed", "comment": "Đã sửa: x."},
        "9": {"action": "fixed", "comment": "Đã sửa. Có trong bản build tiếp theo."},
    }

    def dry():
        results = {k: bz.apply_one(server, int(k), v, dry_run=True) for k, v in plan.items()}
        assert STATE["puts"] == [], STATE["puts"]
        assert results["1"]["result"] == "would-update"
        assert results["5"]["result"] == "needs-your-confirmation" and "avatar" in results["5"]["question"]
        assert results["6"]["result"] == "pending"
    run("dry run writes nothing; ask and empty entries stay untouched", dry)

    def apply():
        results = {k: bz.apply_one(server, int(k), v) for k, v in plan.items()}
        b = STATE["bugs"]
        assert (b[1]["status"], b[1]["resolution"]) == ("RESOLVED", "FIXED")
        assert (b[2]["status"], b[2]["resolution"]) == ("RESOLVED", "NeedInfo")
        assert b[3]["resolution"] == "LATER" and b[4]["resolution"] == "WONTFIX"
        assert b[5]["status"] == "CONFIRMED" and b[6]["status"] == "CONFIRMED"
        assert b[7]["status"] == "CONFIRMED" and STATE["comments"][7][-1]["text"] == "Ghi chú thêm."
        assert results["8"]["result"] == "error" and "workflow" in results["8"]["error"]
        assert results["9"]["result"] == "error" and "build" in results["9"]["error"]
        assert b[9]["status"] == "CONFIRMED"
        puts = len(STATE["puts"])
        again = {k: bz.apply_one(server, int(k), v) for k, v in plan.items()}
        assert len(STATE["puts"]) == puts, "re-running must not post again"
        assert again["1"]["result"] == "unchanged"
        assert sum(1 for c in STATE["comments"][1] if c["creator"] == ME) == 1
    run("apply sets status/resolution, comments once, honours workflow and the build-phrase lint", apply)

    def duplicate():
        r = bz.apply_one(server, 1, {"action": "duplicate", "comment": "Trùng bug #2."})
        assert r["result"] == "error"
        r = bz.apply_one(server, 1, {"action": "duplicate", "comment": "Trùng bug #2.", "dupe_of": 2})
        assert STATE["bugs"][1]["resolution"] == "DUPLICATE", r
    run("duplicate needs dupe_of", duplicate)

    def resolved_to_other_resolution():
        bz.apply_one(server, 2, {"action": "needinfo", "comment": "Cần thêm thông tin: màn nào?"})
        assert bz.bug_flags({"status": "RESOLVED", "resolution": "NeedInfo"},
                            STATE["comments"][2], ME) == ["commented-before", "needinfo-waiting"]
        STATE["comments"][2].append({"count": 9, "creator": "qa@example.com", "text": "Màn Shop", "time": "t"})
        assert bz.bug_flags({"status": "RESOLVED", "resolution": "NeedInfo"},
                            STATE["comments"][2], ME) == ["commented-before", "needinfo-answered"]
        r = bz.apply_one(server, 2, {"action": "fixed", "comment": "Đã sửa: màn Shop."})
        assert (STATE["bugs"][2]["status"], STATE["bugs"][2]["resolution"]) == ("RESOLVED", "FIXED"), r
    run("an answered NeedInfo bug can be resolved FIXED", resolved_to_other_resolution)

    def attachments():
        shot = os.path.join(TMP, "shot.png")
        with open(shot, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + b"x" * 64)
        entry = {"action": "needinfo", "comment": "Cần thêm thông tin: màn nào? (xem ảnh)", "attachments": ["shot.png"]}
        dry = bz.apply_one(server, 3, entry, dry_run=True, base_dir=TMP)
        assert dry["result"] == "would-update" and dry["attach"] == ["shot.png"], dry
        assert STATE["atts"][3] == []
        r = bz.apply_one(server, 3, entry, base_dir=TMP)
        assert r["result"] == "updated" and r["attached"] == 1, r
        assert (STATE["bugs"][3]["status"], STATE["bugs"][3]["resolution"]) == ("RESOLVED", "NeedInfo")
        att = STATE["atts"][3][0]
        assert (att["file_name"], att["content_type"], att["size"]) == ("shot.png", "image/png", 72), att
        again = bz.apply_one(server, 3, entry, base_dir=TMP)
        assert again["result"] == "unchanged" and len(STATE["atts"][3]) == 1, "an attachment is uploaded once"
        missing = bz.apply_one(server, 4, {"action": "fixed", "comment": "Đã sửa: x.", "attachments": ["/nope.png"]})
        assert missing["result"] == "error" and "not found" in missing["error"]
        assert STATE["bugs"][4]["status"] == "CONFIRMED", "nothing is sent when an attachment is missing"
        # --attach-root: only files inside the given folders go out (an agent may write plan.json).
        images = os.path.join(TMP, "images")
        os.makedirs(images, exist_ok=True)
        mine = os.path.join(images, "mine.png")
        with open(mine, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + b"y" * 32)
        entry = {"action": "fixed", "comment": "Đã sửa: y.", "attachments": [shot]}
        outside = bz.apply_one(server, 5, entry, roots=[images])
        assert outside["result"] == "error" and "outside" in outside["error"], outside
        assert STATE["bugs"][5]["status"] == "CONFIRMED" and STATE["atts"][5] == [], "nothing is sent for that bug"
        try:
            os.symlink(shot, os.path.join(images, "link.png"))
            linked = bz.apply_one(server, 5, dict(entry, attachments=["images/link.png"]), base_dir=TMP, roots=[images])
            assert linked["result"] == "error" and "outside" in linked["error"], "a link out of the folder is outside"
        except (OSError, NotImplementedError):
            pass  # Windows without the right to make links
        inner = bz.apply_one(server, 5, dict(entry, attachments=[mine]), roots=[images])
        assert inner["result"] == "updated" and inner["attached"] == 1, inner
    run("plan attachments are uploaded after the comment, once, and missing files stop the update", attachments)

    def plan_keys():
        work = tempfile.mkdtemp(dir=TMP)
        plan = os.path.join(work, "plan.json")
        with open(plan, "w", encoding="utf-8") as f:
            json.dump({"server": base, "bugs": {"6": {"action": "comment", "comment": "Ghi chú."}, "ghi chú": "x", "7": "?"}}, f)
        script = [sys.executable, os.path.join(HERE, "bugzilla.py"), "apply", plan]
        r = subprocess.run(script + ["--only", "6", "7"], capture_output=True)
        assert r.returncode == 0, r.stderr
        assert STATE["comments"][6][-1]["text"] == "Ghi chú." and STATE["bugs"][7]["status"] == "CONFIRMED"
        r = subprocess.run(script, capture_output=True)
        assert r.returncode == 1 and "not a bug id" in r.stdout.decode("utf-8"), r.stdout
    run("apply skips plan keys that are not bug ids, and entries that are not objects", plan_keys)

    def tokens():
        saved = bz.load_config()
        cfg = bz.load_config()
        cfg["servers"][base].pop("token", None)
        bz.save_config(cfg)
        SESSIONS.update(urls=[], posts=0)
        bz.Server(base).bugs([1])
        token = bz.load_config()["servers"][base].get("token")
        assert token in SESSIONS["tokens"] and SESSIONS["posts"] == 1, "the web login's session is the REST token, kept"
        bz.Server(base).bugs([2])
        assert SESSIONS["posts"] == 1, "the next runs use the kept token: no new login"
        SESSIONS["tokens"].discard(token)  # expired, logged out, or the password changed
        bz.Server(base).bugs([3])
        renewed = bz.load_config()["servers"][base].get("token")
        assert renewed in SESSIONS["tokens"] and renewed != token and SESSIONS["posts"] == 2, "a dropped token is renewed"
        assert not any("Bugzilla_password" in u for u in SESSIONS["urls"]), "the password is in no URL"
        os.environ["BUGZILLA_LOGIN"] = "someone@example.com"
        try:
            assert bz.Server(base).token is None, "an account from the environment never uses the saved token"
        finally:
            del os.environ["BUGZILLA_LOGIN"]
        SESSIONS["take"] = False  # a server that takes no token: the password, as before
        try:
            plain = bz.Server(base)
            plain.bugs([4])
            plain.bugs([5])
            assert "token" not in bz.load_config()["servers"][base] and SESSIONS["posts"] == 3, "one try per run"
            assert any("Bugzilla_password" in u for u in SESSIONS["urls"])
        finally:
            SESSIONS["take"] = True
        cfg = bz.load_config()
        cfg["servers"][base].update(password="old", token="1-gone")  # the password changed on Bugzilla
        bz.save_config(cfg)
        try:
            bz.Server(base).bugs([1])
            raise AssertionError("a refused password must stop the run")
        except bz.LoginRefused as e:
            assert e.reason == "password", e
        assert SESSIONS["posts"] == 4, "one failed login per run, as with the password in each call"
        assert "token" not in bz.load_config()["servers"][base], "the dead token is dropped"
        bz.save_config(saved)
    run("REST calls carry a session token from the web login, renewed when dropped, never the password", tokens)

    def intermittent():
        flag = lambda summary, text, who="qa@example.com": "intermittent" in bz.bug_flags(
            {"status": "CONFIRMED", "summary": summary}, [{"creator": who, "text": text}], ME)
        assert flag("Popup đè", "Chỉ gặp 1 lần khi vừa về Home")
        assert flag("Popup đè", "thu lai nhieu lan nhung ko tai hien duoc")
        assert flag("Thỉnh thoảng bị nháy icon Gold", "")
        assert flag("Crash", "Happens sometimes; can't reproduce on iPhone")
        assert not flag("Popup How to Play hiển thị lặp 4 lần", "Click 1 lần vào nút Battle")
        assert not flag("Màn Ingame bị bé", "Điều chỉnh phù hợp với tỷ lệ màn hình")
        assert flag("Popup đè", "Tỉ lệ gặp khoảng 2/10")
        assert not flag("Popup đè", "Đã sửa, không tái hiện được nữa", who=ME), "the developer's own words do not count"
    run("reports of bugs seen once / sometimes / not reproducible are flagged intermittent", intermittent)

    # cocos_prefab.py on a tiny prefab
    prefab = os.path.join(TMP, "a.prefab")
    data = [{"__type__": "cc.Prefab", "data": {"__id__": 1}},
            {"__type__": "cc.Node", "_name": "root", "_parent": None, "_children": [{"__id__": 2}],
             "_active": True, "_components": [], "_prefab": {"__id__": 5}, "_opacity": 255,
             "_color": {"r": 255, "g": 255, "b": 255}, "_contentSize": {"width": 750, "height": 1336},
             "_anchorPoint": {"x": 0.5, "y": 0.5}, "_trs": {"array": [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]}},
            {"__type__": "cc.Node", "_name": "btn", "_parent": {"__id__": 1}, "_children": [],
             "_active": False, "_components": [{"__id__": 3}], "_prefab": {"__id__": 6}, "_opacity": 255,
             "_color": {"r": 255, "g": 255, "b": 255}, "_contentSize": {"width": 50, "height": 50},
             "_anchorPoint": {"x": 0.5, "y": 0.5}, "_trs": {"array": [214, 0, 0, 0, 0, 0, 1, 1, 1, 1]}},
            {"__type__": "cc.Button", "node": {"__id__": 2}, "clickEvents": [{"__id__": 4}]},
            {"__type__": "cc.ClickEvent", "target": {"__id__": 1}, "_componentId": "abc", "handler": "onHome"},
            {"__type__": "cc.PrefabInfo", "root": {"__id__": 1}, "asset": {"__id__": 0}, "fileId": "f1"},
            {"__type__": "cc.PrefabInfo", "root": {"__id__": 1}, "asset": {"__id__": 0}, "fileId": "f2"}]
    with open(prefab, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, indent=2) + "\n")
    other = os.path.join(TMP, "b.prefab")
    with open(other, "w", encoding="utf-8") as f:
        f.write(json.dumps(data[:2] + [data[5]], indent=2).replace('"_children": [\n        {\n          "__id__": 2\n        }\n      ]', '"_children": []') + "\n")
    tool = [sys.executable, os.path.join(HERE, "cocos_prefab.py")]

    def prefab_tools():
        b = json.load(open(other))
        b[1]["_children"] = []
        b[1]["_prefab"] = {"__id__": 2}
        with open(other, "w", encoding="utf-8") as f:
            f.write(json.dumps(b, indent=2) + "\n")
        subprocess.run(tool + ["set", prefab, "2:active=true", "2:s=1.2", "2:y=-10"], check=True, capture_output=True)
        d = json.load(open(prefab))
        assert d[2]["_active"] is True and d[2]["_trs"]["array"][7:9] == [1.2, 1.2] and d[2]["_trs"]["array"][1] == -10
        assert subprocess.run(tool + ["check", prefab], capture_output=True).returncode == 0
        subprocess.run(tool + ["copy", prefab, "2", other, "1", "--handler", "onBack", "--component", "xyz"],
                       check=True, capture_output=True)
        o = json.load(open(other))
        click = [x for x in o if x.get("__type__") == "cc.ClickEvent"][0]
        assert (click["handler"], click["_componentId"], click["target"]) == ("onBack", "xyz", {"__id__": 1})
        assert subprocess.run(tool + ["check", other], capture_output=True).returncode == 0
        out = subprocess.run(tool + ["uuid", "2ccb8438-2f2f-400e-8a59-a19ac85dc6ca"], capture_output=True, text=True).stdout
        assert "2ccb8Q4Ly9ADopZoZrIXcbK" in out, out
    run("cocos_prefab set/check/copy/uuid", prefab_tools)

    def login_logout():
        script = [sys.executable, os.path.join(HERE, "bugzilla.py")]

        def login(url, **secrets):
            r = subprocess.run(script + ["login", url], input=json.dumps(secrets).encode(), capture_output=True)
            if secrets.get("password"):
                assert secrets["password"] not in (r.stdout + r.stderr).decode(), "the password is never printed"
            return r.returncode, json.loads(r.stdout)

        saved = bz.load_config()
        code, out = login(base, login=ME, password="wrong")
        assert (code, out["ok"], out["reason"], out["remaining"]) == (1, False, "password", None), out
        code, out = login(base, login="nobody@example.com", password="pw")
        assert (code, out["reason"]) == (1, "password"), "a login Bugzilla does not know reads as a wrong password"
        code, out = login(base, login=ME, password="almost")
        assert (out["reason"], out["remaining"], out["minutes"]) == ("password", 2, 30), out
        code, out = login(base, login="locked@example.com", password="pw")
        assert (out["reason"], out["until"]) == ("locked", "2026-12-08 16:05:12 ICT"), out
        code, out = login(base, login="gone@example.com", password="pw")
        assert (out["reason"], out["detail"]) == ("disabled", "Left the company & the team."), out
        code, out = login(base, login=ME, password="pw", api_key="nope")
        assert (code, out["reason"]) == (1, "api_key"), out
        code, out = login(base + "/missing", login=ME, password="pw")
        assert (code, out["reason"]) == (1, "server"), out
        code, out = login("bugzilla.example.com", login=ME, password="pw")
        assert (code, out["reason"]) == (1, "input"), out
        assert bz.load_config() == saved, "a failed login changes nothing"
        code, out = login(base + "/show_bug.cgi?id=3", login=" " + ME, password="pw", api_key="key1")
        assert code == 0 and out == {"ok": True, "server": base, "login": ME, "name": "Trần Minh Dũng", "api_key": True,
                                     "version": "5.0.6"}, out
        cfg = bz.load_config()
        assert cfg["default_server"] == base and cfg["servers"][base] == {
            "login": ME, "password": "pw", "name": "Trần Minh Dũng", "api_key": "key1"}, cfg
        assert os.name == "nt" or oct(os.stat(os.environ["BUGZILLA_KIT_CONFIG"]).st_mode & 0o777) == "0o600"
        code, out = login(base, login=ME, password="pw")
        entry = bz.load_config()["servers"][base]
        assert code == 0 and "api_key" not in entry, "a login without a key drops the old one"
        assert entry["token"] in SESSIONS["tokens"], "the sign-in's session is kept as the token"
        r = subprocess.run(script + ["config", "show"], capture_output=True, text=True)
        assert r.returncode == 0 and entry["token"] not in r.stdout, "show masks the token"
        r = subprocess.run(script + ["logout"], capture_output=True, text=True)
        assert r.returncode == 0 and json.loads(r.stdout) == {"ok": True, "server": base}
        cfg = bz.load_config()
        assert cfg["servers"][base] == {} and cfg["default_server"] == base, cfg
        assert entry["token"] not in SESSIONS["tokens"], "logout ends the session on Bugzilla too"
        bz.save_config(saved)
        assert not [f for f in os.listdir(TMP) if f.endswith(".tmp")], "no temporary config file is left"
    run("login checks the password and the API key, saves the account; logout forgets it", login_logout)

    httpd.shutdown()
    print("all self-tests passed (%s)" % TMP)


if __name__ == "__main__":
    main()
