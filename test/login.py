"""`fibre login` in a real terminal against a test stack: the browser's part is played here (a session made from an
email link in the stack's own database). Needs FIBRE_API_URL, FIBRE_CONSOLE_URL and FIBRE_TEST_COOKIE (a signed-in
console session); FIBRE_BIN tests a standalone binary. python3 test/login.py"""
import json, os, pty, re, shutil, signal, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
API, CONSOLE, COOKIE = (os.environ[k] for k in ("FIBRE_API_URL", "FIBRE_CONSOLE_URL", "FIBRE_TEST_COOKIE"))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG = tempfile.mkdtemp(prefix="fibre-login-")
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a): return None
http = urllib.request.build_opener(NoRedirect)
def get(url, data=None, headers={}):
    try: r = http.open(urllib.request.Request(url, data=data, headers=headers), timeout=10)
    except urllib.error.HTTPError as e: r = e
    return r.status, r.headers.get("location"), r.read().decode()
class Cli:
    def __init__(self, *args, **env):
        self.pid, self.fd = pty.fork()
        self.out = ""
        if self.pid == 0:
            e = {k: v for k, v in os.environ.items() if not k.startswith(("SSH_", "FIBRE_API_KEY", "FIBRE_TOKEN"))}
            e.update(FIBRE_CONFIG_DIR=CONFIG, NO_COLOR="1", DISPLAY=":99", PATH=e["PATH"]); e.pop("CI", None); e.update(env)
            cmd = [os.environ["FIBRE_BIN"]] if os.environ.get("FIBRE_BIN") else ["node", f"{ROOT}/dist/index.js"]
            os.execvpe(cmd[0], [*cmd, *args], e)
        # a terminal reads all the time; one that does not would hold the CLI up on macOS
        threading.Thread(target=self.read, daemon=True).start()
    def read(self):
        while True:
            try: b = os.read(self.fd, 65536)
            except OSError: return
            if not b: return
            self.out += b.decode(errors="replace")
    def until(self, pattern, secs=15):
        end = time.time() + secs
        while time.time() < end:
            m = re.search(pattern, self.out, re.S)
            if m: return m
            time.sleep(0.05)
        raise AssertionError(f"no {pattern!r} in:\n{self.out}")
    def end(self, secs=10):
        t = time.time()
        while time.time() - t < secs:
            p, st = os.waitpid(self.pid, os.WNOHANG)
            if p:
                time.sleep(0.2)
                return os.waitstatus_to_exitcode(st), round(time.time() - t, 1)
            time.sleep(0.05)
        os.kill(self.pid, signal.SIGKILL); os.waitpid(self.pid, 0); raise AssertionError(f"did not end:\n{self.out}")
def request(cli):
    url = cli.until(r"go to:\s+(http\S+/cli\?\S+)").group(1); cli.until("paste an API key")
    q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query)); assert set(q) == {"port", "state", "challenge", "name"}, q
    return q
def approve(q):
    st, _, body = get(f"{CONSOLE}/api/cli/approve", json.dumps({"challenge": q["challenge"], "name": q["name"]}).encode(),
        {"content-type": "application/json", "x-fibre-console": "1", "sec-fetch-site": "same-origin", "cookie": COOKIE})
    assert st == 201, (st, body); return json.loads(body)["code"]
def back(q, **p): return get(f"http://127.0.0.1:{q['port']}/callback?" + urllib.parse.urlencode({"state": q["state"], **p}))
def saved(): return os.path.exists(f"{CONFIG}/credentials.json")

c = Cli("login"); q = request(c)
assert get(f"http://127.0.0.1:{q['port']}/callback?state=wrong&code=x")[0] == 404, "a wrong state is ignored"
os.write(c.fd, b"\r"); time.sleep(0.4)
st, where, _ = back(q, code=approve(q)); assert (st, where) == (302, f"{CONSOLE}/cli?done"), (st, where)
code, took = c.end(); assert code == 0 and "Signed in." in c.out, (code, c.out)
assert "fb_" not in c.out, "the key is never printed"; assert os.stat(f"{CONFIG}/credentials.json").st_mode & 0o777 == 0o600
print(f"✓ one click signs in, and the CLI ends by itself ({took} s after the click)")
c = Cli("whoami", "--json"); c.until('"source"'); assert c.end()[0] == 0 and "fibre login" in c.out; print("✓ the saved key works")
c = Cli("logout"); c.end(); assert not saved()
c = Cli("login"); q = request(c); back(q, error="access_denied"); code, _ = c.end(); assert code == 4 and "Cancelled in the browser" in c.out and not saved(), (code, c.out); print("✓ Cancel says so")
c = Cli("login"); q = request(c); back(q, code="A" * 43); code, _ = c.end(); assert code == 4 and "run `fibre login` again" in c.out and not saved(), (code, c.out); print("✓ a made-up code is refused")
c = Cli("login"); request(c); os.write(c.fd, b"\x03"); code, took = c.end(); assert code == 1 and took < 3, (code, took, c.out); print("✓ Ctrl+C ends it")
c = Cli("login"); request(c); os.write(c.fd, b"not-a-key\r"); code, took = c.end(); assert code == 2 and took < 3, (code, took, c.out); print("✓ a pasted key is taken while the browser waits")
c = Cli("login", SSH_CONNECTION="1 2 3 4"); c.until("There is no browser here"); os.write(c.fd, b"\x03"); c.end(); assert "/cli?" not in c.out; print("✓ over SSH: paste a key, no browser")
shutil.rmtree(CONFIG)
