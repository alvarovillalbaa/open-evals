import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

// Drive JSON request/response handlers without binding a socket.
export function createWorkerFetch(worker, origin) {
  return (target, options) => new Promise((resolve, reject) => {
    const url = new URL(target);
    assert.equal(url.origin, origin);
    options.signal?.throwIfAborted();
    const bytes = Buffer.from(options.body);
    const headers = Object.fromEntries(new Headers(options.headers));
    headers["content-length"] ??= String(bytes.length);
    const request = Object.assign(Readable.from([bytes]), {
      url: url.pathname + url.search,
      method: options.method,
      headers,
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])),
    });
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      headersSent: false,
      writeHead(status, headers) { Object.assign(this, { status, headers, headersSent: true }); },
      end(value) { resolve(new Response(value, { status: this.status, headers: this.headers })); },
      destroy(error) { reject(error ?? new Error("Worker closed the fixture response")); },
    });
    assert.ok(worker.emit("request", request, response));
  });
}
