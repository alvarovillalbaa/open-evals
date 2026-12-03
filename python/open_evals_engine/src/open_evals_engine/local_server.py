"""Bounded loopback server for the standalone engine CLI."""

import signal
from contextlib import ExitStack
from socketserver import ThreadingMixIn
from threading import BoundedSemaphore
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server

_CONNECTION_IDLE_SECONDS = 10
_EXTRA_CONNECTIONS = 4
_SHUTDOWN_POLL_SECONDS = 0.2


class _LocalEngineServer(ThreadingMixIn, WSGIServer):
    daemon_threads = False
    stopping = False

    def verify_request(self, request, client_address):
        return not self.stopping and super().verify_request(request, client_address)

    def get_request(self):
        request, address = super().get_request()
        request.settimeout(_CONNECTION_IDLE_SECONDS)
        return request, address

    def process_request(self, request, client_address):
        if not self.connection_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connection_slots.release()


def make_local_server(port, app, max_active_jobs):
    def threaded_app(environ, start_response):
        environ["wsgi.multithread"] = True
        return app(environ, start_response)

    server = make_server(
        "127.0.0.1", port, threaded_app, _LocalEngineServer, WSGIRequestHandler
    )
    server.connection_slots = BoundedSemaphore(max_active_jobs + _EXTRA_CONNECTIONS)
    return server


def serve_local(port, app, max_active_jobs):
    with ExitStack() as resources:
        server = make_local_server(port, app, max_active_jobs)

        def stop(_signum, _frame):
            server.stopping = True

        with server:
            for signum in (signal.SIGINT, signal.SIGTERM):
                previous = signal.signal(signum, stop)
                resources.callback(signal.signal, signum, previous)
            # Polling lets signal handlers stop the main loop without interrupting
            # socket acceptance or the registration of an active request thread.
            server.timeout = _SHUTDOWN_POLL_SECONDS
            print(
                f"Open Evals Engine listening on 127.0.0.1:{server.server_port}",
                flush=True,
            )
            while not server.stopping:
                server.handle_request()
