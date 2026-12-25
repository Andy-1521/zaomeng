"""Expose only the authenticated artwork-worker API over TLS to one LAN workstation."""
import argparse
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import socket
import ssl


WORKER_ENDPOINT = "/api/dispatch/automation/worker"
DEFAULT_LISTEN_HOST = "192.168.31.220"
DEFAULT_LISTEN_PORT = 5002
DEFAULT_ALLOWED_CLIENT_IPS = frozenset({"192.168.31.63"})
DEFAULT_UPSTREAM_HOST = "127.0.0.1"
DEFAULT_UPSTREAM_PORT = 5001
DEFAULT_MAX_BODY_BYTES = 130 * 1024 * 1024
DEFAULT_TIMEOUT_SECONDS = 180
CHUNK_BYTES = 64 * 1024


@dataclass(frozen=True)
class ProxyConfig:
    listen_host: str = DEFAULT_LISTEN_HOST
    listen_port: int = DEFAULT_LISTEN_PORT
    allowed_client_ips: frozenset = DEFAULT_ALLOWED_CLIENT_IPS
    upstream_host: str = DEFAULT_UPSTREAM_HOST
    upstream_port: int = DEFAULT_UPSTREAM_PORT
    max_body_bytes: int = DEFAULT_MAX_BODY_BYTES
    timeout_seconds: int = DEFAULT_TIMEOUT_SECONDS


def _normalized_ip(value):
    try:
        parsed = ipaddress.ip_address(value)
    except ValueError:
        return None
    if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped:
        parsed = parsed.ipv4_mapped
    return str(parsed)


def is_allowed_client(address, allowed_ips):
    return _normalized_ip(address) in allowed_ips


def _handler_for(config, upstream_token=None):
    class WorkerProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        server_version = "ZaomengWorkerProxy"
        sys_version = ""
        timeout = config.timeout_seconds

        def handle(self):
            # Do the TLS handshake in this connection's thread, not the accept loop.
            if isinstance(self.connection, ssl.SSLSocket):
                try:
                    self.connection.do_handshake()
                except OSError:
                    return
            if upstream_token is not None and (
                not isinstance(self.connection, ssl.SSLSocket)
                or self.connection.context.verify_mode != ssl.CERT_REQUIRED
                or not self.connection.getpeercert(binary_form=True)
            ):
                return
            super().handle()

        def log_message(self, _format, *_args):
            # BaseHTTPRequestHandler logs request lines only, but silence access logs
            # so credentials can never be exposed by future logging changes.
            return

        def send_error(self, _code, _message=None, _explain=None):
            if getattr(self, "command", None):
                self._method_not_allowed()
            else:
                self._reply(400, "Bad request")

        def _reply(self, status, message, headers=None):
            body = (message + "\n").encode("utf-8")
            self.close_connection = True
            self.send_response(status)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _method_not_allowed(self):
            if not is_allowed_client(self.client_address[0], config.allowed_client_ips):
                self._reply(403, "Forbidden")
                return
            if self.path != WORKER_ENDPOINT:
                self._reply(404, "Not found")
                return
            self._reply(405, "Method not allowed", {"Allow": "POST"})

        def do_GET(self):
            self._method_not_allowed()

        def do_HEAD(self):
            self._method_not_allowed()

        def do_PUT(self):
            self._method_not_allowed()

        def do_PATCH(self):
            self._method_not_allowed()

        def do_DELETE(self):
            self._method_not_allowed()

        def do_OPTIONS(self):
            self._method_not_allowed()

        def do_TRACE(self):
            self._method_not_allowed()

        def do_CONNECT(self):
            self._method_not_allowed()

        def do_POST(self):
            if not is_allowed_client(self.client_address[0], config.allowed_client_ips):
                self._reply(403, "Forbidden")
                return
            if self.path != WORKER_ENDPOINT:
                self._reply(404, "Not found")
                return

            transfer_encoding = self.headers.get_all("Transfer-Encoding", [])
            lengths = self.headers.get_all("Content-Length", [])
            if transfer_encoding or not lengths:
                self._reply(411, "Content-Length required")
                return
            if len(lengths) != 1 or not lengths[0] or not all("0" <= char <= "9" for char in lengths[0]):
                self._reply(400, "Invalid Content-Length")
                return
            digits = lengths[0].lstrip("0") or "0"
            if len(digits) > len(str(config.max_body_bytes)) or int(digits) > config.max_body_bytes:
                self._reply(413, "Request body too large")
                return
            length = int(digits)

            content_types = self.headers.get_all("Content-Type", [])
            authorizations = self.headers.get_all("Authorization", [])
            if len(content_types) > 1 or len(authorizations) > 1:
                self._reply(400, "Invalid headers")
                return

            upstream = HTTPConnection(
                config.upstream_host,
                config.upstream_port,
                timeout=config.timeout_seconds,
            )
            response_started = False
            try:
                upstream.putrequest("POST", WORKER_ENDPOINT, skip_accept_encoding=True)
                if upstream_token is not None:
                    upstream.putheader("Authorization", "Bearer " + upstream_token)
                elif authorizations:
                    upstream.putheader("Authorization", authorizations[0])
                if content_types:
                    upstream.putheader("Content-Type", content_types[0])
                upstream.putheader("Content-Length", str(length))
                upstream.putheader("Connection", "close")
                upstream.endheaders()

                remaining = length
                while remaining:
                    chunk = self.rfile.read(min(CHUNK_BYTES, remaining))
                    if not chunk:
                        raise ConnectionError("Request body ended early")
                    upstream.send(chunk)
                    remaining -= len(chunk)

                response = upstream.getresponse()
                self.send_response(response.status)
                content_type = response.getheader("Content-Type")
                content_length = response.getheader("Content-Length")
                if content_type:
                    self.send_header("Content-Type", content_type)
                if content_length:
                    self.send_header("Content-Length", content_length)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                response_started = True

                while True:
                    chunk = response.read(CHUNK_BYTES)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            except (ConnectionError, OSError, HTTPException, socket.timeout):
                if not response_started:
                    self._reply(502, "Worker upstream unavailable")
            finally:
                upstream.close()

    return WorkerProxyHandler


class WorkerProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_server(config=None, *, certfile=None, keyfile=None, client_ca=None, upstream_token=None):
    """Use a dedicated client trust root and an in-memory dev token together, or neither."""
    selected = config or ProxyConfig()
    if not selected.allowed_client_ips:
        raise ValueError("At least one exact client IP must be allowed")
    if selected.max_body_bytes <= 0 or selected.timeout_seconds <= 0:
        raise ValueError("Body limit and timeout must be positive")
    for address in selected.allowed_client_ips:
        if _normalized_ip(address) != address:
            raise ValueError("Allowed client IPs must be normalized addresses")
    if client_ca is not None or upstream_token is not None:
        if not client_ca or not isinstance(upstream_token, str) or not upstream_token:
            raise ValueError("The client CA and local worker token must be provided together")
        if not all("!" <= char <= "~" for char in upstream_token):
            raise ValueError("Invalid local worker token")
        if not certfile or not keyfile or len(selected.allowed_client_ips) != 1:
            raise ValueError("The development bridge requires TLS and exactly one allowed client IP")
        if (selected.upstream_host, selected.upstream_port) != (DEFAULT_UPSTREAM_HOST, DEFAULT_UPSTREAM_PORT):
            raise ValueError("The development bridge is restricted to 127.0.0.1:5001")

    context = None
    if certfile or keyfile:
        if not certfile or not keyfile:
            raise ValueError("Both TLS certificate and private key are required")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(certfile, keyfile)
        if client_ca is not None:
            # Do not load OS trust roots: only this workstation's dedicated CA is trusted.
            context.load_verify_locations(cafile=client_ca)
            context.verify_mode = ssl.CERT_REQUIRED
    elif not ipaddress.ip_address(selected.listen_host).is_loopback:
        raise ValueError("TLS is mandatory for non-loopback listeners")

    server = WorkerProxyServer(
        (selected.listen_host, selected.listen_port),
        _handler_for(selected, upstream_token),
        bind_and_activate=False,
    )
    try:
        server.server_bind()
        if context is not None:
            server.socket = context.wrap_socket(
                server.socket, server_side=True, do_handshake_on_connect=False,
            )
        server.server_activate()
    except BaseException:
        server.server_close()
        raise
    return server


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--certfile", required=True, help="PEM server certificate chain")
    parser.add_argument("--keyfile", required=True, help="PEM server private key")
    args = parser.parse_args(argv)
    try:
        server = create_server(certfile=args.certfile, keyfile=args.keyfile)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    print(
        "LAN worker proxy listening on https://{}:{} for {} -> {}:{}{}".format(
            server.server_address[0],
            server.server_address[1],
            ",".join(sorted(DEFAULT_ALLOWED_CLIENT_IPS)),
            DEFAULT_UPSTREAM_HOST,
            DEFAULT_UPSTREAM_PORT,
            WORKER_ENDPOINT,
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
