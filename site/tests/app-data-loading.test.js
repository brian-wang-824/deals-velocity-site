const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const {
  buildSnapshotUrl,
  createPublishedDealsLoader,
  normalizeDataConfig,
  normalizePublication,
  normalizeSnapshot,
} = require("../public/app.js");

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function queueFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (!responses.length) throw new Error(`Unexpected request to ${url}`);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { calls, fetchImpl };
}

function publication(version, snapshotPath, scrapedAt, dealCount) {
  return [{
    version,
    snapshot_path: snapshotPath,
    scraped_at: scrapedAt,
    deal_count: dealCount,
  }];
}

const VERSION_ONE = "a".repeat(64);
const VERSION_TWO = "b".repeat(64);
const VERSION_THREE = "c".repeat(64);
const VERSION_FOUR = "d".repeat(64);
const STALE_VERSION = "e".repeat(64);
const BROWSER_VERSION_ONE = "f".repeat(64);
const BROWSER_VERSION_TWO = "1".repeat(64);
const snapshotPath = (version) => `v1/2026/07/18/${version}.json`;

const config = {
  publicationUrl: "https://project.supabase.co/rest/v1/deal_data_publications?select=version%2Csnapshot_path%2Cscraped_at%2Cdeal_count&order=scraped_at.desc&limit=1",
  snapshotBaseUrl: "https://project.supabase.co/storage/v1/object/public/deal-snapshots/",
  publishableKey: "sb_publishable_test",
};

function publishedDeal(overrides = {}) {
  return Object.assign({
    thread_id: "1",
    title: "Example deal",
    url: "https://slickdeals.net/f/1",
    store: "Example store",
    price: "$10",
    original_price: "$20",
    discount_percentage: 50,
    comments: 2,
    views: 100,
    posted_time: "2026-07-18T18:00:00Z",
    posted_time_source: "card",
    posted_label: "1 hour ago",
    found_by: "Example user",
    is_new: false,
    image_url: null,
    recent_velocity: 6,
    lifetime_velocity: 3,
    vote_delta: 1,
    velocity_label: "warming",
    votes: 10,
  }, overrides);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function manualTimers() {
  const timers = [];
  return {
    activeCount() {
      return timers.filter((timer) => timer.active).length;
    },
    setTimeout(callback, delay) {
      const timer = { active: true, callback, delay };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.active = false;
    },
    fireNext() {
      const activeTimers = timers.filter((timer) => timer.active);
      assert.strictEqual(
        activeTimers.length,
        1,
        "exactly one active request timeout must be scheduled",
      );
      const [timer] = activeTimers;
      timer.active = false;
      timer.callback();
    },
  };
}

function testManualTimersRejectAmbiguousTimeouts() {
  const timers = manualTimers();
  const staleTimer = timers.setTimeout(() => {}, 1000);
  timers.setTimeout(() => {}, 1000);

  assert.strictEqual(timers.activeCount(), 2);
  assert.throws(() => timers.fireNext(), /exactly one active request timeout/);

  timers.clearTimeout(staleTimer);
  assert.strictEqual(timers.activeCount(), 1);
  timers.fireNext();
  assert.strictEqual(timers.activeCount(), 0);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function snapshotTextAtBytes(scrapedAt, byteLength) {
  const value = { scraped_at: scrapedAt, deals: [publishedDeal({ title: "" })], count: 1 };
  const remaining = byteLength - Buffer.byteLength(JSON.stringify(value));
  value.deals[0].title = "é".repeat(Math.floor(remaining / 2)) + (remaining % 2 ? "x" : "");
  const text = JSON.stringify(value);
  assert.strictEqual(Buffer.byteLength(text), byteLength);
  return text;
}

function streamedResponse(text, headers = {}, cancelResult) {
  const bytes = new TextEncoder().encode(text);
  const state = { pulls: 0, cancelled: 0 };
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      state.pulls += 1;
      if (offset === bytes.length) controller.close();
      else {
        const end = Math.min(offset + 16383, bytes.length);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      }
    },
    cancel() {
      state.cancelled += 1;
      return cancelResult && cancelResult();
    },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { headers }), state };
}

function loaderForCapabilities(capabilities) {
  const context = {
    module: { exports: {} }, URL, AbortController, TextDecoder, TextEncoder, Blob,
    setTimeout, clearTimeout, ...capabilities,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8"), context);
  return context.module.exports.createPublishedDealsLoader;
}

async function testSnapshotResponsePhysicalLimits() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  for (const contentLength of [null, "1", "invalid", String(MAX_RESPONSE_BYTES)]) {
    for (const extra of [0, 1]) {
      const headers = contentLength === null ? {} : { "content-length": contentLength };
      const stream = streamedResponse(snapshotTextAtBytes(scrapedAt, MAX_RESPONSE_BYTES + extra), headers);
      const requests = queueFetch([
        jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)), stream.response,
      ]);
      const applied = [];
      const loader = createPublishedDealsLoader({ config, fetchImpl: requests.fetchImpl,
        onSnapshot: (snapshot) => applied.push(snapshot) });
      if (extra) {
        await assert.rejects(loader.load(), /Deal snapshot.*too large/);
        assert.strictEqual(loader.getCurrentVersion(), null);
        assert.strictEqual(applied.length, 0);
        assert.strictEqual(stream.state.cancelled, 1, "actual UTF-8 overflow cancels the remaining body");
      } else {
        assert.strictEqual((await loader.load()).updated, true);
        assert.strictEqual(applied.length, 1, "exactly 2 MiB of decoded UTF-8 JSON remains valid");
        assert.strictEqual(stream.state.cancelled, 0);
      }
    }
  }
}

async function testPublicationResponsePhysicalLimit() {
  const text = JSON.stringify(publication(VERSION_ONE, snapshotPath(VERSION_ONE), "2026-07-18T19:00:00Z", 0));
  const stream = streamedResponse(text + " ".repeat(MAX_RESPONSE_BYTES + 1 - Buffer.byteLength(text)));
  const requests = queueFetch([stream.response]);
  const loader = createPublishedDealsLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {} });
  await assert.rejects(loader.load(), /Deal publication.*too large/);
  assert.strictEqual(requests.calls.length, 1, "an oversized pointer never requests its snapshot");
  assert.strictEqual(stream.state.cancelled, 1);
}

async function testDeclaredOversizeAndCancellationFailures() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  const pointer = () => jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1));
  for (const cancelResult of [
    () => new Promise(() => {}),
    () => new Promise((_resolve, reject) => setImmediate(() => reject(new Error("late cancellation rejection")))),
  ]) {
    const declared = streamedResponse("{}", { "content-length": String(MAX_RESPONSE_BYTES + 1) }, cancelResult);
    const requests = queueFetch([pointer(), declared.response]);
    const loader = createPublishedDealsLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {} });
    await assert.rejects(loader.load(), /Deal snapshot.*too large/);
    assert.strictEqual(declared.state.pulls, 0, "declared oversize is rejected before reading");
    assert.strictEqual(declared.state.cancelled, 1);
    const overflow = streamedResponse(snapshotTextAtBytes(scrapedAt, MAX_RESPONSE_BYTES + 1), {}, cancelResult);
    const retryRequests = queueFetch([pointer(), overflow.response]);
    const retry = createPublishedDealsLoader({ config, fetchImpl: retryRequests.fetchImpl, onSnapshot() {} });
    await assert.rejects(retry.load(), /Deal snapshot.*too large/);
    assert.strictEqual(overflow.state.cancelled, 1, "cancellation settlement cannot delay or replace overflow rejection");
  }
  const compressedMetadata = streamedResponse(snapshotTextAtBytes(scrapedAt, MAX_RESPONSE_BYTES), {
    "content-length": String(MAX_RESPONSE_BYTES + 100), "content-encoding": "gzip",
  });
  const requests = queueFetch([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)), compressedMetadata.response,
  ]);
  const loader = createPublishedDealsLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {} });
  assert.strictEqual((await loader.load()).updated, true, "compressed Content-Length is not decoded JSON size");
}

async function testTextResponseFallbackLimits() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  for (const capabilities of [
    { TextDecoder: undefined, Blob: undefined },
    { TextDecoder: undefined, TextEncoder: undefined },
    { TextDecoder: undefined, TextEncoder: undefined, Blob: undefined },
  ]) {
    const createLoader = loaderForCapabilities(capabilities);
    for (const extra of [0, 1]) {
      const requests = queueFetch([
        jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
        new Response(snapshotTextAtBytes(scrapedAt, MAX_RESPONSE_BYTES + extra)),
      ]);
      const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {} });
      if (extra) await assert.rejects(loader.load(), /Deal snapshot.*too large/);
      else assert.strictEqual((await loader.load()).updated, true);
    }
  }
}

