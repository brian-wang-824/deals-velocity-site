import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  MAX_JSON_BYTES,
  MAX_STATE_SNAPSHOTS,
  PublicationValidationError,
  RETENTION_BATCH_SIZE,
  buildObjectPaths,
  canonicalJson,
  compactStateMatchesScrapedAt,
  expiredPublications,
  isIsoUtc,
  publicationMatches,
  resolveAdminKey,
  sha256Hex,
  utf8Bytes,
  validateCompactState,
  validatePublicationBody,
} from "./logic.mjs";

if (!globalThis.crypto) globalThis.crypto = webcrypto;

function deal(threadId, votes) {
  return {
    thread_id: threadId,
    title: `Deal ${threadId}`,
    url: `https://slickdeals.net/f/${threadId}`,
    store: "Example",
    price: "$10",
    original_price: null,
    discount_percentage: null,
    votes,
    comments: 2,
    views: 100,
    posted_label: "Today 12:00 PM",
    posted_time: "2026-07-18T12:00:00Z",
    posted_time_source: "card",
    found_by: null,
    is_new: false,
    image_url: null,
    recent_velocity: 12.5,
    lifetime_velocity: 8,
    vote_delta: 2,
    velocity_label: "hot",
  };
}

function validBody() {
  return {
    parent_version: null,
    snapshot: {
      scraped_at: "2026-07-18T12:13:16.858412Z",
      count: 2,
      deals: [deal("101", 12), deal("202", -1)],
    },
    state: {
      schema_version: 1,
      snapshots: [
        { scraped_at: "2026-07-18T12:03:16.000000Z", votes: { "101": 10 } },
        { scraped_at: "2026-07-18T12:13:16.858412Z", votes: { "101": 12, "202": -1 } },
      ],
    },
  };
}

function momentumStory(finalVotes) {
  return { sparkline_votes: Array(15).fill(null).concat(finalVotes) };
}

function validBodyWithMomentum() {
  const body = validBody();
  for (const item of body.snapshot.deals) item.momentum_story = momentumStory(item.votes);
  return body;
}

assert.equal(isIsoUtc("2026-07-18T12:13:16.858412Z"), true);
assert.equal(isIsoUtc("2026-07-18T12:13:16+00:00"), false);
assert.equal(isIsoUtc("not-a-date"), false);
for (const value of [
  "2026-02-29T12:00:00Z",
  "2026-02-30T12:00:00Z",
  "2026-04-31T12:00:00Z",
  "2026-07-18T24:00:00Z",
  "0000-01-01T00:00:00Z",
]) {
  assert.equal(isIsoUtc(value), false, `reject normalized or Python-incompatible date ${value}`);
  const invalidHistory = validBody().state;
  invalidHistory.snapshots[0].scraped_at = value;
  assert.throws(() => validateCompactState(invalidHistory), PublicationValidationError);
}
assert.equal(isIsoUtc("2024-02-29T12:00:00.123456789Z"), true);
assert.equal(isIsoUtc("0001-01-01T00:00:00Z"), true);

for (const url of [
  "javascript:alert(1)",
  "data:text/html,test",
  "java\nscript:alert(1)",
  "https://example.test/\npath",
  "https://example.test/raw space",
  "https://",
  "/f/123",
]) {
  const unsafeUrl = validBody();
  unsafeUrl.snapshot.deals[0].url = url;
  assert.throws(() => validatePublicationBody(unsafeUrl), PublicationValidationError, `reject ${url}`);
}
for (const url of ["https://slickdeals.net/f/123", "http://example.test/f/123"]) {
  const safeUrl = validBody();
  safeUrl.snapshot.deals[0].url = url;
  assert.equal(validatePublicationBody(safeUrl).snapshot.deals[0].url, url);
}

const validated = validatePublicationBody(validBody());
assert.equal(validated.parentVersion, null);
assert.equal(validated.snapshot.count, 2);
assert.equal(validated.state.snapshots.length, 2);

const preciseHistory = validBody().state;
preciseHistory.snapshots[0].scraped_at = "2026-07-18T12:13:16.123001Z";
preciseHistory.snapshots[1].scraped_at = "2026-07-18T12:13:16.123999Z";
assert.equal(validateCompactState(preciseHistory), preciseHistory);
preciseHistory.snapshots.reverse();
assert.throws(() => validateCompactState(preciseHistory), /strictly chronological/);
preciseHistory.snapshots[1].scraped_at = "2026-07-18T12:13:16.123999000Z";
assert.throws(() => validateCompactState(preciseHistory), /strictly chronological/);

