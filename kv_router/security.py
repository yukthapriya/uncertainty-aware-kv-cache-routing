"""Authentication, authorization and request-hardening helpers.

Model
-----
* Two bearer tokens, both optional:
    - ``KVROUTE_API_TOKEN``   -> role ``viewer``: read data, /generate, live events.
    - ``KVROUTE_ADMIN_TOKEN`` -> role ``admin``: everything, incl. simulation/config/benchmarks.
  If either is configured, authentication is *enabled* and every protected
  endpoint requires a valid token. If neither is configured the router runs in
  open local-development mode (and logs a warning).
* Tokens are sent as ``Authorization: Bearer <token>``. ``X-Admin-Token`` is
  still accepted for backward compatibility.
* Browsers cannot set headers on WebSockets, so the console first obtains a
  short-lived, single-use ticket from ``POST /api/auth/ws-ticket`` (an
  authenticated request) and passes it as ``?ticket=``. The ticket is validated
  *before* the socket is accepted.
* Host validation (``KVROUTE_ALLOWED_HOSTS``) defends against DNS rebinding;
  the Origin check only defends against cross-site requests and is never used
  as authentication.
"""
from __future__ import annotations

import enum
import hmac
import ipaddress
import logging
import os
import re
import secrets
import socket
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Mapping
from urllib.parse import urlsplit

MIN_TOKEN_LENGTH = 16
DEFAULT_ALLOWED_HOSTS = ["localhost", "127.0.0.1", "::1"]


class Role(enum.IntEnum):
    VIEWER = 1
    ADMIN = 2


def _read_secret(name: str) -> str | None:
    """Read NAME or NAME_FILE (Docker/K8s secrets). Never logged."""
    value = os.getenv(name)
    path = os.getenv(f"{name}_FILE")
    if path:
        with open(path, encoding="utf-8") as f:
            value = f.read().strip()
    return value or None


def _split(value: str | None) -> list[str]:
    return [v.strip() for v in (value or "").split(",") if v.strip()]


@dataclass
class SecuritySettings:
    api_token: str | None = None
    admin_token: str | None = None
    allowed_hosts: list[str] = field(default_factory=lambda: list(DEFAULT_ALLOWED_HOSTS))
    trusted_proxies: list[str] = field(default_factory=list)
    require_auth: bool = False
    auth_failure_limit: int = 20  # failed attempts per client per window
    auth_failure_window_s: float = 60.0
    max_body_bytes: int = 1_048_576
    max_inflight_generate: int = 256
    ws_ticket_ttl_s: float = 30.0

    @property
    def auth_enabled(self) -> bool:
        return bool(self.api_token or self.admin_token)

    def validate(self) -> None:
        for label, tok in (("KVROUTE_API_TOKEN", self.api_token), ("KVROUTE_ADMIN_TOKEN", self.admin_token)):
            if tok is not None and len(tok) < MIN_TOKEN_LENGTH:
                raise ValueError(f"{label} must be at least {MIN_TOKEN_LENGTH} characters")
        if self.api_token and self.admin_token and hmac.compare_digest(self.api_token, self.admin_token):
            raise ValueError("KVROUTE_API_TOKEN and KVROUTE_ADMIN_TOKEN must differ")
        if self.require_auth and not self.auth_enabled:
            raise ValueError("KVROUTE_REQUIRE_AUTH is set but no KVROUTE_API_TOKEN / KVROUTE_ADMIN_TOKEN is configured")


def load_security_settings(raw: Mapping[str, Any] | None = None) -> SecuritySettings:
    sec = dict((raw or {}).get("security") or {})
    hosts = _split(os.getenv("KVROUTE_ALLOWED_HOSTS")) or sec.get("allowed_hosts") or list(DEFAULT_ALLOWED_HOSTS)
    proxies = _split(os.getenv("KVROUTE_TRUSTED_PROXIES")) or sec.get("trusted_proxies") or []
    require = os.getenv("KVROUTE_REQUIRE_AUTH")
    settings = SecuritySettings(
        api_token=_read_secret("KVROUTE_API_TOKEN") or sec.get("api_token"),
        admin_token=_read_secret("KVROUTE_ADMIN_TOKEN") or sec.get("admin_token"),
        allowed_hosts=[h.lower() for h in hosts],
        trusted_proxies=list(proxies),
        require_auth=(require.lower() in {"1", "true", "yes", "on"}) if require else bool(sec.get("require_auth", False)),
        auth_failure_limit=int(sec.get("auth_failure_limit", 20)),
        auth_failure_window_s=float(sec.get("auth_failure_window_s", 60.0)),
        max_body_bytes=int(sec.get("max_body_bytes", 1_048_576)),
        max_inflight_generate=int(os.getenv("KVROUTE_MAX_INFLIGHT") or sec.get("max_inflight_generate", 256)),
        ws_ticket_ttl_s=float(sec.get("ws_ticket_ttl_s", 30.0)),
    )
    settings.validate()
    return settings


# ---------------------------------------------------------------------------
# Host / origin validation
# ---------------------------------------------------------------------------
def host_of(host_header: str | None) -> str:
    """Hostname from a Host header, without port or IPv6 brackets."""
    h = (host_header or "").strip().lower()
    if h.startswith("["):
        return h[1:].split("]", 1)[0]
    if h.count(":") == 1:
        h = h.split(":", 1)[0]
    return h


def host_allowed(host_header: str | None, allowed: list[str]) -> bool:
    if "*" in allowed:
        return True
    host = host_of(host_header)
    if not host:
        return False
    for pattern in allowed:
        if pattern.startswith("*.") and (host.endswith(pattern[1:]) and host != pattern[2:]):
            return True
        if host == pattern:
            return True
    return False