async function testNativeResponseReaderFallbackLimits() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  for (const abortController of [AbortController, undefined]) {
    const createLoader = loaderForCapabilities({
      Response, TextDecoder: undefined, TextEncoder: undefined, Blob: undefined, AbortController: abortController,
    });
    for (const extra of [0, 1]) {
      for (const rejectCancellation of extra ? [false, true] : [false]) {
        const text = snapshotTextAtBytes(scrapedAt, MAX_RESPONSE_BYTES + extra);
        const stream = streamedResponse(text, {}, () => rejectCancellation
          ? new Promise((_resolve, reject) => setImmediate(() => reject(new Error("Late cancellation failure."))))
          : new Promise(() => {}));
        const requests = queueFetch([
          new Response(JSON.stringify(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1))), stream.response,
        ]);
        const applied = [];
        const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot: snapshot => applied.push(snapshot) });
        if (extra) {
          await assert.rejects(loader.load(), /Deal snapshot.*too large/);
          assert.strictEqual(stream.state.cancelled, 1, "the native reader fallback cancels UTF-8 overflow");
          assert.strictEqual(loader.getCurrentVersion(), null);
          assert.strictEqual(applied.length, 0);
        } else {
          assert.strictEqual((await loader.load()).updated, true);
          assert.strictEqual(applied[0].deals[0].title, JSON.parse(text).deals[0].title,
            "the native fallback preserves multibyte characters split between stream chunks at the exact byte cap");
          assert.strictEqual(stream.state.cancelled, 0);
        }
        await flush();
      }
    }
    const title = "Café 🍕 電器";
    const bytes = new TextEncoder().encode(JSON.stringify({ scraped_at: scrapedAt, count: 1, deals: [publishedDeal({ title })] }));
    const unicodeResponse = new Response(new ReadableStream({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 1) controller.enqueue(bytes.subarray(index, index + 1));
        controller.close();
      },
    }));
    const requests = queueFetch([
      new Response(JSON.stringify(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1))), unicodeResponse,
    ]);
    let receivedTitle;
    const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot: snapshot => { receivedTitle = snapshot.deals[0].title; } });
    assert.strictEqual((await loader.load()).updated, true);
    assert.strictEqual(receivedTitle, title, "native decoding preserves two-, three- and four-byte UTF-8 sequences split into individual bytes");
  }
}

async function testNativeResponseReaderFallbackTimeoutPreservesSnapshot() {
  const firstTime = "2026-07-18T19:00:00Z";
  const nextTime = "2026-07-18T19:10:00Z";
  for (const abortController of [AbortController, undefined]) {
    const createLoader = loaderForCapabilities({ Response, TextDecoder: undefined, AbortController: abortController });
    for (const rejectCancellation of [false, true]) {
      let cancelled = 0;
      const stalled = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
        cancel() {
          cancelled += 1;
          return rejectCancellation
            ? new Promise((_resolve, reject) => setImmediate(() => reject(new Error("Late cancellation failure."))))
            : new Promise(() => {});
        },
      }));
      const timers = manualTimers();
      const requests = queueFetch([
        new Response(JSON.stringify(publication(VERSION_ONE, snapshotPath(VERSION_ONE), firstTime, 1))),
        new Response(JSON.stringify({ scraped_at: firstTime, count: 1, deals: [publishedDeal()] })),
        new Response(JSON.stringify(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1))), stalled,
        new Response(JSON.stringify(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1))),
        new Response(JSON.stringify({ scraped_at: nextTime, count: 1, deals: [publishedDeal({ title: "Retry accepted" })] })),
      ]);
      const applied = [];
      const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot: snapshot => applied.push(snapshot),
        setTimeoutImpl: timers.setTimeout, clearTimeoutImpl: timers.clearTimeout });
      assert.strictEqual((await loader.load()).updated, true);
      const acceptedSnapshot = applied[0];
      const pending = loader.load();
      await flush();
      timers.fireNext();
      await assert.rejects(pending, /Deal snapshot request timed out/);
      assert.strictEqual(cancelled, 1, "timeout cancels the captured native fallback reader");
      assert.strictEqual(timers.activeCount(), 0);
      assert.strictEqual(loader.getCurrentVersion(), VERSION_ONE);
      assert.strictEqual(applied.length, 1);
      assert.strictEqual(applied[0], acceptedSnapshot, "timeout retains the previously accepted snapshot");
      assert.strictEqual((await loader.load()).updated, true, "native fallback timeout releases the failed version for retry");
      assert.strictEqual(loader.getCurrentVersion(), VERSION_TWO);
      assert.strictEqual(applied[1].deals[0].title, "Retry accepted");
      await flush();
    }
  }
}

async function testStreamTimeoutCancelsWithoutAbortController() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  const createLoader = loaderForCapabilities({ AbortController: undefined });
  for (const cancelResult of [
    () => new Promise(() => {}),
    () => new Promise((_resolve, reject) => setImmediate(() => reject(new Error("cancel rejected")))),
  ]) {
    let cancelled = 0;
    const stalled = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      cancel() { cancelled += 1; return cancelResult(); },
    }));
    const timers = manualTimers();
    const requests = queueFetch([
      jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)), stalled,
      jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
      jsonResponse({ scraped_at: scrapedAt, deals: [publishedDeal()], count: 1 }),
    ]);
    const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {},
      setTimeoutImpl: timers.setTimeout, clearTimeoutImpl: timers.clearTimeout });
    const pending = loader.load();
    await flush();
    timers.fireNext();
    await assert.rejects(pending, /Deal snapshot request timed out/);
    assert.strictEqual(cancelled, 1, "the body reader is cancelled even without AbortController");
    assert.strictEqual((await loader.load()).updated, true, "timeout releases the same-version retry");
  }
  const lateFetch = deferred();
  const timers = manualTimers();
  const requests = queueFetch([lateFetch.promise]);
  const loader = createLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot() {},
    setTimeoutImpl: timers.setTimeout, clearTimeoutImpl: timers.clearTimeout });
  const pending = loader.load();
  timers.fireNext();
  await assert.rejects(pending, /Deal publication request timed out/);
  const lateBody = streamedResponse("{}");
  lateFetch.resolve(lateBody.response);
  await flush();
  assert.strictEqual(lateBody.state.cancelled, 1, "a fetch response arriving after timeout is cancelled");
  assert.strictEqual(lateBody.state.pulls, 0, "late responses are not decoded or applied");
}

async function testOversizedRefreshPreservesBrowserStateAndRetries() {
  const firstTime = new Date(Date.now() - 60000).toISOString();
  const nextTime = new Date(Date.parse(firstTime) + 60000).toISOString();
  const deal = browserDeal(1, firstTime, "hot", 2);
  const responses = [
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), firstTime, 1)),
    new Response(JSON.stringify({ scraped_at: firstTime, count: 1, deals: [deal] })),
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1)),
    streamedResponse(snapshotTextAtBytes(nextTime, MAX_RESPONSE_BYTES + 1)).response,
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1)),
    new Response(JSON.stringify({ scraped_at: nextTime, count: 1, deals: [deal] })),
  ];
  const app = createBrowserApp(responses);
  await flush();
  const list = app.elements["deals-list"];
  const oldHtml = list.innerHTML;
  const oldLink = list.cards[0].link;
  oldLink.focus();
  const poll = app.intervalTimers.find((timer) => timer.delay === 60000);
  await poll.callback();
  assert.strictEqual(list.innerHTML, oldHtml, "oversize refresh preserves the last valid cards");
  assert.strictEqual(app.document.activeElement, oldLink, "rejected refresh preserves ticket focus");
  assert.match(app.elements["next-refresh"].textContent, /Keeping the last count.*retrying/i);
  await poll.callback();
  assert.strictEqual(app.requests.calls.length, 6, "the rejected version is downloaded again on retry");
  assert.doesNotMatch(app.elements["next-refresh"].textContent, /Keeping the last count/i);
  assert.strictEqual(app.document.activeElement, list.cards[0].link);
}

