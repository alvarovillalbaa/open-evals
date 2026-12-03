"""Pass one fixture request to the Python worker without a listening socket."""

import io
import json
import os
import sys
from wsgiref.util import setup_testing_defaults

from open_evals_engine.worker_api import create_app


def main():
    request = json.load(sys.stdin)
    body = request["body"].encode("utf-8")
    headers = {
        "HTTP_" + name.upper().replace("-", "_"): value
        for name, value in request["headers"].items()
    }
    environ = {
        **headers,
        "REQUEST_METHOD": request["method"],
        "PATH_INFO": request["path"],
        "CONTENT_TYPE": headers.get("HTTP_CONTENT_TYPE", ""),
        "CONTENT_LENGTH": str(len(body)),
        "wsgi.input": io.BytesIO(body),
    }
    setup_testing_defaults(environ)
    response = {}

    def start_response(status, headers, _exc_info=None):
        response.update(status=int(status.split(" ", 1)[0]), headers=headers)

    app = create_app(os.environ["OPEN_EVALS_ENGINE_TOKEN"])
    response["body"] = b"".join(app(environ, start_response)).decode("utf-8")
    json.dump(response, sys.stdout)


if __name__ == "__main__":
    main()
