#!/usr/bin/env python3
"""Строго пассивный локальный клиент контроллера Mihomo для мониторинга.

Особенности безопасности и ресурсных ограничений:
- разрешены только локальные адреса (`127.0.0.1`, `::1`, `localhost`) или
  Unix-сокет;
- разрешены только GET-запросы к белому списку пассивных эндпоинтов
  (`/version`, `/proxies`, `/providers/proxies`, `/providers/proxies/{name}`);
- любые `PUT`, `POST`, `PATCH`, `DELETE`, `/delay`, `/healthcheck` и загрузки
  подписок заблокированы на уровне клиента;
- действуют жёсткие лимиты размера ответа, времени ожидания и параллельности;
- `secret` никогда не выводится в `repr()`, логи и тексты исключений.
"""

from dataclasses import dataclass
import http.client
import json
import re
import socket
import threading
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple


DEFAULT_TIMEOUT_S = 3.0
DEFAULT_MAX_BYTES = 512 * 1024
DEFAULT_PROVIDERS_ALL_MAX_BYTES = 3 * 1024 * 1024
CHUNK_SIZE = 16384

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
PROVIDER_NAME_RE = re.compile(r"^/providers/proxies/([^/?#]+)$")


class ControllerError(Exception):
    """Базовая ошибка клиента контроллера."""


class ControllerPolicyError(ControllerError):
    """Попытка выполнить запрещённый метод, путь или нелокальное подключение."""


class ControllerUnavailableError(ControllerError):
    """Контроллер недоступен, вернул ошибку HTTP, таймаут или битый JSON."""


class ResponseTooLargeError(ControllerUnavailableError):
    """Тело ответа контроллера превысило установленный лимит байт."""


@dataclass(frozen=True)
class ControllerConfig:
    host: str = "127.0.0.1"
    port: int = 9090
    unix_socket: Optional[str] = None
    secret: str = ""
    provider_names: Tuple[str, ...] = ()

    def __repr__(self) -> str:
        secret_mask = "***" if self.secret else ""
        return (
            f"ControllerConfig(host={self.host!r}, port={self.port!r}, "
            f"unix_socket={self.unix_socket!r}, secret={secret_mask!r}, "
            f"provider_names={self.provider_names!r})"
        )


def _strip_yaml_scalar(raw: str) -> str:
    val = raw.strip()
    if not val:
        return ""
    if val[0] in ("'", '"') and len(val) >= 2 and val[-1] == val[0]:
        return val[1:-1]
    # Убираем inline-комментарий, если значение не в кавычках
    hash_idx = val.find(" #")
    if hash_idx != -1:
        val = val[:hash_idx].rstrip()
    return val


def _parse_host_port(addr: str) -> Tuple[str, int]:
    text = addr.strip()
    if not text:
        return "127.0.0.1", 9090
    if text.startswith(":"):
        return "127.0.0.1", int(text[1:])
    if text.startswith("["):
        end_br = text.find("]")
        if end_br == -1:
            raise ControllerPolicyError(f"Некорректный адрес контроллера: {text!r}")
        host = text[1:end_br]
        rest = text[end_br + 1:]
        port = int(rest[1:]) if rest.startswith(":") else 9090
    elif ":" in text:
        host, port_s = text.rsplit(":", 1)
        port = int(port_s)
    else:
        host, port = text, 9090

    if host in ("", "0.0.0.0", "::", "*"):
        host = "127.0.0.1"
    return host, port


def load_controller_config(config_path: str) -> ControllerConfig:
    """Читает адрес контроллера, секрет и список proxy-providers из config.yaml."""
    host = "127.0.0.1"
    port = 9090
    unix_socket: Optional[str] = None
    secret = ""
    providers: List[str] = []

    in_providers = False
    provider_indent: Optional[int] = None

    with open(config_path, "r", encoding="utf-8", errors="replace") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue

            indent = len(line) - len(line.lstrip(" "))
            if indent == 0:
                in_providers = False
                provider_indent = None
                if line.startswith("external-controller:"):
                    val = _strip_yaml_scalar(line.split(":", 1)[1])
                    if val:
                        host, port = _parse_host_port(val)
                elif line.startswith("external-controller-unix:"):
                    val = _strip_yaml_scalar(line.split(":", 1)[1])
                    if val:
                        unix_socket = val
                elif line.startswith("secret:"):
                    secret = _strip_yaml_scalar(line.split(":", 1)[1])
                elif line.startswith("proxy-providers:"):
                    in_providers = True
            elif in_providers and ":" in stripped and not stripped.startswith("-"):
                if provider_indent is None:
                    provider_indent = indent
                if indent == provider_indent:
                    key = _strip_yaml_scalar(stripped.split(":", 1)[0])
                    if key:
                        providers.append(key)

    return ControllerConfig(
        host=host,
        port=port,
        unix_socket=unix_socket,
        secret=secret,
        provider_names=tuple(providers),
    )


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._sock_path = sock_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._sock_path)
        self.sock = sock


