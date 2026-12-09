"""Keep browser WebSocket query credentials out of Uvicorn diagnostics."""

import logging
import re
from urllib.parse import unquote_plus

_QUERY_VALUE = re.compile(r"([?&])([^=&\s\"]+)=([^&\s\"]*)")


class QueryCredentialFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        def redact(match):
            if unquote_plus(match[2]) == "access_token":
                return match[1] + match[2] + "=<redacted>"
            return match[0]

        def clean(value):
            return _QUERY_VALUE.sub(redact, value) if isinstance(value, str) else value

        record.msg = clean(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(clean(value) for value in record.args)
        elif isinstance(record.args, dict):
            record.args = {key: clean(value) for key, value in record.args.items()}
        return True


def install() -> None:
    # Logger filters run before both Uvicorn's own handlers and propagated handlers.
    # create_app may be called repeatedly by tests or embedders; install only once.
    for name in ("uvicorn.error", "uvicorn.access"):
        logger = logging.getLogger(name)
        if not any(isinstance(item, QueryCredentialFilter) for item in logger.filters):
            logger.addFilter(QueryCredentialFilter())
