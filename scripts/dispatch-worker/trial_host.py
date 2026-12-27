"""Short-lived, single-workstation installer and development worker bridge."""
import argparse
import base64
from contextlib import ExitStack
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import time

from lan_proxy import DEFAULT_ALLOWED_CLIENT_IPS, DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT, create_server


SETUP_PORT = 8765
INSTALL_SECONDS = 2 * 60 * 60
BRIDGE_SECONDS = 24 * 60 * 60
DEV_ENV = Path.home() / "Library/Application Support/ZaomengDev5001/worker.env"
MAX_PEM = 16 * 1024


def private_dir(directory, create=False):
    if create:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("Invalid trial directory")
    if create and not any(directory.iterdir()):
        directory.chmod(0o700)
    if stat.S_IMODE(directory.stat().st_mode) != 0o700:
        raise ValueError("Trial directory must have mode 0700")


def publish(path, data):
    # Hard-linking a complete private temporary file cannot overwrite an existing entry.
    with tempfile.NamedTemporaryFile(dir=path.parent) as file:
        file.write(data)
        file.flush()
        os.link(file.name, path)


def openssl(*args, data=b""):
    result = subprocess.run(["/usr/bin/openssl", *args], input=data, capture_output=True,
                            timeout=15, check=True, env={"LC_ALL": "C"})
    return result.stdout


def prepare(directory):
    private_dir(directory, create=True)
    if any(os.path.lexists(directory / file) for file in ("server.crt", "server.key")):
        raise FileExistsError("TLS files already exist")
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        conf = Path(temp) / "req.cnf"
        key = Path(temp) / "server.key"
        conf.write_text(
            "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\n"
            f"subjectAltName=IP:{DEFAULT_LISTEN_HOST}\nbasicConstraints=critical,CA:FALSE\n"
            "extendedKeyUsage=serverAuth\n",
            encoding="ascii",
        )
        cert = openssl("req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "7",
                       "-config", conf, "-subj", "/CN=Zaomeng Trial", "-keyout", key)
        publish(directory / "server.key", key.read_bytes())
        publish(directory / "server.crt", cert)
    print("prepared: seven-day trial TLS certificate", flush=True)


def client_identity(pem):
    match = re.fullmatch(rb"-----BEGIN CERTIFICATE-----\r?\n([a-zA-Z0-9+/=\r\n]+)\r?\n"
                         rb"-----END CERTIFICATE-----(?:\r?\n)?", pem)
    if len(pem) > MAX_PEM or not match:
        raise ValueError("Expected one client PEM certificate")
    der = base64.b64decode(b"".join(match[1].splitlines()), validate=True)
    if openssl("x509", "-inform", "DER", "-outform", "DER", data=der) != der:
        raise ValueError("Unexpected trailing certificate data")
    canonical = ssl.DER_cert_to_PEM_cert(der).encode("ascii")
    # A dedicated self-signed leaf, not a CA capable of issuing more identities.
    names = openssl("x509", "-noout", "-subject", "-issuer", "-nameopt", "RFC2253", data=canonical).splitlines()
    if len(names) != 2 or names[0].partition(b"=")[2].strip() != names[1].partition(b"=")[2].strip():
        raise ValueError("Client certificate must be self-issued")
    purposes = openssl("x509", "-noout", "-purpose", data=canonical).splitlines()
    if b"SSL client : Yes" not in purposes or b"SSL client CA : No" not in purposes:
        raise ValueError("Not a client leaf certificate")
    with tempfile.NamedTemporaryFile() as cert:
        cert.write(canonical)
        cert.flush()
        verification = openssl("verify", "-check_ss_sig", "-purpose", "sslclient",
                               "-trusted", cert.name, cert.name)
        if verification.strip() != os.fsencode(cert.name) + b": OK":
            raise ValueError("Client certificate not verified")
    return hashlib.sha256(der).hexdigest(), canonical


def submit(directory, pem):
    digest, canonical = client_identity(pem)
    fingerprint = digest[:16]
    path = directory / (fingerprint + ".pem")
    try:
        publish(path, canonical)
    except FileExistsError:
        if path.is_symlink() or path.read_bytes() != canonical:
            raise ValueError("Certificate conflict")
    print("pair request pending:", fingerprint, flush=True)
    return fingerprint


