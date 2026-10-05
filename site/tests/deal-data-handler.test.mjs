import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import * as logic from "../../supabase/functions/deal-data/logic.mjs";

// Execute the actual Edge entry point with its database and storage boundaries
// replaced. No network request or Supabase credential is used by this harness.
const source = stripTypeScriptTypes(fs.readFileSync(
  new URL("../../supabase/functions/deal-data/index.ts", import.meta.url),
  "utf8",
)).replace(/^import[\s\S]*?from ["'][^"']+["'];\s*/gm, "");

function deferred() {
  let resolve;
  const promise = new Promise((complete) => { resolve = complete; });
  return { promise, resolve };
}

function publicationBody() {
  const scrapedAt = "2026-09-19T12:00:00Z";
  return {
    parent_version: null,
    snapshot: {
      scraped_at: scrapedAt,
      count: 1,
      deals: [{
        thread_id: "1", title: "Example deal", url: "https://slickdeals.net/f/1",
        store: "Example", price: "$10", original_price: null, discount_percentage: null,
        votes: 1, comments: 0, views: 0, posted_label: null, posted_time: scrapedAt,
        posted_time_source: "card", found_by: null, is_new: false, image_url: null,
        recent_velocity: null, lifetime_velocity: null, vote_delta: null, velocity_label: null,
      }],
    },
    state: { schema_version: 1, snapshots: [{ scraped_at: scrapedAt, votes: { "1": 1 } }] },
  };
}

function harness(options = {}) {
  const objects = new Map();
  const publications = new Map();
  const firstStateUpload = deferred();
  const releaseStateUpload = deferred();
  let blocked = false;
  let handler;
  const client = {
    storage: { from(bucket) {
      return {
        async upload(path, bytes) {
          if (options.blockFirstStateUpload && bucket === "deal-state" && !blocked) {
            blocked = true;
            firstStateUpload.resolve();
            await releaseStateUpload.promise;
            return { error: { message: "The first request lost its upload response." } };
          }
          const key = `${bucket}/${path}`;
          if (objects.has(key)) return { error: { statusCode: "409" } };
          objects.set(key, bytes);
          return { error: null };
        },
        async download(path) {
          const bytes = objects.get(`${bucket}/${path}`);
          return bytes ? { data: new Blob([bytes]), error: null } : { error: { message: "Missing object" } };
        },
        async remove(paths) {
          for (const path of paths) objects.delete(`${bucket}/${path}`);
          return { error: null };
        },
      };
    } },
    from() {
      return { select() {
        return {
          eq(_field, version) {
            return { async maybeSingle() {
              if (options.lostRegistrationResponse && publications.size) {
                return { error: { message: "Database remains unreachable during confirmation." } };
              }
              return { data: publications.get(version) || null, error: null };
            } };
          },
          order() {
            return { async limit() { return { data: [...publications.values()], error: null }; } };
          },
        };
      } };
    },
    async rpc(_name, args) {
      const existed = publications.has(args.target_version);
      publications.set(args.target_version, {
        version: args.target_version, parent_version: args.target_parent_version,
        scraped_at: args.target_scraped_at, snapshot_path: args.target_snapshot_path,
        state_path: args.target_state_path, snapshot_sha256: args.target_snapshot_sha256,
        state_sha256: args.target_state_sha256, deal_count: args.target_deal_count,
      });
      if (options.lostRegistrationResponse) {
        return { error: { message: "The transaction committed but its response was lost." } };
      }
      return { data: !existed, error: null };
    },
  };
  const importedNames = Object.keys(logic);
  new Function("createClient", ...importedNames, "Deno", "console", "DecompressionStream", source)(
    () => client,
    ...importedNames.map((name) => logic[name]),
    {
      env: { get: (name) => ({
        SUPABASE_URL: "https://test.invalid",
        SUPABASE_SERVICE_ROLE_KEY: "test-only-key",
        DEAL_DATA_PUBLISH_SECRET: "test-only-secret",
      })[name] },
      serve: (callback) => { handler = callback; },
    },
    { error() {} },
    options.decompressionStream || DecompressionStream,
  );
  return {
    objects, publications, firstStateUpload, releaseStateUpload,
    publish(body = publicationBody()) {
      return handler(new Request("https://test.invalid/deal-data/publish", {
        method: "POST",
        headers: { "content-type": "application/json", "x-deal-data-secret": "test-only-secret" },
        body: JSON.stringify(body),
      }));
    },
    getState() {
      return handler(new Request("https://test.invalid/deal-data/state", {
        headers: { "x-deal-data-secret": "test-only-secret" },
      }));
    },
  };
}