def cross_site(headers: Mapping[str, str], allowed_origins: set[str]) -> bool:
    """True when a browser sent this request from a page on another host.

    Ports are ignored so the Vite dev server / nginx frontend (same host,
    different port) keep working. This is CSRF / cross-site WebSocket
    protection only, not authentication.
    """
    origin = headers.get("origin")
    if not origin or origin in allowed_origins:
        return False
    return (urlsplit(origin).hostname or "").lower() != host_of(headers.get("host"))


# ---------------------------------------------------------------------------
# Tokens, tickets, rate limiting
# ---------------------------------------------------------------------------
def token_from_headers(headers: Mapping[str, str]) -> str | None:
    auth = headers.get("authorization") or ""
    if auth[:7].lower() == "bearer ":
        return auth[7:].strip() or None
    return (headers.get("x-admin-token") or "").strip() or None


class Authenticator:
    def __init__(self, settings: SecuritySettings) -> None:
        self.settings = settings
        # Per-process secret used by the in-router benchmark runner for its own
        # HTTP calls to /generate. Never exposed or logged.
        self.internal_token = secrets.token_urlsafe(32)
        self._tickets: dict[str, tuple[Role, float]] = {}
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return self.settings.auth_enabled

    def role_for(self, token: str | None) -> Role | None:
        if not token:
            return None
        candidate = token.encode()
        role: Role | None = None
        # Compare against every configured secret (constant-time each) so the
        # time taken does not reveal which one matched.
        if self.settings.admin_token and hmac.compare_digest(candidate, self.settings.admin_token.encode()):
            role = Role.ADMIN
        if self.settings.api_token and hmac.compare_digest(candidate, self.settings.api_token.encode()):
            role = role or Role.VIEWER
        if hmac.compare_digest(candidate, self.internal_token.encode()):
            role = role or Role.VIEWER
        return role

    def issue_ticket(self, role: Role) -> str:
        now = time.monotonic()
        ticket = secrets.token_urlsafe(32)
        with self._lock:
            if len(self._tickets) > 10_000:
                self._tickets = {k: v for k, v in self._tickets.items() if v[1] > now}
            self._tickets[ticket] = (role, now + self.settings.ws_ticket_ttl_s)
        return ticket

    def consume_ticket(self, ticket: str | None) -> Role | None:
        if not ticket:
            return None
        with self._lock:
            entry = self._tickets.pop(ticket, None)
        if entry is None or entry[1] < time.monotonic():
            return None
        return entry[0]


class FailureLimiter:
    """Sliding-window counter of failed authentication attempts per client."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit = limit
        self.window_s = window_s
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def _trim(self, key: str, now: float) -> deque[float]:
        q = self._hits.setdefault(key, deque())
        while q and q[0] <= now - self.window_s:
            q.popleft()
        return q

    def blocked(self, key: str) -> bool:
        if self.limit <= 0:
            return False
        with self._lock:
            return len(self._trim(key, time.monotonic())) >= self.limit

    def record(self, key: str) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > 50_000:
                self._hits.clear()
            self._trim(key, now).append(now)


_SECRET_QUERY = re.compile(r"(ticket|token)=[^&\s\"']+", re.IGNORECASE)


def redact(text: str) -> str:
    return _SECRET_QUERY.sub(r"\1=<redacted>", text)


class RedactSecretsFilter(logging.Filter):
    """Redacts ?ticket= / ?token= values from log records (e.g. uvicorn's
    WebSocket handshake lines, which include the query string)."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.args:
            args = record.args if isinstance(record.args, tuple) else (record.args,)
            record.args = tuple(redact(a) if isinstance(a, str) else a for a in args)
        if isinstance(record.msg, str):
            record.msg = redact(record.msg)
        return True


def install_log_redaction() -> None:
    f = RedactSecretsFilter()
    for name in ("uvicorn.error", "uvicorn.access", "uvicorn", ""):
        logger = logging.getLogger(name)
        if not any(isinstance(x, RedactSecretsFilter) for x in logger.filters):
            logger.addFilter(f)


class ClientIdentifier:
    """Client address, honouring X-Forwarded-For only from trusted proxies."""

    def __init__(self, trusted: list[str]) -> None:
        self._networks: list[ipaddress._BaseNetwork] = []
        self._hostnames: list[str] = []
        for t in trusted:
            try:
                self._networks.append(ipaddress.ip_network(t, strict=False))
            except ValueError:
                self._hostnames.append(t)
        self._resolved: tuple[float, set[str]] | None = None

    def _trusted(self, ip: str) -> bool:
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            return False
        if any(addr in n for n in self._networks):
            return True
        if self._hostnames:
            ts, ips = self._resolved if self._resolved else (0.0, set())
            # Re-resolve every 30s; if nothing resolved yet (e.g. the proxy
            # container starts after the router), retry after 1s instead.
            ttl = 30.0 if ips else 1.0
            if self._resolved is None or time.monotonic() - ts > ttl:
                ips = set()
                for h in self._hostnames:
                    try:
                        ips.update(info[4][0] for info in socket.getaddrinfo(h, None))
                    except OSError:
                        pass
                self._resolved = (time.monotonic(), ips)
            return ip in ips
        return False

    def client_ip(self, peer: str | None, headers: Mapping[str, str]) -> str:
        peer = peer or "unknown"
        if self._trusted(peer):
            xff = [p.strip() for p in (headers.get("x-forwarded-for") or "").split(",") if p.strip()]
            if xff:
                return xff[-1]  # address the trusted proxy saw
        return peer