for (const threadId of ["a".repeat(128), "😀".repeat(65), "😀".repeat(128), "a".repeat(64) + "😀".repeat(64)]) {
  const body = validBody();
  body.snapshot.deals[0].thread_id = threadId;
  const latestVotes = body.state.snapshots[body.state.snapshots.length - 1].votes;
  delete latestVotes["101"];
  latestVotes[threadId] = body.snapshot.deals[0].votes;
  assert.equal(validateCompactState(body.state), body.state, "state IDs count Unicode code points");
  assert.equal(validatePublicationBody(body).snapshot.deals[0].thread_id, threadId);
}

for (const threadId of ["", "a".repeat(129), "😀".repeat(129), "a".repeat(65) + "😀".repeat(64)]) {
  const invalidState = validBody().state;
  invalidState.snapshots[0].votes = { [threadId]: 1 };
  assert.throws(() => validateCompactState(invalidState), /thread IDs must be non-empty strings/);
  const invalidSnapshot = validBody();
  invalidSnapshot.snapshot.deals[0].thread_id = threadId;
  assert.throws(() => validatePublicationBody(invalidSnapshot), /thread_id must be a non-empty string/);
}

const validatedMomentum = validatePublicationBody(validBodyWithMomentum());
assert.equal(validatedMomentum.snapshot.deals[0].momentum_story.sparkline_votes.length, 16);
assert.equal(validatedMomentum.snapshot.deals[1].momentum_story.sparkline_votes[15], -1);

const malformedMomentumCases = [
  ["wrong object type", (body) => { body.snapshot.deals[0].momentum_story = []; }],
  ["extra inner key", (body) => { body.snapshot.deals[0].momentum_story.debug = true; }],
  ["missing sparkline_votes", (body) => { delete body.snapshot.deals[0].momentum_story.sparkline_votes; }],
  ["wrong series type", (body) => { body.snapshot.deals[0].momentum_story.sparkline_votes = {}; }],
  ["short series", (body) => { body.snapshot.deals[0].momentum_story.sparkline_votes.pop(); }],
  ["noninteger entry", (body) => { body.snapshot.deals[0].momentum_story.sparkline_votes[0] = 1.5; }],
  ["unsafe entry", (body) => {
    body.snapshot.deals[0].momentum_story.sparkline_votes[0] = Number.MAX_SAFE_INTEGER + 1;
  }],
  ["wrong final vote", (body) => { body.snapshot.deals[0].momentum_story.sparkline_votes[15] = 999; }],
];
for (const [name, mutate] of malformedMomentumCases) {
  const body = validBodyWithMomentum();
  mutate(body);
  assert.throws(
    () => validatePublicationBody(body),
    PublicationValidationError,
    `Momentum validation must reject ${name}`,
  );
}

const extraMomentumDealField = validBodyWithMomentum();
extraMomentumDealField.snapshot.deals[0].unrelated = true;
assert.throws(
  () => validatePublicationBody(extraMomentumDealField),
  /unexpected or missing fields/,
);

const maximumMomentumBody = validBody();
maximumMomentumBody.snapshot.scraped_at = "2026-07-18T13:00:00Z";
maximumMomentumBody.snapshot.deals = Array.from({ length: 1000 }, (_value, index) => {
  const item = deal(String(index + 1), Number.MAX_SAFE_INTEGER);
  item.momentum_story = {
    sparkline_votes: Array.from({ length: 16 }, (_entry, bucket) => (
      bucket % 4 === 0 ? null : Number.MAX_SAFE_INTEGER - bucket
    )),
  };
  item.momentum_story.sparkline_votes[15] = item.votes;
  return item;
});
maximumMomentumBody.snapshot.count = maximumMomentumBody.snapshot.deals.length;
const maximumVotes = Object.fromEntries(
  maximumMomentumBody.snapshot.deals.map((item) => [item.thread_id, item.votes]),
);
maximumMomentumBody.state = {
  schema_version: 1,
  snapshots: Array.from({ length: MAX_STATE_SNAPSHOTS }, (_value, index) => ({
    scraped_at: index === MAX_STATE_SNAPSHOTS - 1
      ? maximumMomentumBody.snapshot.scraped_at
      : new Date(
        Date.parse(maximumMomentumBody.snapshot.scraped_at)
          - (MAX_STATE_SNAPSHOTS - index - 1) * 10 * 60 * 1000,
      ).toISOString(),
    votes: maximumVotes,
  })),
};
validatePublicationBody(maximumMomentumBody);
const maximumSnapshotBytes = utf8Bytes(canonicalJson(maximumMomentumBody.snapshot)).byteLength;
const maximumStateBytes = utf8Bytes(canonicalJson(maximumMomentumBody.state)).byteLength;
assert.ok(maximumSnapshotBytes < MAX_JSON_BYTES);
assert.ok(maximumStateBytes < MAX_JSON_BYTES);
assert.ok(maximumSnapshotBytes + maximumStateBytes < 3 * 1024 * 1024);
console.log(
  `Momentum maximum fixture: snapshot=${maximumSnapshotBytes} bytes, state=${maximumStateBytes} bytes`,
);