async function gzipBytes(bytes) {
  return new Uint8Array(await new Response(
    new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer());
}

async function retainState(app, version, scrapedAt, decoded, compressed) {
  const path = `${version}.json.gz`;
  app.objects.set(`deal-state/${path}`, compressed || await gzipBytes(decoded));
  app.publications.set(version, {
    version, scraped_at: scrapedAt, state_path: path,
    state_sha256: await logic.sha256Hex(decoded),
  });
}

function stateBytes(scrapedAt, size) {
  const text = JSON.stringify({ schema_version: 1, snapshots: [{ scraped_at: scrapedAt, votes: { "1": 1 } }] });
  return logic.utf8Bytes(text + " ".repeat(size ? size - text.length : 0));
}

async function oversizedCompressedState(decoded) {
  const empty = await gzipBytes(new Uint8Array());
  const content = await gzipBytes(decoded);
  const emptyCount = Math.ceil(logic.MAX_JSON_BYTES / empty.byteLength);
  const compressed = new Uint8Array(emptyCount * empty.byteLength + content.byteLength);
  for (let index = 0; index < emptyCount; index += 1) compressed.set(empty, index * empty.byteLength);
  compressed.set(content, emptyCount * empty.byteLength);
  return compressed;
}

test("retained state permits exactly 2 MiB decoded and recovers past the next byte", async () => {
  for (const extra of [0, 1]) {
    const app = harness();
    const newest = "a".repeat(64);
    const older = "b".repeat(64);
    const currentStamp = "2026-09-19T12:00:00Z";
    const olderStamp = "2026-09-19T11:50:00Z";
    await retainState(app, newest, currentStamp, stateBytes(currentStamp, logic.MAX_JSON_BYTES + extra));
    await retainState(app, older, olderStamp, stateBytes(olderStamp));
    const response = await app.getState();
    assert.equal(response.status, 200);
    const context = await response.json();
    assert.equal(context.parent_version, newest, "recovery preserves the current compare-and-swap token");
    assert.equal(context.state_version, extra ? older : newest);
    assert.equal(context.state.snapshots[0].scraped_at, extra ? olderStamp : currentStamp);
  }
});

test("retained state rejects oversized compressed objects and recovers an older valid state", async () => {
  const app = harness();
  const newest = "a".repeat(64);
  const older = "b".repeat(64);
  const currentStamp = "2026-09-19T12:00:00Z";
  const olderStamp = "2026-09-19T11:50:00Z";
  const decoded = stateBytes(currentStamp);
  await retainState(app, newest, currentStamp, decoded, await oversizedCompressedState(decoded));
  await retainState(app, older, olderStamp, stateBytes(olderStamp));
  const response = await app.getState();
  assert.equal(response.status, 200);
  const context = await response.json();
  assert.equal(context.parent_version, newest);
  assert.equal(context.state_version, older);
});

test("immutable-state reuse rejects an existing compressed object beyond the size limit", async () => {
  const app = harness();
  const body = publicationBody();
  const decoded = logic.utf8Bytes(logic.canonicalJson(body.state));
  const paths = logic.buildObjectPaths(
    body.snapshot.scraped_at,
    await logic.sha256Hex(logic.utf8Bytes(logic.canonicalJson(body.snapshot))),
    await logic.sha256Hex(decoded),
  );
  app.objects.set(`deal-state/${paths.statePath}`, await oversizedCompressedState(decoded));
  assert.equal((await app.publish(body)).status, 413);
  assert.equal(app.publications.size, 0, "an oversized existing object cannot be registered");
});

test("retained state cancels excessive decoded output and preserves recovery when cancellation throws", async () => {
  for (const cancellationThrows of [false, true]) {
    let calls = 0;
    let pulls = 0;
    let cancelled = false;
    class TestDecompressionStream {
      constructor() {
        if (calls++) return new DecompressionStream("gzip");
        return {
          writable: new WritableStream(),
          readable: new ReadableStream({
            pull(controller) {
              pulls += 1;
              if (pulls <= 65) controller.enqueue(new Uint8Array(65536));
              else controller.close();
            },
            cancel() {
              cancelled = true;
              if (cancellationThrows) throw new Error("Cancellation failed.");
            },
          }, { highWaterMark: 0 }),
        };
      }
    }
    const app = harness({ decompressionStream: TestDecompressionStream });
    const newest = "a".repeat(64);
    const older = "b".repeat(64);
    const currentStamp = "2026-09-19T12:00:00Z";
    const olderStamp = "2026-09-19T11:50:00Z";
    await retainState(app, newest, currentStamp, stateBytes(currentStamp));
    await retainState(app, older, olderStamp, stateBytes(olderStamp));
    const response = await app.getState();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).state_version, older);
    assert.equal(cancelled, true);
    assert.ok(pulls <= 34, "decompression stops near 2 MiB instead of consuming all decoded output");
  }
});

