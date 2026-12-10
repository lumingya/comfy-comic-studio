"""Keep browser WebSocket query credentials out of Uvicorn diagnostics."""

import logging
import re
from urllib.parse import unquote_plus

_QUERY_VALUE = re.compile(r"([?&])([^=&\s\"]+)=([^&\s\"]*)")
_BEARER_HEADER = re.compile(r"(\bauthorization\s*:\s*bearer\s+)[^\s]+", re.IGNORECASE)


class QueryCredentialFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        def redact(match):
            if unquote_plus(match[2]) == "access_token":
                return match[1] + match[2] + "=<redacted>"
            return match[0]

        def clean(value):
            if isinstance(value, str):
                return _QUERY_VALUE.sub(redact, value)
            if isinstance(value, dict):
                return {
                    key: clean_query(item) if key == "query_string" else clean(item)
                    for key, item in value.items()
                }
            if isinstance(value, tuple):
                return tuple(clean(item) for item in value)
            if isinstance(value, list):
                return [clean(item) for item in value]
            return value

        def clean_query(value):
            if not isinstance(value, (bytes, str)):
                return clean(value)
            raw = value.decode("latin-1") if isinstance(value, bytes) else value
            parts = []
            for part in raw.split("&"):
                key, equal, item = part.partition("=")
                parts.append(
                    key + equal + "<redacted>"
                    if equal and unquote_plus(key) == "access_token"
                    else part
                )
            result = "&".join(parts)
            return result.encode("latin-1") if isinstance(value, bytes) else result

        record.msg = clean(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(clean(value) for value in record.args)
        elif isinstance(record.args, dict):
            record.args = clean(record.args)
        # WebSocket DEBUG diagnostics split header names and values across arguments.
        # Flatten only these header records; access formatters still need their tuple.
        message = record.getMessage()
        if _BEARER_HEADER.search(message):
            record.msg = _BEARER_HEADER.sub(r"\1<redacted>", message)
            record.args = ()
        return True


def install() -> None:
    # Logger filters run before both Uvicorn's own handlers and propagated handlers.
    # create_app may be called repeatedly by tests or embedders; install only once.
    for name in ("uvicorn.error", "uvicorn.access", "uvicorn.asgi"):
        logger = logging.getLogger(name)
        if not any(isinstance(item, QueryCredentialFilter) for item in logger.filters):
            logger.addFilter(QueryCredentialFilter())
