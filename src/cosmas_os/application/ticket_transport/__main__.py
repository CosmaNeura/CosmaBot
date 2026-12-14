"""Run the loopback-only fake ticket source for local E1/E2 harnesses.

  uv run python -m cosmas_os.application.ticket_transport --port 8765
"""

from __future__ import annotations

import argparse
import signal
import sys
import time

from .fake_source import FakeTicketHttpServer, assert_loopback_host


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Loopback fake ticket source (synthetic only)")
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host only")
    parser.add_argument("--port", type=int, default=8765, help="Loopback bind port")
    args = parser.parse_args(argv)
    host = assert_loopback_host(args.host)
    if args.port < 1 or args.port > 65535:
        print("port out of range", file=sys.stderr)
        return 2

    server = FakeTicketHttpServer(host=host, port=args.port)
    server.start()
    print(f"fake-ticket-source listening on {server.base_url}", flush=True)

    def _stop(*_args: object) -> None:
        server.stop()
        raise SystemExit(0)

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)
    while True:
        time.sleep(3600)


if __name__ == "__main__":
    raise SystemExit(main())