async function testHttpFailureCancelsBodiesAndPreservesAcceptedDeals() {
  const firstTime = new Date(Date.now() - 60000).toISOString();
  const nextTime = new Date(Date.parse(firstTime) + 60000).toISOString();
  const deal = browserDeal(1, firstTime, "hot", 2);
  for (const failingRequest of ["publication", "snapshot"]) {
    for (const cancellation of ["pending", "throw", "late rejection"]) {
      let cancelled = 0;
      const failedResponse = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("{}")); },
        cancel() {
          cancelled += 1;
          if (cancellation === "throw") throw new Error("Cancellation failed.");
          if (cancellation === "late rejection") {
            return new Promise((_resolve, reject) => setImmediate(() => reject(new Error("Late cancellation failure."))));
          }
          return new Promise(() => {});
        },
      }), { status: 503 });
      const responses = [
        jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), firstTime, 1)),
        new Response(JSON.stringify({ scraped_at: firstTime, count: 1, deals: [deal] })),
      ];
      if (failingRequest === "snapshot") {
        responses.push(jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1)));
      }
      responses.push(failedResponse,
        jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1)),
        new Response(JSON.stringify({ scraped_at: nextTime, count: 1, deals: [deal] })));
      const app = createBrowserApp(responses);
      await flush();
      const list = app.elements["deals-list"];
      const acceptedHtml = list.innerHTML;
      const acceptedLink = list.cards[0].link;
      acceptedLink.focus();
      const poll = app.intervalTimers.find(timer => timer.delay === 60000);
      let deadline;
      let result;
      try {
        result = await Promise.race([
          poll.callback(),
          new Promise((_resolve, reject) => { deadline = setTimeout(() => reject(new Error("HTTP failure waited for cancellation.")), 1000); }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
      assert.match(result.error.message, new RegExp(`Deal ${failingRequest} request failed \\(HTTP 503\\)`),
        `${cancellation} cancellation must preserve the original HTTP error`);
      assert.strictEqual(cancelled, 1, `${failingRequest} failure cancels its response body`);
      assert.strictEqual(list.innerHTML, acceptedHtml, "HTTP failure preserves the last accepted cards");
      assert.strictEqual(app.document.activeElement, acceptedLink, "HTTP failure preserves ticket focus");
      assert.match(app.elements["next-refresh"].textContent, /Keeping the last count.*retrying/i);
      await flush();
      assert.strictEqual((await poll.callback()).updated, true, "HTTP failure releases the request for a fresh retry");
      assert.strictEqual(app.document.activeElement, list.cards[0].link);
      assert.doesNotMatch(app.elements["next-refresh"].textContent, /Keeping the last count/i);
    }
  }
}

async function testPublicationLifecycle() {
  const firstTime = "2026-07-18T18:20:00Z";
  const secondTime = "2026-07-18T18:30:00Z";
  const firstPath = snapshotPath(VERSION_ONE);
  const secondPath = snapshotPath(VERSION_TWO);
  const requests = queueFetch([
    jsonResponse(publication(VERSION_ONE, firstPath, "2026-07-18T18:20:00+00:00", 1)),
    jsonResponse({ scraped_at: firstTime, deals: [publishedDeal({ vote_delta: 1 })], count: 1 }),
    jsonResponse(publication(VERSION_ONE, firstPath, firstTime, 1)),
    jsonResponse(publication(VERSION_TWO, secondPath, secondTime, 1)),
    jsonResponse({ scraped_at: secondTime, deals: [publishedDeal({ vote_delta: 5 })], count: 1 }),
    jsonResponse(publication(STALE_VERSION, snapshotPath(STALE_VERSION), firstTime, 1)),
  ]);
  const applied = [];
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl: requests.fetchImpl,
    onSnapshot: (snapshot) => applied.push(snapshot),
  });

  const firstResult = await loader.load();
  assert.deepStrictEqual(firstResult, { updated: true, version: VERSION_ONE });
  assert.strictEqual(loader.getCurrentVersion(), VERSION_ONE);
  assert.strictEqual(applied.length, 1);
  assert.strictEqual(applied[0].deals[0].vote_delta, 1);
  assert.strictEqual(requests.calls[0].url, config.publicationUrl);
  assert.strictEqual(requests.calls[0].options.cache, "no-store");
  assert.strictEqual(requests.calls[0].options.headers.apikey, config.publishableKey);
  assert.strictEqual(
    requests.calls[1].url,
    `https://project.supabase.co/storage/v1/object/public/deal-snapshots/v1/2026/07/18/${VERSION_ONE}.json`,
  );
  assert.strictEqual(requests.calls[1].options.cache, "force-cache");

  const unchangedResult = await loader.load();
  assert.deepStrictEqual(unchangedResult, { updated: false, version: VERSION_ONE });
  assert.strictEqual(requests.calls.length, 3, "unchanged versions must not fetch a snapshot");
  assert.strictEqual(applied.length, 1, "unchanged versions must not rerender");

  const refreshedResult = await loader.load();
  assert.deepStrictEqual(refreshedResult, { updated: true, version: VERSION_TWO });
  assert.strictEqual(applied.length, 2);
  assert.strictEqual(applied[1].deals[0].vote_delta, 5);
  assert.strictEqual(loader.getCurrentVersion(), VERSION_TWO);

  const staleResult = await loader.load();
  assert.deepStrictEqual(staleResult, { updated: false, version: VERSION_TWO, superseded: true });
  assert.strictEqual(requests.calls.length, 6, "an older pointer must not fetch or replace data");
  assert.strictEqual(applied.length, 2);
}

async function testExactPublicationChronology() {
  const initialTime = "2026-07-18T18:00:00.000100Z";
  const newerTime = "2026-07-18T18:00:00.000200Z";
  const latestTime = "2026-07-18T18:00:00.000200001Z";
  const requests = queueFetch([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), initialTime, 1)),
    jsonResponse({ scraped_at: initialTime, deals: [publishedDeal()], count: 1 }),
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), "2026-07-18T12:00:00.000100000-06:00", 1)),
    jsonResponse(publication(VERSION_THREE, snapshotPath(VERSION_THREE), "2026-07-18T18:00:00.000200+00:00", 1)),
    jsonResponse({ scraped_at: newerTime, deals: [publishedDeal()], count: 1 }),
    jsonResponse(publication(STALE_VERSION, snapshotPath(STALE_VERSION), "2026-07-18T18:00:00.000150Z", 1)),
    jsonResponse(publication(VERSION_FOUR, snapshotPath(VERSION_FOUR), latestTime, 1)),
    jsonResponse({ scraped_at: latestTime, deals: [publishedDeal()], count: 1 }),
  ]);
  const applied = [];
  const loader = createPublishedDealsLoader({ config, fetchImpl: requests.fetchImpl, onSnapshot: (snapshot) => applied.push(snapshot) });

  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_ONE });
  assert.deepStrictEqual(await loader.load(), { updated: false, version: VERSION_ONE, superseded: true },
    "a different version at an equivalent instant cannot replace the committed snapshot");
  assert.strictEqual(requests.calls.length, 3, "equal instants are rejected before snapshot fetch");
  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_THREE },
    "a newer observation within the same millisecond remains eligible");
  assert.deepStrictEqual(await loader.load(), { updated: false, version: VERSION_THREE, superseded: true });
  assert.strictEqual(requests.calls.length, 6, "older fractional instants are rejected before snapshot fetch");
  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_FOUR },
    "all accepted fractional precision participates in ordering");
  assert.deepStrictEqual(applied.map((snapshot) => snapshot.scrapedAt), [initialTime, newerTime, latestTime]);
}

async function testInvalidSnapshotRetriesSameVersion() {
  const scrapedAt = "2026-07-18T18:40:00Z";
  const pointer = publication(VERSION_THREE, snapshotPath(VERSION_THREE), scrapedAt, 1);
  const requests = queueFetch([
    jsonResponse(pointer),
    jsonResponse({ scraped_at: scrapedAt, deals: "not-an-array", count: 1 }),
    jsonResponse(pointer),
    jsonResponse({ scraped_at: scrapedAt, deals: [publishedDeal({ thread_id: "3" })], count: 1 }),
  ]);
  const applied = [];
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl: requests.fetchImpl,
    onSnapshot: (snapshot) => applied.push(snapshot),
  });

  await assert.rejects(loader.load(), /snapshot is invalid/);
  assert.strictEqual(loader.getCurrentVersion(), null, "failed snapshots must not advance the version");
  assert.strictEqual(applied.length, 0);

  const result = await loader.load();
  assert.deepStrictEqual(result, { updated: true, version: VERSION_THREE });
  assert.strictEqual(applied.length, 1, "the same pointer must be retryable after failure");
}

async function testRejectedSnapshotBypassesCachedBodyUntilRecovery() {
  const times = ["2026-07-18T18:20:00Z", "2026-07-18T18:30:00Z", "2026-07-18T18:40:00Z"];
  const versions = [VERSION_ONE, VERSION_TWO, VERSION_THREE];
  const urls = versions.map((version) => buildSnapshotUrl(config.snapshotBaseUrl, snapshotPath(version)));
  const cache = new Map();
  const network = new Map(urls.map((url, index) => [url, JSON.stringify({
    scraped_at: times[index], deals: [publishedDeal({ vote_delta: index + 1 })], count: 1,
  })]));
  const calls = [];
  let pointerIndex = 0;
  let pointerError = false;
  let callbackError = false;
  const applied = [];
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl: async (url, options) => {
      calls.push({ url, cache: options.cache });
      if (url === config.publicationUrl) {
        if (pointerError) throw new Error("Pointer unavailable");
        return jsonResponse(publication(versions[pointerIndex], snapshotPath(versions[pointerIndex]), times[pointerIndex], 1));
      }
      if (options.cache !== "force-cache" || !cache.has(url)) cache.set(url, network.get(url));
      return { ok: true, status: 200, text: async () => cache.get(url) };
    },
    onSnapshot: (snapshot) => {
      if (callbackError) throw new Error("Render unavailable");
      applied.push(snapshot);
    },
  });

  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_ONE });
  pointerIndex = 1;
  network.set(urls[1], JSON.stringify({ scraped_at: times[1], deals: "not-an-array", count: 1 }));
  await assert.rejects(loader.load(), /snapshot is invalid/);
  pointerError = true;
  await assert.rejects(loader.load(), /Pointer unavailable/);
  pointerError = false;
  network.set(urls[1], "{malformed-json");
  await assert.rejects(loader.load());
  assert.strictEqual(calls[calls.length - 1].cache, "reload", "a rejected snapshot bypasses its cached body after a pointer failure");
  assert.strictEqual(loader.getCurrentVersion(), VERSION_ONE);
  assert.strictEqual(applied.length, 1, "failed retries preserve the accepted data");

  network.set(urls[1], JSON.stringify({ scraped_at: times[1], deals: [publishedDeal({ vote_delta: 2 })], count: 1 }));
  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_TWO });
  assert.strictEqual(calls[calls.length - 1].cache, "reload", "repeated rejection keeps the retry outside the bad cache entry");
  assert.strictEqual(applied.length, 2);
  assert.strictEqual(applied[1].deals[0].vote_delta, 2);
  const snapshotCalls = () => calls.filter((call) => call.url !== config.publicationUrl);
  const acceptedCallCount = snapshotCalls().length;
  assert.deepStrictEqual(await loader.load(), { updated: false, version: VERSION_TWO });
  assert.strictEqual(snapshotCalls().length, acceptedCallCount, "an accepted unchanged pointer fetches no snapshot");

  pointerIndex = 2;
  callbackError = true;
  await assert.rejects(loader.load(), /Render unavailable/);
  assert.strictEqual(calls[calls.length - 1].cache, "force-cache", "a different immutable URL keeps normal caching");
  assert.strictEqual(loader.getCurrentVersion(), VERSION_TWO);
  callbackError = false;
  assert.deepStrictEqual(await loader.load(), { updated: true, version: VERSION_THREE });
  assert.strictEqual(calls[calls.length - 1].cache, "force-cache", "a callback failure cannot mark validated bytes as corrupt");
  assert.strictEqual(applied.length, 3);
  assert.deepStrictEqual(snapshotCalls().map((call) => call.cache), ["force-cache", "force-cache", "reload", "reload", "force-cache", "force-cache"]);
}