def _validate_passive_path(path: str) -> None:
    if not isinstance(path, str) or not path.startswith("/"):
        raise ControllerPolicyError("Путь запроса должен начинаться с '/'")
    if "?" in path or "#" in path:
        raise ControllerPolicyError("Параметры запроса не разрешены в пассивном клиенте")
    lower = path.lower()
    if "/delay" in lower or "/healthcheck" in lower:
        raise ControllerPolicyError(f"Запрещённый активный путь: {path!r}")
    if path in ("/version", "/proxies", "/providers/proxies"):
        return
    if PROVIDER_NAME_RE.match(path):
        return
    raise ControllerPolicyError(f"Путь не входит в белый список пассивного клиента: {path!r}")


class MihomoClient:
    """Пассивный локальный HTTP-клиент контроллера Mihomo."""

    def __init__(
        self,
        config: ControllerConfig,
        *,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        max_response_bytes: int = DEFAULT_MAX_BYTES,
        max_concurrency: int = 1,
    ) -> None:
        if not config.unix_socket and config.host not in LOOPBACK_HOSTS:
            raise ControllerPolicyError(
                f"Разрешены только локальные адреса контроллера, получено: {config.host!r}"
            )
        self._config = config
        self.timeout_s = max(0.1, float(timeout_s))
        self.max_response_bytes = max(1024, int(max_response_bytes))
        self._sem = threading.BoundedSemaphore(max(1, int(max_concurrency)))

    @property
    def config(self) -> ControllerConfig:
        return self._config

    def __repr__(self) -> str:
        return (
            f"MihomoClient(config={self._config!r}, "
            f"timeout_s={self.timeout_s!r}, "
            f"max_response_bytes={self.max_response_bytes!r})"
        )

    def _sanitize_error(self, text: str) -> str:
        if self._config.secret:
            return text.replace(self._config.secret, "***")
        return text

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        max_bytes: Optional[int] = None,
    ) -> Dict[str, Any]:
        if method != "GET":
            raise ControllerPolicyError(
                f"Пассивный клиент допускает только GET, запрошен метод {method!r}"
            )
        _validate_passive_path(path)
        limit = self.max_response_bytes if max_bytes is None else max(1024, int(max_bytes))

        with self._sem:
            conn: Optional[http.client.HTTPConnection] = None
            try:
                if self._config.unix_socket:
                    conn = _UnixHTTPConnection(self._config.unix_socket, timeout=self.timeout_s)
                else:
                    conn = http.client.HTTPConnection(
                        self._config.host, self._config.port, timeout=self.timeout_s
                    )

                headers = {"Accept": "application/json", "Connection": "close"}
                if self._config.secret:
                    headers["Authorization"] = f"Bearer {self._config.secret}"

                conn.request("GET", path, headers=headers)
                resp = conn.getresponse()

                content_length = resp.getheader("Content-Length")
                if content_length is not None:
                    try:
                        if int(content_length) > limit:
                            raise ResponseTooLargeError(
                                f"Ответ {path} превышает лимит {limit} байт "
                                f"(Content-Length={content_length})"
                            )
                    except ValueError:
                        pass

                chunks: List[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > limit:
                        raise ResponseTooLargeError(
                            f"Ответ {path} превысил лимит {limit} байт при чтении"
                        )
                    chunks.append(chunk)

                if resp.status != 200:
                    raise ControllerUnavailableError(
                        f"Контроллер вернул HTTP {resp.status} для {path}"
                    )

                raw = b"".join(chunks)
                try:
                    parsed = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ControllerUnavailableError(
                        f"Некорректный JSON от контроллера ({path}): {exc}"
                    ) from exc

                if not isinstance(parsed, dict):
                    raise ControllerUnavailableError(
                        f"Ожидался JSON-объект от контроллера ({path})"
                    )
                return parsed
            except ControllerError:
                raise
            except (OSError, http.client.HTTPException) as exc:
                msg = self._sanitize_error(f"Ошибка обращения к контроллеру ({path}): {exc}")
                raise ControllerUnavailableError(msg) from exc
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass

    def get_version(self) -> Dict[str, Any]:
        return self._request_json("GET", "/version", max_bytes=min(self.max_response_bytes, 16384))

    def get_provider(self, provider_name: str) -> Dict[str, Any]:
        if not provider_name or "/" in provider_name or "\\" in provider_name:
            raise ControllerPolicyError(f"Некорректное имя провайдера: {provider_name!r}")
        encoded = urllib.parse.quote(provider_name, safe="")
        return self._request_json("GET", f"/providers/proxies/{encoded}")

    def get_proxies(self) -> Dict[str, Any]:
        return self._request_json("GET", "/proxies")

    def get_all_providers(self) -> Dict[str, Any]:
        return self._request_json(
            "GET",
            "/providers/proxies",
            max_bytes=max(self.max_response_bytes, DEFAULT_PROVIDERS_ALL_MAX_BYTES),
        )