def pending(directory, fingerprint):
    if not re.fullmatch("[0-9a-f]{16}", fingerprint):
        raise ValueError("Expected a 16-digit fingerprint")
    path = directory / (fingerprint + ".pem")
    if path.is_symlink() or not path.is_file():
        raise ValueError("Missing pairing request")
    digest, _ = client_identity(path.read_bytes())
    if digest[:16] != fingerprint:
        raise ValueError("Pairing request changed")
    return digest, path


def approve(directory, fingerprint):
    private_dir(directory)
    digest, _ = pending(directory, fingerprint)
    now = time.time()
    if now >= float((directory / "install-until").read_text()):
        raise ValueError("Installer expired")
    publish(directory / "approval", json.dumps({"sha256": digest, "approved": now}).encode())
    print("approved; awaiting bridge switch:", fingerprint, flush=True)


def dev_token():
    if DEV_ENV.is_symlink() or not DEV_ENV.is_file() or DEV_ENV.stat().st_uid != os.getuid():
        raise ValueError("Invalid local development config")
    config = {}
    for line in DEV_ENV.read_text(encoding="utf-8").splitlines():
        name, _, value = line.strip().removeprefix("export ").partition("=")
        name = name.strip()
        if name in ("DISPATCH_SITE_URL", "DISPATCH_WORKER_TOKEN"):
            fields = shlex.split(value, comments=True)
            if name in config or len(fields) != 1:
                raise ValueError("Invalid development config entry")
            config[name] = fields[0]
    if config.get("DISPATCH_SITE_URL") != "http://127.0.0.1:5001" or not config.get("DISPATCH_WORKER_TOKEN"):
        raise ValueError("Missing local development configuration")
    return config["DISPATCH_WORKER_TOKEN"]


class Installer(ThreadingHTTPServer):
    def verify_request(self, request, client_address):
        request.settimeout(15)
        return client_address[0] in DEFAULT_ALLOWED_CLIENT_IPS

    def handle_error(self, request, client_address):
        print("installer request interrupted", flush=True)


def installer(directory, tls, deadline, *, update=False):
    if update and tls:
        raise ValueError('Updates must not replace the development bridge')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def active(self):
            return time.time() < deadline and (update or not (directory / "approval").exists())

        def headers_for(self, content_type, size):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()

        def do_GET(self):
            name = 'update.pyz' if update else ('trial.zip' if tls else 'setup.pyz')
            if self.path != "/" + name or not self.active():
                return self.send_error(404)
            path = directory / name
            if path.is_symlink() or not path.is_file():
                return self.send_error(404)
            with path.open("rb") as file:
                self.headers_for("application/octet-stream", os.fstat(file.fileno()).st_size)
                shutil.copyfileobj(file, self.wfile)
            print("download sent:", name, flush=True)
            if update:
                self.server.transferred = True

        def do_POST(self):
            if not tls or self.path != "/pair" or not self.active():
                return self.send_error(404)
            lengths = self.headers.get_all("Content-Length", [])
            if ("Transfer-Encoding" in self.headers or len(lengths) != 1
                    or not re.fullmatch("[0-9]{1,5}", lengths[0]) or not 0 < int(lengths[0]) <= MAX_PEM):
                return self.send_error(400)
            pem = self.rfile.read(int(lengths[0]))
            if not self.active() or len(pem) != int(lengths[0]):
                return self.send_error(400)
            try:
                fingerprint = submit(directory, pem)
            except (ValueError, subprocess.SubprocessError):
                return self.send_error(400)
            body = json.dumps({"fingerprint": fingerprint}).encode()
            self.headers_for("application/json", len(body))
            self.wfile.write(body)

    server = Installer((DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT if tls else SETUP_PORT), Handler)
    server.transferred = False
    if tls:
        try:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(directory / "server.crt", directory / "server.key")
            server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
        except BaseException:
            server.server_close()
            raise
    return server


def run_until(servers, deadline, stop=None, *, clock=None):
    clock = clock or time.time
    with selectors.DefaultSelector() as selector:
        for server in servers:
            server.timeout = 0
            selector.register(server, selectors.EVENT_READ)
        while clock() < deadline and not (stop and stop.exists()) and not any(
                getattr(server, 'transferred', False) for server in servers):
            for key, _ in selector.select(min(0.25, max(0, deadline - clock()))):
                if clock() >= deadline:
                    break
                key.fileobj.handle_request()