async function testImpossiblePublicationDatesNeverFetchSnapshot() {
  for (const invalidTime of [
    "2026-02-30T12:00:00Z",
    "2026-02-29T12:00:00+00:00",
    "2026-04-31T12:00:00Z",
    "2026-07-18T24:00:00+00:00",
    "0000-01-01T00:00:00Z",
    "0001-01-01T00:00:00+01:00",
    "9999-12-31T23:59:59-01:00",
  ]) {
    const normalizedTime = new Date(Date.parse(invalidTime)).toISOString();
    const requests = queueFetch([
      jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), invalidTime, 1)),
      jsonResponse({ scraped_at: normalizedTime, deals: [publishedDeal()], count: 1 }),
    ]);
    const applied = [];
    const loader = createPublishedDealsLoader({
      config,
      fetchImpl: requests.fetchImpl,
      onSnapshot: (snapshot) => applied.push(snapshot),
    });

    await assert.rejects(loader.load(), /publication is invalid/, invalidTime);
    assert.strictEqual(requests.calls.length, 1, "invalid publication dates are rejected before snapshot fetch");
    assert.strictEqual(applied.length, 0, "a normalized date cannot disguise a mismatched snapshot");
    assert.strictEqual(loader.getCurrentVersion(), null);
  }
}

function testPublicationCalendarCompatibility() {
  for (const [publicationTime, snapshotTime] of [
    ["2024-02-29T12:00:00+00:00", "2024-02-29T12:00:00Z"],
    ["0001-01-01T00:00:00+00:00", "0001-01-01T00:00:00Z"],
    ["0001-01-01T01:00:00+01:00", "0001-01-01T00:00:00Z"],
    ["9999-12-31T23:59:59.123456789Z", "9999-12-31T23:59:59.123456789Z"],
    ["9999-12-31T22:59:59.999999999-01:00", "9999-12-31T23:59:59.999999999Z"],
    ["2026-07-18T12:00:00.123456789-06:00", "2026-07-18T18:00:00.123456789Z"],
    ["2026-07-18T23:30:00+05:30", "2026-07-18T18:00:00Z"],
  ]) {
    const pointer = normalizePublication(publication(VERSION_ONE, snapshotPath(VERSION_ONE), publicationTime, 0));
    assert.strictEqual(pointer.scrapedAt, publicationTime);
    assert.doesNotThrow(() => normalizeSnapshot({ scraped_at: snapshotTime, deals: [], count: 0 }, pointer), publicationTime);
  }
}

function testExactSnapshotTimestampMatching() {
  for (const [publicationTime, snapshotTime] of [
    ["2026-07-18T18:00:00.000100+00:00", "2026-07-18T18:00:00.000200Z"],
    ["2026-07-18T12:00:00.123456789-06:00", "2026-07-18T18:00:00.123456788Z"],
  ]) {
    const pointer = normalizePublication(publication(VERSION_ONE, snapshotPath(VERSION_ONE), publicationTime, 0));
    assert.throws(() => normalizeSnapshot({ scraped_at: snapshotTime, deals: [], count: 0 }, pointer),
      /does not match/, "fractional mismatches cannot alias through millisecond conversion");
  }
  for (let precision = 1; precision <= 9; precision += 1) {
    const fraction = "123456789".slice(0, precision);
    const pointer = normalizePublication(publication(VERSION_ONE, snapshotPath(VERSION_ONE),
      `2026-07-18T12:00:00.${fraction}-06:00`, 0));
    const equivalent = fraction + "0".repeat(9 - precision);
    assert.doesNotThrow(() => normalizeSnapshot({ scraped_at: `2026-07-18T18:00:00.${equivalent}Z`, deals: [], count: 0 }, pointer),
      "equivalent fractional precision and offsets remain compatible");
  }
}

function testSnapshotThreadIdCodePointBoundaries() {
  const scrapedAt = "2026-07-18T18:00:00Z";
  const pointer = normalizePublication(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1));
  for (const threadId of ["a".repeat(128), "😀".repeat(65), "😀".repeat(128), "😀".repeat(64) + "a".repeat(64)]) {
    const deal = publishedDeal({ thread_id: threadId });
    assert.strictEqual(normalizeSnapshot({ scraped_at: scrapedAt, deals: [deal], count: 1 }, pointer).deals[0], deal,
      "valid IDs are bounded by Unicode code points rather than UTF-16 units");
  }
  for (const threadId of ["", "a".repeat(129), "😀".repeat(129), "😀".repeat(64) + "a".repeat(65)]) {
    assert.throws(() => normalizeSnapshot({ scraped_at: scrapedAt, deals: [publishedDeal({ thread_id: threadId })], count: 1 }, pointer),
      /invalid deal/, "empty IDs and IDs beyond 128 code points remain invalid");
  }
}

async function testConcurrentLoadsShareRequest() {
  const scrapedAt = "2026-07-18T18:50:00Z";
  let releasePublication;
  const publicationResponse = new Promise((resolve) => {
    releasePublication = resolve;
  });
  const calls = [];
  const fetchImpl = (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return publicationResponse;
    return Promise.resolve(jsonResponse({ scraped_at: scrapedAt, deals: [], count: 0 }));
  };
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl,
    onSnapshot: () => {},
  });

  const first = loader.load();
  const second = loader.load();
  assert.strictEqual(first, second, "overlapping polls must share one in-flight load");
  assert.strictEqual(calls.length, 1);

  releasePublication(jsonResponse(publication(
    VERSION_FOUR,
    snapshotPath(VERSION_FOUR),
    scrapedAt,
    0,
  )));
  await first;
  assert.strictEqual(calls.length, 2);
}

async function testPublicationTimeoutReleasesRequest() {
  const scrapedAt = "2026-07-18T19:00:00Z";
  const timers = manualTimers();
  const requests = queueFetch([
    new Promise(() => {}),
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, deals: [publishedDeal()], count: 1 }),
  ]);
  const applied = [];
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl: requests.fetchImpl,
    onSnapshot: (snapshot) => applied.push(snapshot),
    requestTimeoutMs: 1000,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
  });

  const timedOut = loader.load();
  assert.strictEqual(requests.calls.length, 1);
  assert.strictEqual(timers.activeCount(), 1, "the pending publication must have one timeout");
  timers.fireNext();
  assert.strictEqual(timers.activeCount(), 0);
  await assert.rejects(timedOut, /Deal publication request timed out/);
  assert.strictEqual(loader.getCurrentVersion(), null);
  assert.strictEqual(timers.activeCount(), 0, "the publication timeout must be cleaned up");

  const retried = await loader.load();
  assert.deepStrictEqual(retried, { updated: true, version: VERSION_ONE });
  assert.strictEqual(requests.calls.length, 3, "a timeout must release the request for retry");
  assert.strictEqual(applied.length, 1);
  assert.strictEqual(timers.activeCount(), 0, "successful retry timers must be cleaned up");
}

async function testSnapshotTimeoutPreservesLastSnapshot() {
  const firstTime = "2026-07-18T19:10:00Z";
  const secondTime = "2026-07-18T19:20:00Z";
  const timers = manualTimers();
  const requests = queueFetch([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), firstTime, 1)),
    jsonResponse({ scraped_at: firstTime, deals: [publishedDeal({ vote_delta: 1 })], count: 1 }),
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), secondTime, 1)),
    new Promise(() => {}),
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), secondTime, 1)),
    jsonResponse({ scraped_at: secondTime, deals: [publishedDeal({ vote_delta: 2 })], count: 1 }),
  ]);
  const applied = [];
  const loader = createPublishedDealsLoader({
    config,
    fetchImpl: requests.fetchImpl,
    onSnapshot: (snapshot) => applied.push(snapshot),
    requestTimeoutMs: 1000,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
  });

  await loader.load();
  assert.strictEqual(timers.activeCount(), 0, "successful initial-load timers must be cleaned up");
  const timedOut = loader.load();
  await flush();
  assert.strictEqual(requests.calls.length, 4, "the refresh must reach the snapshot request");
  assert.strictEqual(timers.activeCount(), 1, "only the pending snapshot timeout may remain active");
  timers.fireNext();
  assert.strictEqual(timers.activeCount(), 0);
  await assert.rejects(timedOut, /Deal snapshot request timed out/);
  assert.strictEqual(loader.getCurrentVersion(), VERSION_ONE);
  assert.strictEqual(applied.length, 1, "a timed-out refresh must retain the last valid snapshot");
  assert.strictEqual(timers.activeCount(), 0, "the snapshot timeout must be cleaned up");

  const retried = await loader.load();
  assert.deepStrictEqual(retried, { updated: true, version: VERSION_TWO });
  assert.strictEqual(requests.calls.length, 6, "snapshot timeout must release the request for retry");
  assert.strictEqual(applied.length, 2);
  assert.strictEqual(timers.activeCount(), 0, "successful refresh timers must be cleaned up");
}

async function testMalformedRefreshPreservesLastSnapshot() {
  for (const malformedDeal of [
    null,
    publishedDeal({ url: "javascript:alert(1)" }),
    publishedDeal({ posted_time: "2026-02-30T12:00:00Z" }),
  ]) {
    const firstTime = "2026-07-18T19:30:00Z";
    const secondTime = "2026-07-18T19:40:00Z";
    const requests = queueFetch([
      jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), firstTime, 1)),
      jsonResponse({ scraped_at: firstTime, deals: [publishedDeal()], count: 1 }),
      jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), secondTime, 1)),
      jsonResponse({ scraped_at: secondTime, deals: [malformedDeal], count: 1 }),
    ]);
    const applied = [];
    const loader = createPublishedDealsLoader({
      config,
      fetchImpl: requests.fetchImpl,
      onSnapshot: (snapshot) => applied.push(snapshot),
    });

    await loader.load();
    await assert.rejects(loader.load(), /invalid deal/);
    assert.strictEqual(loader.getCurrentVersion(), VERSION_ONE);
    assert.strictEqual(applied.length, 1, "a malformed refresh must retain the last valid snapshot");
  }
}

