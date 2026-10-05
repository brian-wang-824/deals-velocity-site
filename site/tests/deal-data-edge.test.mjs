import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import * as logic from "../../supabase/functions/deal-data/logic.mjs";

const MAX_REQUEST_BYTES = 3 * 1024 * 1024;
const source = stripTypeScriptTypes(fs.readFileSync(
  new URL("../../supabase/functions/deal-data/index.ts", import.meta.url), "utf8",
)).replace(/^import[\s\S]*?from ["'][^"']+["'];\s*/gm, "");

function harness() {
  let handler;
  let serviceCalls = 0;
  const client = new Proxy({}, { get() {
    serviceCalls += 1;
    throw new Error("Rejected requests must not access database or storage.");
  } });
  const importedNames = Object.keys(logic);
  new Function("createClient", ...importedNames, "Deno", "console", source)(
    () => client,
    ...importedNames.map((name) => logic[name]),
    {
      env: { get: (name) => ({
        SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-only-key",
        DEAL_DATA_PUBLISH_SECRET: "test-only-secret",
      })[name] },
      serve: (callback) => { handler = callback; },
    },
    { error() {} },
  );
  return { handle: handler, serviceCalls: () => serviceCalls };
}

function request(body, headers = {}) {
  return new Request("https://test.invalid/deal-data/publish", {
    method: "POST", duplex: "half",
    headers: { "content-type": "application/json", "x-deal-data-secret": "test-only-secret", ...headers },
    body,
  });
}

test("publication streaming limits count actual bytes without trusting Content-Length", async () => {
  for (const contentLength of [null, "1", "invalid", String(MAX_REQUEST_BYTES)]) {
    const app = harness();
    let pulls = 0;
    let cancelled = false;
    const chunk = new TextEncoder().encode(" ".repeat(65536));
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new TextEncoder().encode("{}"));
        else if (pulls <= 65) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = contentLength === null ? {} : { "content-length": contentLength };
    const response = await app.handle(request(body, headers));
    assert.equal(response.status, 413, String(contentLength));
    assert.equal(cancelled, true, "overflow cancels the remaining upload");
    assert.ok(pulls <= 51, "reading stops near 3 MiB instead of consuming the complete body");
    assert.equal(app.serviceCalls(), 0);
  }
});

test("publication requests permit exactly 3 MiB and reject the next byte", async () => {
  for (const extra of [0, 1]) {
    const app = harness();
    const response = await app.handle(request("{}" + " ".repeat(MAX_REQUEST_BYTES - 2 + extra)));
    assert.equal(response.status, extra ? 413 : 400);
    assert.match((await response.json()).error, extra ? /too large/ : /unexpected or missing fields/);
    assert.equal(app.serviceCalls(), 0);
  }
});

test("publication body limits use UTF-8 bytes rather than character count", async () => {
  const app = harness();
  const body = JSON.stringify({ text: "é".repeat(MAX_REQUEST_BYTES / 2) });
  assert.ok(body.length < MAX_REQUEST_BYTES);
  const response = await app.handle(request(body));
  assert.equal(response.status, 413);
  assert.equal(app.serviceCalls(), 0);
});

test("publication body authentication and declared oversize checks precede stream reads", async () => {
  for (const [headers, expectedStatus] of [
    [{ "x-deal-data-secret": "wrong-secret" }, 401],
    [{ "content-length": String(MAX_REQUEST_BYTES + 1) }, 413],
    [{ "content-type": "text/plain" }, 415],
  ]) {
    const app = harness();
    let pulls = 0;
    const body = new ReadableStream({ pull() { pulls += 1; } }, { highWaterMark: 0 });
    const req = request(body, headers);
    assert.equal((await app.handle(req)).status, expectedStatus);
    assert.equal(pulls, 0, "rejected request bodies are never read");
    assert.equal(app.serviceCalls(), 0);
    await req.body.cancel();
  }
});

test("publication requests keep invalid and empty JSON errors at 400", async () => {
  for (const body of [undefined, "", "{", "null"]) {
    const app = harness();
    const response = await app.handle(request(body));
    assert.equal(response.status, 400);
    const error = (await response.json()).error;
    assert.match(error, body === "null" ? /must be an object/ : /valid JSON/);
    assert.equal(app.serviceCalls(), 0);
  }
});

test("an overflowing publication remains 413 when stream cancellation fails", async () => {
  const app = harness();
  let emitted = false;
  const body = new ReadableStream({
    pull(controller) {
      if (emitted) controller.close();
      else {
        emitted = true;
        controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1));
      }
    },
    cancel() { throw new Error("Upload cancellation failed."); },
  }, { highWaterMark: 0 });
  const response = await app.handle(request(body));
  assert.equal(response.status, 413);
  assert.equal(app.serviceCalls(), 0);
});

test("oversized publication responses settle before pending cancellation and ignore late rejection", async () => {
  for (const rejectLater of [false, true]) {
    const app = harness();
    let cancelled = false;
    let rejectCancellation;
    const cancellation = new Promise((_resolve, reject) => { rejectCancellation = reject; });
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1)); },
      cancel() { cancelled = true; return cancellation; },
    }, { highWaterMark: 0 });
    let deadline;
    const response = await Promise.race([
      app.handle(request(body)),
      new Promise((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("Oversize response waited for cancellation.")), 1000);
      }),
    ]).finally(() => clearTimeout(deadline));
    assert.equal(response.status, 413);
    assert.equal(cancelled, true);
    assert.equal(app.serviceCalls(), 0);
    if (rejectLater) rejectCancellation(new Error("Late upload cancellation failure."));
    await new Promise((resolve) => setImmediate(resolve));
  }
});