test("immutable-state verification cancels excessive decoded output before registration", async () => {
  let pulls = 0;
  let cancelled = false;
  class OversizedDecompressionStream {
    constructor() {
      return {
        writable: new WritableStream(),
        readable: new ReadableStream({
          pull(controller) {
            pulls += 1;
            if (pulls <= 65) controller.enqueue(new Uint8Array(65536));
            else controller.close();
          },
          cancel() { cancelled = true; },
        }, { highWaterMark: 0 }),
      };
    }
  }
  const app = harness({ decompressionStream: OversizedDecompressionStream });
  const body = publicationBody();
  const decoded = logic.utf8Bytes(logic.canonicalJson(body.state));
  const paths = logic.buildObjectPaths(
    body.snapshot.scraped_at,
    await logic.sha256Hex(logic.utf8Bytes(logic.canonicalJson(body.snapshot))),
    await logic.sha256Hex(decoded),
  );
  app.objects.set(`deal-state/${paths.statePath}`, await gzipBytes(decoded));
  assert.equal((await app.publish(body)).status, 409);
  assert.equal(app.publications.size, 0);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 34);
});

test("bounded state decoding settles before pending cancellation and ignores late rejection", async () => {
  for (const rejectLater of [false, true]) {
    for (const verifyExisting of [false, true]) {
      let calls = 0;
      let pulls = 0;
      let cancelled = false;
      let rejectCancellation;
      const cancellation = new Promise((_resolve, reject) => { rejectCancellation = reject; });
      class PendingCancellationDecompressionStream {
        constructor() {
          if (calls++) return new DecompressionStream("gzip");
          return {
            writable: new WritableStream(),
            readable: new ReadableStream({
              pull(controller) { pulls += 1; controller.enqueue(new Uint8Array(65536)); },
              cancel() { cancelled = true; return cancellation; },
            }, { highWaterMark: 0 }),
          };
        }
      }
      const app = harness({ decompressionStream: PendingCancellationDecompressionStream });
      const newest = "a".repeat(64);
      const older = "b".repeat(64);
      let request;
      if (verifyExisting) {
        const body = publicationBody();
        const decoded = logic.utf8Bytes(logic.canonicalJson(body.state));
        const paths = logic.buildObjectPaths(
          body.snapshot.scraped_at,
          await logic.sha256Hex(logic.utf8Bytes(logic.canonicalJson(body.snapshot))),
          await logic.sha256Hex(decoded),
        );
        app.objects.set(`deal-state/${paths.statePath}`, await gzipBytes(decoded));
        request = app.publish(body);
      } else {
        const currentStamp = "2026-09-19T12:00:00Z";
        const olderStamp = "2026-09-19T11:50:00Z";
        await retainState(app, newest, currentStamp, stateBytes(currentStamp));
        await retainState(app, older, olderStamp, stateBytes(olderStamp));
        request = app.getState();
      }
      let deadline;
      const response = await Promise.race([
        request,
        new Promise((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error("State decoding waited for cancellation.")), 1000);
        }),
      ]).finally(() => clearTimeout(deadline));
      assert.equal(response.status, verifyExisting ? 409 : 200);
      if (verifyExisting) assert.equal(app.publications.size, 0);
      else {
        const context = await response.json();
        assert.equal(context.parent_version, newest, "recovery retains the current lineage token");
        assert.equal(context.state_version, older);
      }
      assert.equal(cancelled, true);
      assert.ok(pulls <= 34, "decoded reading still stops at the size boundary");
      if (rejectLater) rejectCancellation(new Error("Late decoded cancellation failure."));
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
});

test("a lost registration response cannot delete durably published objects", async () => {
  const app = harness({ lostRegistrationResponse: true });
  assert.equal((await app.publish()).status, 500);
  assert.equal(app.publications.size, 1, "the database committed the publication");
  assert.equal(app.objects.size, 2, "a failed confirmation must retain both referenced objects");
  const state = await app.getState();
  assert.equal(state.status, 200, "the next scraper can recover the published state");
  assert.deepEqual((await state.json()).state, publicationBody().state);
});

test("a failed concurrent uploader cannot remove the successful publisher's snapshot", async () => {
  const app = harness({ blockFirstStateUpload: true });
  const first = app.publish();
  await app.firstStateUpload.promise;
  assert.equal((await app.publish()).status, 200);
  app.releaseStateUpload.resolve();
  assert.equal((await first).status, 500);
  assert.equal(app.publications.size, 1);
  assert.equal(app.objects.size, 2, "both durable objects survive the other request's failure");
  assert.equal((await app.getState()).status, 200);
});

test("publication and an identical retry remain successful", async () => {
  const app = harness();
  const first = await app.publish();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).published, true);
  const retry = await app.publish();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).published, false);
  assert.equal(app.objects.size, 2);
  assert.equal((await app.getState()).status, 200);
});

test("invalid historical calendar dates are rejected before storage or registration", async () => {
  const app = harness();
  const body = publicationBody();
  body.state.snapshots.unshift({ scraped_at: "2026-02-30T12:00:00Z", votes: { "1": 0 } });
  assert.equal((await app.publish(body)).status, 400);
  assert.equal(app.publications.size, 0);
  assert.equal(app.objects.size, 0);
});

test("unsafe deal URL schemes are rejected before publication", async () => {
  const app = harness();
  const body = publicationBody();
  body.snapshot.deals[0].url = "java\nscript:alert(1)";
  assert.equal((await app.publish(body)).status, 400);
  assert.equal(app.publications.size, 0);
  assert.equal(app.objects.size, 0);
});