function browserElement(id, initialValue, focusState) {
  const listeners = {};
  let html = "";
  const element = {
    id,
    value: initialValue || "",
    textContent: "",
    attributes: {},
    buttons: [],
    cards: [],
    images: [],
    focusCount: 0,
    retryButton: null,
    addEventListener: (event, listener) => {
      listeners[event] = listener;
    },
    emit: (event) => listeners[event] && listeners[event](),
    setAttribute: (name, value) => {
      element.attributes[name] = value;
    },
    removeAttribute: (name) => { delete element.attributes[name]; },
    contains: (candidate) => (
      candidate === element ||
      element.buttons.includes(candidate) ||
      element.cards.some((card) => card.link === candidate) ||
      candidate === element.retryButton
    ),
    focus: () => {
      element.focusCount += 1;
      focusState.activeElement = element;
    },
    querySelector: (selector) => {
      if (selector === ".retry-button") return element.retryButton;
      return null;
    },
    querySelectorAll: (selector) => selector === ".ticket"
      ? element.cards
      : selector === ".ticket-photo img"
        ? element.images
        : element.buttons.filter((button) => !button.disabled),
  };

  Object.defineProperty(element, "innerHTML", {
    get: () => html,
    set: (value) => {
      const removedFocusedChild = (
        element.buttons.includes(focusState.activeElement) ||
        element.cards.some((card) => card.link === focusState.activeElement) ||
        focusState.activeElement === element.retryButton
      );
      html = value;
      element.buttons = [];
      element.cards = [];
      element.images = [];
      element.retryButton = null;
      if (removedFocusedChild) focusState.activeElement = null;
      if (id === "deals-list") {
        for (const _match of value.matchAll(/<img src="[^"]*"/g)) {
          const imageListeners = {};
          element.images.push({
            hidden: false,
            addEventListener(event, listener) { imageListeners[event] = listener; },
            emit(event) { if (imageListeners[event]) imageListeners[event](); },
          });
        }
        for (const match of value.matchAll(/<article class="ticket" data-thread-id="([^"]+)"/g)) {
          const cardAttributes = { "data-thread-id": match[1].replace(/\0/g, "\uFFFD") };
          const card = {
            getAttribute: (name) => Object.prototype.hasOwnProperty.call(cardAttributes, name) ? cardAttributes[name] : null,
            setAttribute: (name, value) => { cardAttributes[name] = String(value); },
            querySelector: (selector) => selector === ".ticket-name" ? card.link : null,
          };
          card.link = {
            closest: (selector) => selector === ".ticket" ? card : null,
            focus: () => { focusState.activeElement = card.link; },
          };
          element.cards.push(card);
        }
      }
      if (id === "deals-list" && /class="retry-button"/.test(value)) {
        const retryListeners = {};
        const retryButton = {
          addEventListener: (event, listener) => {
            retryListeners[event] = listener;
          },
          emit: (event) => {
            if (event === "click") retryButton.focus();
            return retryListeners[event] && retryListeners[event]();
          },
          focus: () => {
            focusState.activeElement = retryButton;
          },
        };
        element.retryButton = retryButton;
      }
      if (id !== "pagination") return;

      const buttonPattern = /<button\s+([^>]*)>/g;
      let match;
      while ((match = buttonPattern.exec(value))) {
        const attributes = match[1];
        const pageMatch = attributes.match(/data-page="([^"]+)"/);
        const labelMatch = attributes.match(/aria-label="([^"]+)"/);
        if (!pageMatch) continue;
        const buttonListeners = {};
        const button = {
          dataset: { page: pageMatch[1] },
          disabled: /\bdisabled\b/.test(attributes),
          ariaLabel: labelMatch ? labelMatch[1] : null,
          ariaCurrent: /\baria-current="page"/.test(attributes) ? "page" : null,
          addEventListener: (event, listener) => {
            buttonListeners[event] = listener;
          },
          emit: (event) => {
            if (event === "click") button.focus();
            return buttonListeners[event] && buttonListeners[event]();
          },
          focus: () => {
            focusState.activeElement = button;
          },
          getAttribute: (name) => {
            if (name === "aria-label") return button.ariaLabel;
            if (name === "aria-current") return button.ariaCurrent;
            return null;
          },
        };
        element.buttons.push(button);
      }
    },
  });
  return element;
}

async function testFailedImagesPreserveDealCards() {
  const scrapedAt = new Date().toISOString();
  const postedAt = new Date(Date.now() - 60000).toISOString();
  const app = createBrowserApp([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 2)),
    jsonResponse({ scraped_at: scrapedAt, count: 2, deals: [
      browserDeal(1, postedAt, "warming", 1),
      browserDeal(2, postedAt, "hot", 2),
    ] }),
  ]);
  await flush();
  const list = app.elements["deals-list"];
  assert.strictEqual(list.images.length, 2);
  list.images[0].emit("error");
  assert.strictEqual(list.images[0].hidden, true, "a failed image must not display a broken-image icon");
  assert.strictEqual(list.images[1].hidden, false, "other images remain visible");
  assert.strictEqual(list.cards.length, 2, "image failure preserves all deal cards");
  app.elements.sort.emit("change");
  list.images[0].emit("error");
  assert.strictEqual(list.images[0].hidden, true, "rerendered cards also handle image errors");
}

async function testBackgroundRefreshFailureExplainsRetainedData() {
  const scrapedAt = new Date(Date.now() - 60000).toISOString();
  const item = browserDeal(1, scrapedAt, "hot", 2);
  const app = createBrowserApp([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, count: 1, deals: [item] }),
    jsonResponse({}, 503),
    jsonResponse({}, 503),
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
  ]);
  await flush();
  const announcements = [];
  Object.defineProperty(app.elements["refresh-status"], "textContent", {
    get: () => announcements[announcements.length - 1] || "",
    set: (value) => { announcements.push(value); },
  });
  const list = app.elements["deals-list"];
  list.cards[0].link.focus();
  const poll = app.intervalTimers.find(timer => timer.delay === 60000);
  const countdown = app.intervalTimers.find(timer => timer.delay === 1000);
  await poll.callback();
  assert.strictEqual(list.cards.length, 1);
  assert.strictEqual(app.document.activeElement, list.cards[0].link);
  assert.match(app.elements["next-refresh"].textContent, /refresh unavailable.*last count.*retrying/i);
  assert.deepStrictEqual(announcements, ["Refresh unavailable. Keeping the last count; retrying."]);
  countdown.callback();
  assert.match(app.elements["next-refresh"].textContent, /refresh unavailable/i, "countdown ticks retain the failure message");
  await poll.callback();
  assert.strictEqual(announcements.length, 1, "countdown ticks and repeated failures do not repeat announcements");
  await poll.callback();
  assert.doesNotMatch(app.elements["next-refresh"].textContent, /refresh unavailable/i);
  assert.match(app.elements["next-refresh"].textContent, /Next count in/);
  assert.strictEqual(list.cards.length, 1);
  assert.strictEqual(app.document.activeElement, list.cards[0].link);
  assert.deepStrictEqual(announcements, [
    "Refresh unavailable. Keeping the last count; retrying.", "Refresh is available again.",
  ]);
  assert.strictEqual(app.requests.calls.length, 5, "unchanged recovery needs no snapshot download");
}

function browserDeal(index, postedAt, velocityLabel, voteDelta) {
  return publishedDeal({
    thread_id: String(index),
    title: `Alpha deal ${index}`,
    store: "Example store",
    url: `https://example.test/deal/${index}`,
    image_url: "https://example.test/image.png",
    price: "$10",
    original_price: "$20",
    discount_percentage: 50,
    posted_time: postedAt,
    votes: 100 - index,
    vote_delta: voteDelta,
    velocity_label: velocityLabel,
    recent_velocity: ({ warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42 })[velocityLabel] || 0,
  });
}

function createBrowserApp(browserResponses, options = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
  const requests = queueFetch(browserResponses);
  const focusState = { activeElement: null };
  const elements = {
    search: browserElement("search", "", focusState),
    sort: browserElement("sort", "velocity", focusState),
    "posted-window": browserElement("posted-window", "12h", focusState),
    "deals-list": browserElement("deals-list", "", focusState),
    pagination: browserElement("pagination", "", focusState),
    "results-meta": browserElement("results-meta", "", focusState),
    "last-updated": browserElement("last-updated", "", focusState),
    "next-refresh": browserElement("next-refresh", "", focusState),
    "refresh-status": browserElement("refresh-status", "", focusState),
    ...Object.fromEntries(["velocity-warming", "velocity-hot", "velocity-surging", "velocity-blazing", "velocity-on-fire", "velocity-inferno", "velocity-save", "velocity-reset", "velocity-status", "velocity-settings-button", "notification-settings-button"].map((id) => [id, browserElement(id, "", focusState)])),
  };
  const intervalTimers = [];
  const document = {
    get activeElement() {
      return focusState.activeElement;
    },
    getElementById: (id) => elements[id],
    createElement: () => {
      const value = { innerHTML: "" };
      Object.defineProperty(value, "textContent", {
        set: (text) => {
          value.innerHTML = String(text)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
        },
      });
      return value;
    },
  };
  const requestTimers = options.requestTimers;
  elements["deals-list"].setAttribute("aria-busy", "true");
  elements["deals-list"].innerHTML = '<p class="ticket-state" role="status">Counting the latest tickets...</p>';
  const context = {
    AbortController,
    TextDecoder,
    TextEncoder,
    Blob,
    URL,
    console: { error: () => {} },
    Date: options.Date || Date,
    document,
    fetch: requests.fetchImpl,
    Intl,
    module: { exports: {} },
    setInterval: (callback, delay) => {
      const timer = { callback, delay };
      intervalTimers.push(timer);
      return timer;
    },
    clearInterval: () => {},
    setTimeout: requestTimers ? requestTimers.setTimeout : setTimeout,
    clearTimeout: requestTimers ? requestTimers.clearTimeout : clearTimeout,
    window: {
      DATA_CONFIG: config,
      localStorage: options.storage || { getItem: () => null, setItem() {} },
      addEventListener(event, callback) { this[event] = callback; },
      matchMedia: () => ({ matches: true }),
      scrollTo: () => {},
    },
  };

  vm.runInNewContext(source, context, { filename: "app.js" });
  return { document, elements, intervalTimers, requests, window: context.window };
}

