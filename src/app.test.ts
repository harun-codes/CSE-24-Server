import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
test("public catalogue and service status", async (t) => {
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const api =
    "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";
  assert.equal((await fetch(api + "health")).status, 200);
  assert.equal((await fetch(api + "ready")).status, 503);
  assert.equal((await fetch(api + "private")).status, 404);
  const { courses } = await (await fetch(api + "courses")).json();
  assert.deepEqual(courses, []);
});


test(
  "20.3 API response policy and cross-origin writes",

  async (t) => {
    const server = createApp().listen(
      0,

      "127.0.0.1",
    );

    t.after(() => {
      server.close();
    });

    await once(
      server,

      "listening",
    );

    const url =
      "http://127.0.0.1:" +

      (
        server.address() as AddressInfo
      ).port +

      "/api/health";

    const origin =
      process.env.CLIENT_ORIGIN ||
      "http://localhost:3000";

    // ======================================
    // Allowed origin
    // ======================================

    const ok = await fetch(
      url,

      {
        headers: {
          origin,
        },
      },
    );

    assert.equal(
      ok.status,

      200,
    );

    assert.equal(
      ok.headers.get(
        "access-control-allow-origin",
      ),

      origin,
    );

    // ======================================
    // Security header
    // ======================================

    assert.equal(
      ok.headers.get(
        "x-content-type-options",
      ),

      "nosniff",
    );

    // ======================================
    // Private cache policy
    // ======================================

    assert.match(
      ok.headers.get(
        "cache-control",
      ) || "",

      /no-store/,
    );

    // ======================================
    // Unexpected write origin
    // ======================================

    const denied = await fetch(
      url,

      {
        method: "POST",

        headers: {
          origin:
            "https://other.invalid",
        },
      },
    );

    assert.equal(
      denied.status,

      403,
    );

    // ======================================
    // CORS preflight
    // ======================================

    const pre = await fetch(
      url,

      {
        method: "OPTIONS",

        headers: {
          origin,

          "Access-Control-Request-Method":
            "POST",
        },
      },
    );

    assert.equal(
      pre.status,

      204,
    );
  },
);