def serve(directory):
    private_dir(directory)
    approval = directory / "approval"
    expires = directory / "install-until"
    if not expires.exists():
        publish(expires, str(time.time() + INSTALL_SECONDS).encode())
    deadline = float(expires.read_text())
    if not deadline <= time.time() + INSTALL_SECONDS:
        raise ValueError("Invalid installation window")
    if not approval.exists() and time.time() < deadline:
        with ExitStack() as stack:
            servers = [stack.enter_context(installer(directory, tls, deadline)) for tls in (True, False)]
            print("installer ready: waiting for approval (max 2h)", flush=True)
            run_until(servers, deadline, approval)
    if not approval.exists():
        print("installer expired", flush=True)
        return
    record = json.loads(approval.read_bytes())
    approved = record["approved"]
    if not deadline - INSTALL_SECONDS <= approved < deadline or approved > time.time():
        raise ValueError("Invalid approval window")
    until = approved + BRIDGE_SECONDS
    if time.time() < until:
        digest, client = pending(directory, record["sha256"][:16])
        if digest != record["sha256"]:
            raise ValueError("Approved client changed")
        with create_server(certfile=directory / "server.crt", keyfile=directory / "server.key",
                           client_ca=client, upstream_token=dev_token()) as server:
            print("installer closed; development mTLS bridge ready (max 24h)", flush=True)
            run_until([server], until)
    print("development bridge expired", flush=True)


def bridge(directory, minutes):
    if type(minutes) is not int or not 1 <= minutes <= 120:
        raise ValueError('Enter a duration from 1 to 120 minutes')
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError('A local interactive terminal is required')
    private_dir(directory)
    approval, expires, cert, key = (directory / name for name in ('approval', 'install-until', 'server.crt', 'server.key'))
    if any(path.is_symlink() or not path.is_file() for path in (approval, expires, cert, key)):
        raise ValueError('No complete existing pairing')
    record = json.loads(approval.read_bytes())
    digest = record.get('sha256') if isinstance(record, dict) else None
    approved = record.get('approved') if isinstance(record, dict) else None
    deadline = float(expires.read_text())
    if not isinstance(digest, str) or not re.fullmatch('[a-f0-9]{64}', digest) or type(approved) not in (int, float) or not (
            deadline - INSTALL_SECONDS <= approved < deadline <= time.time()):
        raise ValueError('Invalid or unexpired installation window')
    if input('Enter the already approved workstation fingerprint to start the development bridge: ') != digest[:16]:
        raise ValueError('Workstation fingerprint not confirmed')
    duration = minutes * 60
    until = time.monotonic() + duration
    actual, client = pending(directory, digest[:16])
    if actual != digest:
        raise ValueError('Approved client changed')
    for path in (cert, client):
        openssl('x509', '-noout', '-checkend', str(duration), '-in', path)
    token = dev_token()
    if time.monotonic() >= until:
        raise ValueError('Bridge authorization expired before startup')
    try:
        with create_server(certfile=cert, keyfile=key, client_ca=client, upstream_token=token) as server:
            print(f'Development mTLS bridge ready (max {minutes} min; Ctrl+C to close)', flush=True)
            run_until([server], until, clock=time.monotonic)
    except KeyboardInterrupt:
        pass
    print('Development bridge closed', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "serve", "approve", "update", "bridge"):
        command = commands.add_parser(action)
        command.add_argument("directory", type=Path)
        if action == "approve":
            command.add_argument("fingerprint")
        if action == 'bridge':
            command.add_argument('--minutes', type=int, default=30, help='interactive run for 1 to 120 minutes (default 30)')
    args = parser.parse_args()
    try:
        if args.action == "approve":
            approve(args.directory, args.fingerprint)
        elif args.action == 'update':
            private_dir(args.directory)
            deadline = time.time() + INSTALL_SECONDS
            with installer(args.directory, False, deadline, update=True) as server:
                print('worker update ready (one download, max 2h)', flush=True)
                run_until([server], deadline)
        elif args.action == "prepare":
            prepare(args.directory)
        elif args.action == 'bridge':
            bridge(args.directory, args.minutes)
        else:
            serve(args.directory)
    except (EOFError, OSError, ValueError, subprocess.SubprocessError, KeyError, TypeError) as exc:
        parser.exit(1, f"{args.action} failed: {type(exc).__name__}\n")


if __name__ == "__main__":
    main()