async function testVelocitySettingsSaveReloadValidationAndCrossTab() {
  const scrapedAt = new Date().toISOString();
  const deal = browserDeal(1, scrapedAt, "hot", 3);
  const responses = () => [
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, count: 1, deals: [{ ...deal, velocity_label: "inferno" }] }),
  ];
  const stored = new Map();
  const storage = { getItem: key => stored.get(key) || null, setItem: (key, value) => stored.set(key, value) };
  const app = createBrowserApp(responses(), { storage });
  await flush();
  assert.match(app.elements["deals-list"].innerHTML, />HOT</, "rate overrides stale published heat");
  assert.equal(app.elements["velocity-warming"].value, "2", "settings use votes per 10 minutes");
  const fields = ["warming", "hot", "surging", "blazing", "on-fire", "inferno"];
  fields.forEach((tier, index) => { app.elements[`velocity-${tier}`].value = String((index + 1) / 2); });
  const snapshots = [];
  app.window.DealsVelocityApp.subscribeSnapshots(value => snapshots.push(value));
  app.elements["velocity-save"].emit("click");
  assert.match(app.elements["deals-list"].innerHTML, /INFERNO/);
  assert.equal(snapshots.length, 2, "features receive personalized heat immediately without a fetch");
  assert.equal(snapshots[1].version, snapshots[0].version, "a settings change retains publication identity");
  assert.equal(snapshots[1].deals[0].velocity_label, "inferno");
  assert.equal(snapshots[1].deals[0].recent_velocity, 18, "numeric velocity remains calculated from observations");
  assert.equal(app.window.DealsVelocityThresholds.get().inferno, 18, "internal settings remain per hour");
  assert.equal(app.requests.calls.length, 2, "changing thresholds needs no deal download");
  const before = stored.get("deal-velocity-thresholds-v1");
  app.elements["velocity-hot"].value = "0.5";
  app.elements["velocity-save"].emit("click");
  assert.equal(stored.get("deal-velocity-thresholds-v1"), before);
  assert.equal(app.document.activeElement, app.elements["velocity-hot"]);
  assert.match(app.elements["velocity-status"].textContent, /positive.*increase/);
  const reload = createBrowserApp(responses(), { storage });
  await flush();
  assert.match(reload.elements["deals-list"].innerHTML, /INFERNO/);
  assert.equal(reload.elements["velocity-hot"].value, "1");
  reload.elements["velocity-reset"].emit("click");
  assert.match(reload.elements["deals-list"].innerHTML, />HOT</);
  app.window.storage({ key: "deal-velocity-thresholds-v1" });
  assert.match(app.elements["deals-list"].innerHTML, />HOT</);
  assert.equal(app.elements["velocity-inferno"].value, "7");
  storage.setItem("deal-velocity-thresholds-v1", "malformed");
  const corrupt = createBrowserApp(responses(), { storage });
  await flush();
  assert.match(corrupt.elements["deals-list"].innerHTML, />HOT</, "corrupt optional settings cannot stop deals");
  const blocked = createBrowserApp(responses(), { storage: {
    getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); },
  } });
  await flush();
  blocked.elements["velocity-inferno"].value = "9";
  blocked.elements["velocity-save"].emit("click");
  assert.match(blocked.elements["velocity-status"].textContent, /could not be saved/);
  assert.match(blocked.elements["deals-list"].innerHTML, />HOT</);
}

async function testBrowserRefreshPreservesControlsAndPage() {
  const firstTime = new Date(Date.now() - 60 * 1000).toISOString();
  const secondTime = new Date(Date.parse(firstTime) + 10 * 60 * 1000).toISOString();
  const postedAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const firstDeals = Array.from({ length: 30 }, (_value, index) => (
    browserDeal(index + 1, postedAt, "warming", 1)
  ));
  const secondDeals = Array.from({ length: 26 }, (_value, index) => (
    browserDeal(
      index + 1,
      postedAt,
      index === 25 ? "inferno" : "warming",
      index === 25 ? 9 : 1,
    )
  ));
  const browserResponses = [
    jsonResponse(publication(
      BROWSER_VERSION_ONE,
      snapshotPath(BROWSER_VERSION_ONE),
      firstTime,
      firstDeals.length,
    )),
    jsonResponse({ scraped_at: firstTime, deals: firstDeals, count: firstDeals.length }),
    jsonResponse(publication(
      BROWSER_VERSION_TWO,
      snapshotPath(BROWSER_VERSION_TWO),
      secondTime,
      secondDeals.length,
    )),
    jsonResponse({ scraped_at: secondTime, deals: secondDeals, count: secondDeals.length }),
  ];
  const requestTimers = manualTimers();
  const { document, elements, intervalTimers, requests } = createBrowserApp(
    browserResponses,
    { requestTimers },
  );
  await flush();
  assert.strictEqual(requestTimers.activeCount(), 0, "initial success timers must be cleaned up");

  elements.search.value = "Alpha";
  elements.search.emit("input");
  elements["posted-window"].value = "24h";
  elements["posted-window"].emit("change");
  const pageTwo = elements.pagination.buttons.find((button) => button.dataset.page === "2");
  assert.ok(pageTwo, "the initial filtered result must have a second page");
  pageTwo.emit("click");
  assert.strictEqual(elements["results-meta"].textContent, "Showing 26-30 of 30 tickets");
  assert.strictEqual(
    elements["results-meta"].focusCount,
    1,
    "pagination should focus the results summary before scrolling to the new page",
  );
  assert.strictEqual(document.activeElement, elements["results-meta"]);

  const focusedBeforeRefresh = elements.pagination.buttons.find(
    (button) => button.ariaLabel === "Page 2",
  );
  assert.ok(focusedBeforeRefresh);
  focusedBeforeRefresh.focus();

  const pollTimer = intervalTimers.find((timer) => timer.delay === 60000);
  assert.ok(pollTimer, "the browser must poll the publication pointer every minute");
  await pollTimer.callback();
  assert.strictEqual(requestTimers.activeCount(), 0, "successful poll timers must be cleaned up");

  const focusedAfterRefresh = elements.pagination.buttons.find(
    (button) => button.ariaLabel === "Page 2",
  );
  assert.ok(focusedAfterRefresh);
  assert.notStrictEqual(focusedAfterRefresh, focusedBeforeRefresh);
  assert.strictEqual(
    document.activeElement,
    focusedAfterRefresh,
    "a background refresh should focus the equivalent rebuilt pagination control",
  );

  assert.strictEqual(elements.search.value, "Alpha");
  assert.strictEqual(elements.sort.value, "velocity");
  assert.strictEqual(elements["posted-window"].value, "24h");
  assert.strictEqual(
    elements["results-meta"].textContent,
    "Showing 26-26 of 26 tickets",
    "a refresh should retain page two while clamping it to the refreshed result set",
  );
  assert.ok(elements["deals-list"].innerHTML.includes("INFERNO"));
  assert.ok(elements["deals-list"].innerHTML.includes("+9 tallies since last count"));

  const renderedAfterRefresh = elements["deals-list"].innerHTML;
  browserResponses.push(jsonResponse({ error: "temporary outage" }, 503));
  await pollTimer.callback();
  assert.strictEqual(requestTimers.activeCount(), 0, "failed poll timers must be cleaned up");
  assert.strictEqual(
    elements["deals-list"].innerHTML,
    renderedAfterRefresh,
    "a silent pointer failure must retain the last valid cards",
  );

  browserResponses.push(new Promise(() => {}));
  const timedOutPoll = pollTimer.callback();
  assert.strictEqual(requestTimers.activeCount(), 1, "the pending poll must have one timeout");
  requestTimers.fireNext();
  assert.strictEqual(requestTimers.activeCount(), 0);
  await timedOutPoll;
  assert.strictEqual(requestTimers.activeCount(), 0, "timed-out poll timers must be cleaned up");
  assert.strictEqual(
    elements["deals-list"].innerHTML,
    renderedAfterRefresh,
    "a silent pointer timeout must retain the last valid cards",
  );

  const callsBeforeRetry = requests.calls.length;
  browserResponses.push(jsonResponse(publication(
    BROWSER_VERSION_TWO,
    snapshotPath(BROWSER_VERSION_TWO),
    secondTime,
    secondDeals.length,
  )));
  await pollTimer.callback();
  assert.strictEqual(requestTimers.activeCount(), 0, "retry poll timers must be cleaned up");
  assert.strictEqual(
    requests.calls.length,
    callsBeforeRetry + 1,
    "a silent timeout must release the request so the next poll can retry",
  );
}

