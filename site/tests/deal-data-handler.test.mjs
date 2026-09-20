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
  new Function("createClient", ...importedNames, "Deno", "console", source)(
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