const duplicate = validBody();
duplicate.snapshot.deals[1].thread_id = "101";
assert.throws(() => validatePublicationBody(duplicate), PublicationValidationError);

const countMismatch = validBody();
countMismatch.snapshot.count = 1;
assert.throws(() => validatePublicationBody(countMismatch), /snapshot.count must equal/);

const extraBodyField = validBody();
extraBodyField.debug = true;
assert.throws(() => validatePublicationBody(extraBodyField), /request body has unexpected or missing fields/);

const invalidParent = validBody();
invalidParent.parent_version = "not-a-hash";
assert.throws(() => validatePublicationBody(invalidParent), /parent_version must be null or/);

for (const parent of [["a".repeat(64)], [["a".repeat(64)]], { value: "a".repeat(64) }]) {
  const invalidParentType = validBody();
  invalidParentType.parent_version = parent;
  assert.throws(() => validatePublicationBody(invalidParentType), /parent_version must be null or/);
}

const childPublication = validBody();
childPublication.parent_version = "a".repeat(64);
assert.equal(validatePublicationBody(childPublication).parentVersion, "a".repeat(64));

const extraSnapshotField = validBody();
extraSnapshotField.snapshot.schema_version = 1;
assert.throws(() => validatePublicationBody(extraSnapshotField), /snapshot has unexpected or missing fields/);

const missingDisplayField = validBody();
delete missingDisplayField.snapshot.deals[0].title;
assert.throws(() => validatePublicationBody(missingDisplayField), /unexpected or missing fields/);

const invalidDisplayType = validBody();
invalidDisplayType.snapshot.deals[0].posted_time = "yesterday";
assert.throws(() => validatePublicationBody(invalidDisplayType), /posted_time must be/);

const invalidVelocityLabel = validBody();
invalidVelocityLabel.snapshot.deals[0].velocity_label = "melting";
assert.throws(() => validatePublicationBody(invalidVelocityLabel), /velocity_label is invalid/);

const extraStateRootField = validBody();
extraStateRootField.state.current = 1;
assert.throws(() => validatePublicationBody(extraStateRootField), /state has unexpected or missing fields/);

const extraStateField = validBody();
extraStateField.state.snapshots[0].titles = {};
assert.throws(() => validatePublicationBody(extraStateField), /unexpected or missing fields/);

const latestVotesMismatch = validBody();
latestVotesMismatch.state.snapshots[1].votes["101"] = 11;
assert.throws(() => validatePublicationBody(latestVotesMismatch), /vote count does not match/);

const outOfOrder = validBody().state;
outOfOrder.snapshots.reverse();
assert.throws(() => validateCompactState(outOfOrder), /strictly chronological/);

const tooMuchState = validBody().state;
tooMuchState.snapshots = Array.from({ length: MAX_STATE_SNAPSHOTS + 1 }, (_, index) => ({
  scraped_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  votes: {},
}));
assert.throws(() => validateCompactState(tooMuchState), /cannot exceed/);

assert.equal(
  canonicalJson({ z: 1, nested: { b: 2, a: 1 }, a: [{ d: 4, c: 3 }] }),
  '{"a":[{"c":3,"d":4}],"nested":{"a":1,"b":2},"z":1}',
);

const snapshotHash = await sha256Hex(utf8Bytes(canonicalJson(validBody().snapshot)));
const stateHash = await sha256Hex(utf8Bytes(canonicalJson(validBody().state)));
assert.match(snapshotHash, /^[0-9a-f]{64}$/);
assert.match(stateHash, /^[0-9a-f]{64}$/);
const paths = buildObjectPaths(validBody().snapshot.scraped_at, snapshotHash, stateHash);
assert.equal(paths.snapshotPath, `v1/2026/07/18/${snapshotHash}.json`);
assert.equal(paths.statePath, `v1/2026/07/18/${stateHash}.json.gz`);