async function testBrowserRefreshPreservesDealFocus() {
  const now = Date.now();
  const time = new Date(now).toISOString();
  const nextTime = new Date(now + 60000).toISOString();
  const departedTime = new Date(now + 120000).toISOString();
  const deal = browserDeal(1, new Date(now - 3600000).toISOString(), "hot", 2);
  const responses = [
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), time, 1)),
    jsonResponse({ scraped_at: time, count: 1, deals: [deal] }),
    jsonResponse(publication(VERSION_TWO, snapshotPath(VERSION_TWO), nextTime, 1)),
    jsonResponse({ scraped_at: nextTime, count: 1, deals: [deal] }),
    jsonResponse(publication(VERSION_THREE, snapshotPath(VERSION_THREE), departedTime, 0)),
    jsonResponse({ scraped_at: departedTime, count: 0, deals: [] }),
  ];
  const { elements, document, intervalTimers } = createBrowserApp(responses);
  await flush();
  const oldLink = elements["deals-list"].cards[0].link;
  oldLink.focus();
  const poll = intervalTimers.find((timer) => timer.delay === 60000);
  await poll.callback();
  const replacement = elements["deals-list"].cards[0].link;
  assert.notStrictEqual(replacement, oldLink);
  assert.strictEqual(document.activeElement, replacement, "refresh must preserve focus on the same deal");
  await poll.callback();
  assert.strictEqual(document.activeElement, elements["results-meta"], "a departed focused deal must move focus to the results summary");
}

async function testRenderedThreadIdentitySurvivesHtmlNormalization() {
  const now = Date.now();
  const time = new Date(now).toISOString();
  const ids = ["a\0b", "a\uFFFDb"];
  const deals = ids.map((threadId, index) => Object.assign(browserDeal(index + 1,
    new Date(now - 60000).toISOString(), "hot", index + 1), { thread_id: threadId, votes: index + 1 }));
  const { elements, document } = createBrowserApp([
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), time, deals.length)),
    jsonResponse({ scraped_at: time, count: deals.length, deals }),
  ]);
  await flush();
  const list = elements["deals-list"];
  assert.deepStrictEqual(list.cards.map((card) => card.getAttribute("data-thread-id")), ids,
    "distinct accepted IDs remain distinct even when the HTML parser replaces a null character");
  list.cards[0].link.focus();
  elements.sort.value = "votes";
  elements.sort.emit("change");
  assert.deepStrictEqual(list.cards.map((card) => card.getAttribute("data-thread-id")), ids.slice().reverse());
  assert.strictEqual(document.activeElement, list.cards[1].link,
    "sorting retains focus on the same deal rather than its replacement-character neighbor");
}

async function testInitialErrorRecoveryPreservesFocus() {
  const time = new Date(Date.now() - 60000).toISOString();
  const deal = browserDeal(1, new Date(Date.now() - 3600000).toISOString(), "hot", 2);
  for (const query of ["", "Alpha", "missing"]) {
    for (const recovery of ["silent-retry", "silent-search", "manual-retry"]) {
      const responses = [jsonResponse({ error: "temporary outage" }, 503)];
      if (recovery === "silent-retry") responses.push(jsonResponse({ error: "still unavailable" }, 503));
      responses.push(
        jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), time, 1)),
        jsonResponse({ scraped_at: time, count: 1, deals: [deal] }),
      );
      const { elements, document, intervalTimers } = createBrowserApp(responses);
      await flush();
      elements.search.value = query;
      elements.search.emit("input");
      const retry = elements["deals-list"].retryButton;
      assert.ok(retry, "an initial failure exposes Retry while search filters are active");
      const poll = intervalTimers.find((timer) => timer.delay === 60000);
      if (recovery === "silent-search") elements.search.focus();
      else retry.focus();
      if (recovery === "silent-retry") {
        await poll.callback();
        assert.strictEqual(document.activeElement, retry, "another failed poll preserves focused Retry");
        assert.strictEqual(elements["deals-list"].retryButton, retry);
      }
      if (recovery === "manual-retry") await retry.emit("click");
      else await poll.callback();
      const expectedFocus = recovery === "silent-retry"
        ? elements["results-meta"]
        : recovery === "silent-search" ? elements.search : elements["deals-list"];
      assert.strictEqual(document.activeElement, expectedFocus,
        `${recovery} recovery with query ${JSON.stringify(query)} preserves a visible focus destination`);
      assert.strictEqual(elements["deals-list"].retryButton, null);
      assert.strictEqual(elements["deals-list"].cards.length, query === "missing" ? 0 : 1);
    }
  }
}

async function testUnchangedPublicationAgesPostedWindow() {
  let now = Date.now();
  class TestDate extends Date { static now() { return now; } }
  const time = new Date(now).toISOString();
  const deal = browserDeal(1, new Date(now - 3 * 3600000 + 20000).toISOString(), "hot", 2);
  const pointer = publication(VERSION_ONE, snapshotPath(VERSION_ONE), time, 1);
  const { elements, intervalTimers, requests } = createBrowserApp([
    jsonResponse(pointer),
    jsonResponse({ scraped_at: time, count: 1, deals: [deal] }),
    jsonResponse(pointer),
  ], { Date: TestDate });
  await flush();
  elements["posted-window"].value = "3h";
  elements["posted-window"].emit("change");
  assert.strictEqual(elements["deals-list"].cards.length, 1);
  elements.search.focus();
  now += 60000;
  await intervalTimers.find((timer) => timer.delay === 60000).callback();
  assert.strictEqual(elements["deals-list"].cards.length, 0, "unchanged publications must still age the posted window");
  assert.strictEqual(requests.calls.length, 3, "aging must not download an unchanged snapshot");
}

async function testBrowserControlsPreserveInitialLoadStateUntilSnapshot() {
  const scrapedAt = new Date(Date.now() - 60 * 1000).toISOString();
  const postedAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const publicationResponse = deferred();
  const browserResponses = [
    publicationResponse.promise,
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    jsonResponse({
      scraped_at: scrapedAt,
      deals: [browserDeal(1, postedAt, "warming", 1)],
      count: 1,
    }),
  ];
  const { elements, requests } = createBrowserApp(browserResponses);

  const currentResultsView = () => ({
    meta: elements["results-meta"].textContent,
    html: elements["deals-list"].innerHTML,
    busy: elements["deals-list"].attributes["aria-busy"],
    retryButton: elements["deals-list"].retryButton,
  });
  const assertViewPreserved = (expectedView, controlName, loadState) => {
    assert.deepStrictEqual(
      currentResultsView(),
      expectedView,
      `${controlName} must preserve the ${loadState} view`,
    );
  };
  const loadingView = currentResultsView();

  elements.search.value = "laptop";
  elements.search.emit("input");
  assertViewPreserved(loadingView, "Search", "pending-load");
  elements.sort.value = "votes";
  elements.sort.emit("change");
  assertViewPreserved(loadingView, "Sort", "pending-load");
  elements["posted-window"].value = "24h";
  elements["posted-window"].emit("change");
  assertViewPreserved(loadingView, "Posted window", "pending-load");
  assert.strictEqual(requests.calls.length, 1, "controls must not start another initial request");

  publicationResponse.resolve(jsonResponse({ error: "temporary outage" }, 503));
  await flush();

  const errorView = currentResultsView();
  const retryButton = errorView.retryButton;
  assert.strictEqual(elements["results-meta"].textContent, "Counter unavailable");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "false");
  assert.ok(retryButton, "a failed initial load must expose Retry");

  elements.search.value = "Alpha";
  elements.search.emit("input");
  assertViewPreserved(errorView, "Search", "failed-load");
  elements.sort.value = "discount";
  elements.sort.emit("change");
  assertViewPreserved(errorView, "Sort", "failed-load");
  elements["posted-window"].value = "12h";
  elements["posted-window"].emit("change");
  assertViewPreserved(errorView, "Posted window", "failed-load");
  assert.strictEqual(requests.calls.length, 1, "controls must leave Retry as the recovery path");

  await retryButton.emit("click");
  assert.strictEqual(elements["results-meta"].textContent, "Showing 1-1 of 1 tickets");
  assert.ok(elements["deals-list"].innerHTML.includes("Alpha deal 1"));
  assert.strictEqual(elements["deals-list"].retryButton, null);

  elements.search.value = "missing";
  elements.search.emit("input");
  assert.strictEqual(
    elements["results-meta"].textContent,
    "No tickets match that search yet",
    "controls must render normally after a valid snapshot arrives",
  );
}

async function testBrowserTimeoutAndRetryPendingState() {
  const requestTimers = manualTimers();
  const retryResponse = deferred();
  const browserResponses = [new Promise(() => {}), retryResponse.promise];
  const { elements, requests } = createBrowserApp(browserResponses, { requestTimers });

  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "true");
  assert.strictEqual(
    elements["deals-list"].focusCount,
    0,
    "the automatic initial load must not steal focus",
  );
  assert.strictEqual(requestTimers.activeCount(), 1, "the pending initial load must have one timeout");
  requestTimers.fireNext();
  assert.strictEqual(requestTimers.activeCount(), 0);
  await flush();
  assert.strictEqual(requestTimers.activeCount(), 0, "initial timeout cleanup must complete");

  assert.strictEqual(elements["results-meta"].textContent, "Counter unavailable");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "false");
  assert.ok(elements["deals-list"].retryButton, "an initial timeout must expose Retry");
  assert.strictEqual(elements["deals-list"].focusCount, 0);

  const retryButton = elements["deals-list"].retryButton;
  const retryRequest = retryButton.emit("click");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "true");
  assert.ok(elements["deals-list"].innerHTML.includes("Counting the latest tickets"));
  assert.strictEqual(elements["deals-list"].retryButton, null, "Retry must not remain actionable while pending");
  assert.strictEqual(
    elements["deals-list"].focusCount,
    1,
    "Retry loading should move focus to the stable deals container",
  );
  assert.strictEqual(requests.calls.length, 2);
  assert.strictEqual(requestTimers.activeCount(), 1, "the pending Retry must have one timeout");

  retryResponse.resolve(jsonResponse({ error: "temporary outage" }, 503));
  await retryRequest;
  assert.strictEqual(requestTimers.activeCount(), 0, "failed Retry timers must be cleaned up");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "false");
  assert.ok(elements["deals-list"].retryButton, "the error action must return when Retry fails");
}