const metadata = {
  version: snapshotHash,
  parentVersion: null,
  scrapedAt: "2026-07-18T12:13:16.858412Z",
  snapshotPath: paths.snapshotPath,
  statePath: paths.statePath,
  snapshotSha256: snapshotHash,
  stateSha256: stateHash,
  dealCount: 2,
};
assert.equal(publicationMatches({
  version: snapshotHash,
  parent_version: null,
  scraped_at: "2026-07-18T12:13:16.858412+00:00",
  snapshot_path: paths.snapshotPath,
  state_path: paths.statePath,
  snapshot_sha256: snapshotHash,
  state_sha256: stateHash,
  deal_count: 2,
}, metadata), true);
assert.equal(publicationMatches({
  version: snapshotHash,
  parent_version: "b".repeat(64),
  scraped_at: "2026-07-18T12:13:16.858412+00:00",
  snapshot_path: paths.snapshotPath,
  state_path: paths.statePath,
  snapshot_sha256: snapshotHash,
  state_sha256: stateHash,
  deal_count: 2,
}, metadata), false);
assert.equal(publicationMatches({ ...metadata, scraped_at: metadata.scrapedAt }, metadata), false);

const matchingRow = {
  version: snapshotHash,
  parent_version: null,
  scraped_at: metadata.scrapedAt,
  snapshot_path: paths.snapshotPath,
  state_path: paths.statePath,
  snapshot_sha256: snapshotHash,
  state_sha256: stateHash,
  deal_count: 2,
};
for (const timestamp of ["2026-07-18T12:13:16.858412000Z", "2026-07-18T06:13:16.858412-06:00", "2026-07-18T17:43:16.858412+05:30"]) {
  assert.equal(publicationMatches({ ...matchingRow, scraped_at: timestamp }, metadata), true);
  assert.equal(compactStateMatchesScrapedAt(validBody().state, timestamp), true);
}
for (const timestamp of ["2026-07-18T12:13:16.858413Z", "2026-07-18T12:13:16.858411999Z", "2026-02-30T12:13:16.858412Z", "0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"]) {
  assert.equal(publicationMatches({ ...matchingRow, scraped_at: timestamp }, metadata), false);
  assert.equal(compactStateMatchesScrapedAt(validBody().state, timestamp), false);
}

const publications = Array.from({ length: 52 }, (_, index) => ({
  version: String(index),
  scraped_at: new Date(Date.UTC(2026, 6, 18, 0, index)).toISOString(),
})).reverse();
assert.deepEqual(expiredPublications(publications).map((row) => row.version), ["3", "2", "1", "0"]);
assert.deepEqual(
  expiredPublications(publications).slice(0, RETENTION_BATCH_SIZE).map((row) => row.version),
  ["3", "2", "1"],
);
assert.deepEqual(expiredPublications(null), []);
assert.deepEqual(expiredPublications([
  { version: "older", scraped_at: "2026-07-18T12:13:16.123001Z" },
  { version: "newer", scraped_at: "2026-07-18T06:13:16.123999-06:00" },
  { version: "middle", scraped_at: "2026-07-18T12:13:16.123500Z" },
], 1).map((row) => row.version), ["middle", "older"]);

assert.equal(compactStateMatchesScrapedAt(validBody().state, "2026-07-18T12:13:16.858412+00:00"), true);
assert.equal(compactStateMatchesScrapedAt(validBody().state, "2026-07-18T12:03:16Z"), false);

assert.equal(resolveAdminKey((name) => ({
  SUPABASE_SERVICE_ROLE_KEY: " legacy-key ",
  SUPABASE_SECRET_KEYS: '{"default":"new-key"}',
})[name]), "legacy-key");
assert.equal(resolveAdminKey((name) => ({
  SUPABASE_SECRET_KEYS: '{"default":"new-key"}',
})[name]), "new-key");
assert.throws(() => resolveAdminKey(() => ""), /requires SUPABASE_SERVICE_ROLE_KEY/);
assert.throws(
  () => resolveAdminKey((name) => name === "SUPABASE_SECRET_KEYS" ? "not-json" : ""),
  /must be valid JSON/,
);

console.log("deal-data logic tests passed");