async function testBrowserSnapshotTimeoutShowsSafeError() {
  const scrapedAt = new Date(Date.now() - 60 * 1000).toISOString();
  const requestTimers = manualTimers();
  const browserResponses = [
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    new Promise(() => {}),
  ];
  const { elements, requests } = createBrowserApp(browserResponses, { requestTimers });

  await flush();
  assert.strictEqual(requests.calls.length, 2, "the initial load must reach the snapshot request");
  assert.strictEqual(requestTimers.activeCount(), 1, "only the pending snapshot timeout may remain active");
  requestTimers.fireNext();
  assert.strictEqual(requestTimers.activeCount(), 0);
  await flush();
  assert.strictEqual(requestTimers.activeCount(), 0, "snapshot timeout cleanup must complete");

  assert.strictEqual(elements["results-meta"].textContent, "Counter unavailable");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "false");
  assert.ok(elements["deals-list"].retryButton, "an initial snapshot timeout must expose Retry");
}

async function testBrowserMalformedSnapshotShowsSafeError() {
  const scrapedAt = new Date(Date.now() - 60 * 1000).toISOString();
  const browserResponses = [
    jsonResponse(publication(VERSION_ONE, snapshotPath(VERSION_ONE), scrapedAt, 1)),
    jsonResponse({ scraped_at: scrapedAt, deals: [null], count: 1 }),
  ];
  const { elements } = createBrowserApp(browserResponses);

  await flush();
  assert.strictEqual(elements["results-meta"].textContent, "Counter unavailable");
  assert.strictEqual(elements["deals-list"].attributes["aria-busy"], "false");
  assert.ok(elements["deals-list"].retryButton, "a malformed initial snapshot must fail safely");
}

function testValidationHelpers() {
  const htmlSource = fs.readFileSync(path.join(__dirname, "../src/index.html"), "utf8");
  assert.match(htmlSource, /id="results-meta"[^>]*tabindex="-1"/);
  assert.match(htmlSource, /id="deals-list"[^>]*tabindex="-1"/);
  assert.match(htmlSource, /id="refresh-status"[^>]*class="sr-only"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.deepStrictEqual(normalizeDataConfig(config), config);
  assert.throws(() => normalizeDataConfig({}), /not configured/);
  assert.throws(() => normalizePublication([]), /unavailable/);
  assert.throws(
    () => normalizePublication(publication(
      VERSION_ONE.toUpperCase(),
      snapshotPath(VERSION_ONE),
      "2026-07-18T18:00:00Z",
      0,
    )),
    /publication is invalid/,
  );
  assert.throws(
    () => normalizePublication(publication(
      VERSION_ONE,
      snapshotPath(VERSION_TWO),
      "2026-07-18T18:00:00Z",
      0,
    )),
    /publication is invalid/,
  );
  assert.throws(
    () => normalizePublication(publication(
      VERSION_ONE,
      `snapshots/${VERSION_ONE}.json`,
      "2026-07-18T18:00:00Z",
      0,
    )),
    /publication is invalid/,
  );
  assert.throws(
    () => normalizePublication(publication(
      VERSION_ONE,
      snapshotPath(VERSION_ONE),
      "2026-07-18T18:00:00Z",
      -1,
    )),
    /publication is invalid/,
  );
  const validPublication = normalizePublication(publication(
    VERSION_ONE,
    snapshotPath(VERSION_ONE),
    "2026-07-18T18:00:00Z",
    1,
  ));
  const validDeal = publishedDeal();
  assert.strictEqual(
    normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [validDeal], count: 1 },
      validPublication,
    ).deals[0],
    validDeal,
  );
  const additiveDeal = publishedDeal({ future_publisher_field: "safe to ignore" });
  assert.strictEqual(
    normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [additiveDeal], count: 1 },
      validPublication,
    ).deals[0],
    additiveDeal,
    "additive publisher fields must remain compatible with long-lived clients",
  );
  const missingTitle = publishedDeal();
  delete missingTitle.title;
  for (const invalidDeal of [
    null, "not-an-object", missingTitle, publishedDeal({ votes: "10" }),
    publishedDeal({ url: "javascript:alert(1)" }),
    publishedDeal({ url: "java\nscript:alert(1)" }),
    publishedDeal({ url: "data:text/html,unsafe" }),
    publishedDeal({ url: "https://" }),
    publishedDeal({ url: "https://example.test:not-a-port/deal" }),
    publishedDeal({ url: "https://example.test:99999/deal" }),
    publishedDeal({ url: "https://%zz/deal" }),
    publishedDeal({ url: "https://example.test/raw space" }),
    publishedDeal({ posted_time: "2026-02-30T12:00:00Z" }),
    publishedDeal({ posted_time: "2026-02-29T12:00:00Z" }),
    publishedDeal({ posted_time: "2026-04-31T12:00:00Z" }),
    publishedDeal({ posted_time: "2026-07-18T24:00:00Z" }),
    publishedDeal({ posted_time: "0000-01-01T00:00:00Z" }),
  ]) {
    assert.throws(
      () => normalizeSnapshot(
        { scraped_at: "2026-07-18T18:00:00Z", deals: [invalidDeal], count: 1 },
        validPublication,
      ),
      /invalid deal/,
    );
  }
  for (const postedTime of ["2024-02-29T12:00:00Z", "2026-07-18T12:00:00.123456789Z"]) {
    assert.doesNotThrow(() => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [publishedDeal({ posted_time: postedTime })], count: 1 },
      validPublication,
    ));
  }
  for (const url of [
    "https://slickdeals.net/f/example", "http://example.test/deal",
    "https://example.test:8443/deal", "https://example.test/encoded%20space",
    "https://b\u00fccher.example/deal", "https://fa\u00df.example/deal",
    "https://xn--fa-hia.example/deal", "https://[2001:db8::1]/deal",
  ]) {
    assert.doesNotThrow(() => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [publishedDeal({ url })], count: 1 },
      validPublication,
    ), url);
  }
  assert.throws(() => normalizeSnapshot(
    { scraped_at: "2026-02-30T12:00:00Z", deals: [validDeal], count: 1 },
    { scrapedAt: "2026-03-02T12:00:00Z", dealCount: 1 },
  ), /does not match/);
  assert.throws(
    () => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:01:00Z", deals: [], count: 0 },
      validPublication,
    ),
    /does not match/,
  );
  assert.throws(
    () => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [{}], count: 0 },
      validPublication,
    ),
    /does not match/,
  );
  assert.throws(
    () => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [{}], count: 2 },
      validPublication,
    ),
    /does not match/,
  );
  assert.throws(
    () => normalizeSnapshot(
      { scraped_at: "2026-07-18T18:00:00Z", deals: [{}], count: 1.5 },
      validPublication,
    ),
    /snapshot is invalid/,
  );
  assert.strictEqual(
    buildSnapshotUrl("https://storage.test/root/", "snapshots/a b.json"),
    "https://storage.test/root/snapshots/a%20b.json",
  );
  assert.throws(
    () => buildSnapshotUrl("https://storage.test/root", "../private/history.json"),
    /path is invalid/,
  );
}

async function main() {
  await testVelocitySettingsSaveReloadValidationAndCrossTab();
  await testSnapshotResponsePhysicalLimits();
  await testPublicationResponsePhysicalLimit();
  await testDeclaredOversizeAndCancellationFailures();
  await testTextResponseFallbackLimits();
  await testNativeResponseReaderFallbackLimits();
  await testNativeResponseReaderFallbackTimeoutPreservesSnapshot();
  await testStreamTimeoutCancelsWithoutAbortController();
  await testOversizedRefreshPreservesBrowserStateAndRetries();
  await testHttpFailureCancelsBodiesAndPreservesAcceptedDeals();
  testManualTimersRejectAmbiguousTimeouts();
  testExactSnapshotTimestampMatching();
  await testPublicationLifecycle();
  await testExactPublicationChronology();
  await testInvalidSnapshotRetriesSameVersion();
  await testRejectedSnapshotBypassesCachedBodyUntilRecovery();
  await testImpossiblePublicationDatesNeverFetchSnapshot();
  await testConcurrentLoadsShareRequest();
  await testPublicationTimeoutReleasesRequest();
  await testSnapshotTimeoutPreservesLastSnapshot();
  await testMalformedRefreshPreservesLastSnapshot();
  await testBrowserRefreshPreservesControlsAndPage();
  await testBrowserRefreshPreservesDealFocus();
  await testRenderedThreadIdentitySurvivesHtmlNormalization();
  await testInitialErrorRecoveryPreservesFocus();
  await testFailedImagesPreserveDealCards();
  await testBackgroundRefreshFailureExplainsRetainedData();
  await testUnchangedPublicationAgesPostedWindow();
  await testBrowserControlsPreserveInitialLoadStateUntilSnapshot();
  await testBrowserTimeoutAndRetryPendingState();
  await testBrowserSnapshotTimeoutShowsSafeError();
  await testBrowserMalformedSnapshotShowsSafeError();
  testValidationHelpers();
  testPublicationCalendarCompatibility();
  testSnapshotThreadIdCodePointBoundaries();
  console.log("app data loading tests passed");
}

const testWatchdog = setTimeout(() => {
  console.error(new Error("app data loading tests exceeded the 10-second watchdog"));
  process.exitCode = 1;
}, 10000);

main().then(
  () => clearTimeout(testWatchdog),
  (error) => {
    clearTimeout(testWatchdog);
    console.error(error);
    process.exitCode = 1;
  },
);
