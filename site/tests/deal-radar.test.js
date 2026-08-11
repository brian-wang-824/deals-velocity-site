const assert = require("assert");
const fs = require("fs");
const path = require("path");

const browserRadar = require("../public/features/deal-radar.js");
const fixture = JSON.parse(fs.readFileSync(
  path.join(__dirname, "fixtures/deal-radar-parity.json"),
  "utf8",
));

const RULE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function localRule(overrides = {}) {
  return Object.assign({
    id: RULE_ID,
    name: "Laptop bargains",
    keywords: ["laptop", "thinkpad"],
    stores: ["Lenovo", "Best Buy"],
    excludeTerms: ["refurbished"],
    maxSimplePriceCents: 100000,
    minDiscountTenths: 200,
    minHeat: "hot",
    notifyAt: ["hot", "surging"],
  }, overrides);
}

function localEnvelope(rules = [localRule()], activeRuleId = RULE_ID) {
  return { schemaVersion: 1, activeRuleId, rules };
}

function storage(initial) {
  const values = new Map(initial || []);
  return {
    values,
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
  };
}

function denseRemoteEnvelope() {
  return {
    version: 1,
    rules: Array.from({ length: 5 }, (_, ruleIndex) => ({
      id: `${ruleIndex + 1}0000000-0000-4000-8000-000000000000`,
      keywords: Array.from({ length: 5 }, (_, termIndex) => `k${ruleIndex}${termIndex}`),
      stores: Array.from({ length: 5 }, (_, termIndex) => `s${ruleIndex}${termIndex}`),
      excludeTerms: Array.from({ length: 5 }, (_, termIndex) => `e${ruleIndex}${termIndex}`),
      maxSimplePriceCents: null,
      minDiscountTenths: null,
      notifyAt: ["hot"],
    })),
  };
}

function envelopeAtJsonbBytes(measure, target) {
  const envelope = denseRemoteEnvelope();
  const terms = [];
  envelope.rules.forEach((rule) => {
    [rule.keywords, rule.stores, rule.excludeTerms].forEach((list) => {
      list.forEach((_term, index) => terms.push({ list, index }));
    });
  });
  let measured = measure(envelope);
  for (let index = 0; index < terms.length && measured < target; index += 1) {
    while (Array.from(terms[index].list[terms[index].index]).length < 40 && measured + 4 <= target) {
      terms[index].list[terms[index].index] += "\uD83D\uDE00";
      measured = measure(envelope);
    }
  }
  for (let index = 0; index < terms.length && measured < target; index += 1) {
    while (Array.from(terms[index].list[terms[index].index]).length < 40 && measured < target) {
      terms[index].list[terms[index].index] += "x";
      measured = measure(envelope);
    }
  }
  assert.equal(measured, target, `could not construct a valid ${target}-byte Radar envelope`);
  return envelope;
}

(async function run() {
  const serverRadar = await import("../../supabase/functions/notifications/logic.mjs");

  const normalized = browserRadar.validateLocalEnvelope(localEnvelope());
  assert.deepEqual(normalized, localEnvelope());
  assert.notEqual(normalized, localEnvelope(), "validation returns a defensive JSON value");

  const remote = browserRadar.projectRemoteEnvelope(localEnvelope([
    localRule(),
    localRule({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      name: "Local-only",
      keywords: ["monitor"],
      stores: [],
      excludeTerms: [],
      maxSimplePriceCents: null,
      minDiscountTenths: null,
      minHeat: "warming",
      notifyAt: [],
    }),
  ], RULE_ID));
  assert.equal(remote.rules.length, 1, "only push-enabled rules leave the browser");
  assert.equal(Object.prototype.hasOwnProperty.call(remote.rules[0], "name"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(remote.rules[0], "minHeat"), false);
  assert.deepEqual(serverRadar.validateRemoteRadarEnvelope(remote), remote);

  assert.throws(
    () => browserRadar.validateLocalEnvelope(Object.assign(localEnvelope(), { future: true })),
    /Invalid Keep Tabs saved state/,
  );
  assert.throws(
    () => browserRadar.validateLocalEnvelope(localEnvelope([localRule({ name: " laptop " })])),
    /Rule name/,
  );
  assert.throws(
    () => browserRadar.validateLocalEnvelope(localEnvelope([localRule({ keywords: ["Laptop", " laptop "] })])),
    /Invalid rule terms/,
  );
  assert.throws(
    () => browserRadar.validateLocalEnvelope(localEnvelope(Array.from({ length: 6 }, (_, index) =>
      localRule({ id: `${index}0000000-0000-4000-8000-000000000000`, name: `Rule ${index}` })
    ), null)),
    /Invalid Keep Tabs saved state/,
  );
  assert.throws(
    () => browserRadar.validateLocalEnvelope(localEnvelope([localRule({
      keywords: [], stores: [], excludeTerms: [], maxSimplePriceCents: null, minDiscountTenths: null,
    })])),
    /criterion/,
  );
  assert.throws(
    () => browserRadar.validateRemoteEnvelope({ version: 1, rules: [Object.assign({}, remote.rules[0], { name: "private" })] }),
    /remote state|rule/i,
  );
  const duplicateRemoteRule = { version: 1, rules: [remote.rules[0], remote.rules[0]] };
  assert.throws(() => browserRadar.validateRemoteEnvelope(duplicateRemoteRule), /remote state|rule/i);
  assert.throws(() => serverRadar.validateRemoteRadarEnvelope(duplicateRemoteRule), /rule/i);

  for (const incompatible of ["nul\u0000term", "high\uD800", "low\uDC00"]) {
    const invalidTextEnvelope = { version: 1, rules: [Object.assign({}, remote.rules[0], { keywords: [incompatible] })] };
    assert.throws(() => browserRadar.validateRemoteEnvelope(invalidTextEnvelope), /rule/i);
    assert.throws(() => serverRadar.validateRemoteRadarEnvelope(invalidTextEnvelope), /rule/i);
  }
  const pairedTextEnvelope = {
    version: 1,
    rules: [Object.assign({}, remote.rules[0], { keywords: ["valid \uD83D\uDE00 pair"] })],
  };
  assert.deepEqual(browserRadar.validateRemoteEnvelope(pairedTextEnvelope), pairedTextEnvelope);
  assert.deepEqual(serverRadar.validateRemoteRadarEnvelope(pairedTextEnvelope), pairedTextEnvelope);

  for (const invalidShape of [
    { rules: [] },
    { version: 1 },
    { version: 1, rules: {} },
    { version: 1, rules: Array.from({ length: 6 }, (_, index) => Object.assign({}, remote.rules[0], {
      id: `${index + 1}0000000-0000-4000-8000-000000000000`,
    })) },
  ]) {
    assert.throws(() => browserRadar.validateRemoteEnvelope(invalidShape), /remote state|rule/i);
    assert.throws(() => serverRadar.validateRemoteRadarEnvelope(invalidShape), /envelope|rule/i);
  }

  const exactJsonbEnvelope = envelopeAtJsonbBytes(browserRadar.jsonbTextByteLength, 8192);
  assert.equal(serverRadar.jsonbTextByteLength(exactJsonbEnvelope), 8192);
  assert.deepEqual(browserRadar.validateRemoteEnvelope(exactJsonbEnvelope), exactJsonbEnvelope);
  assert.deepEqual(serverRadar.validateRemoteRadarEnvelope(exactJsonbEnvelope), exactJsonbEnvelope);
  const overJsonbEnvelope = JSON.parse(JSON.stringify(exactJsonbEnvelope));
  const expandableTerm = overJsonbEnvelope.rules.flatMap((rule) =>
    [rule.keywords, rule.stores, rule.excludeTerms]
  ).flat().find((term) => Array.from(term).length < 40);
  assert.ok(expandableTerm, "the boundary fixture retains one expandable term");
  outer: for (const boundaryRule of overJsonbEnvelope.rules) {
    for (const list of [boundaryRule.keywords, boundaryRule.stores, boundaryRule.excludeTerms]) {
      const index = list.findIndex((term) => term === expandableTerm);
      if (index !== -1) {
        list[index] += "x";
        break outer;
      }
    }
  }
  assert.equal(browserRadar.jsonbTextByteLength(overJsonbEnvelope), 8193);
  assert.equal(serverRadar.jsonbTextByteLength(overJsonbEnvelope), 8193);
  assert.throws(() => browserRadar.validateRemoteEnvelope(overJsonbEnvelope), /too large/i);
  assert.throws(() => serverRadar.validateRemoteRadarEnvelope(overJsonbEnvelope), /too large/i);

  fixture.priceCases.forEach(([input, expected]) => {
    assert.equal(browserRadar.parseSimplePriceCents(input), expected, `browser price parsing: ${input}`);
    assert.equal(serverRadar.parseSimplePriceCents(input), expected, `server price parsing: ${input}`);
  });

  const browserFixture = browserRadar.validateRemoteEnvelope(fixture.remoteEnvelope);
  const serverFixture = serverRadar.validateRemoteRadarEnvelope(fixture.remoteEnvelope);
  assert.deepEqual(serverFixture, browserFixture);
  fixture.matchCases.forEach((testCase) => {
    testCase.contentMatches.forEach((expected, index) => {
      assert.equal(
        browserRadar.matchesContent(browserFixture.rules[index], testCase.deal),
        expected,
        `browser content parity: ${testCase.name} rule ${index + 1}`,
      );
      assert.equal(
        serverRadar.remoteRuleMatchesDeal(serverFixture.rules[index], testCase.deal),
        expected,
        `server content parity: ${testCase.name} rule ${index + 1}`,
      );
      assert.equal(
        browserRadar.matchesNotification(browserFixture.rules[index], testCase.deal),
        testCase.notificationMatches[index],
        `browser notification parity: ${testCase.name} rule ${index + 1}`,
      );
    });
    assert.equal(
      serverRadar.matchingRadarRuleCount(testCase.deal, serverFixture),
      testCase.notificationMatches.filter(Boolean).length,
      `server notification count parity: ${testCase.name}`,
    );
  });

  assert.equal(
    browserRadar.matchesView(localRule({ minHeat: "hot" }), {
      title: "Laptop", store: "Lenovo", price: "$900", discount_percentage: 25, velocity_label: "warming",
    }),
    false,
    "saved views also require the configured minimum heat",
  );
  assert.equal(
    browserRadar.matchesView(localRule({ minHeat: "hot" }), {
      title: "Laptop", store: "Lenovo", price: "$900", discount_percentage: 25, velocity_label: "blazing",
    }),
    true,
  );

  const store = storage();
  const saved = browserRadar.writeLocalEnvelope(store, localEnvelope());
  assert.deepEqual(browserRadar.readLocalEnvelope(store), { envelope: saved, invalid: false });
  const priorRaw = store.getItem(browserRadar.STORAGE_KEY);
  store.setItem(browserRadar.STORAGE_KEY, "{broken");
  assert.deepEqual(browserRadar.readLocalEnvelope(store), {
    envelope: { schemaVersion: 1, activeRuleId: null, rules: [] },
    invalid: true,
  });
  assert.equal(store.getItem(browserRadar.STORAGE_KEY), "{broken", "corrupt state is not overwritten on read");
  store.setItem(browserRadar.STORAGE_KEY, priorRaw);

  let crud = localEnvelope([], null);
  crud = browserRadar.writeLocalEnvelope(store, { schemaVersion: 1, activeRuleId: null, rules: [localRule()] });
  crud = browserRadar.writeLocalEnvelope(store, {
    schemaVersion: 1,
    activeRuleId: RULE_ID,
    rules: [localRule({ name: "Edited laptop bargains" })],
  });
  assert.equal(crud.rules[0].name, "Edited laptop bargains");
  crud = browserRadar.writeLocalEnvelope(store, { schemaVersion: 1, activeRuleId: null, rules: [] });
  assert.equal(crud.rules.length, 0, "delete and active-view clear persist atomically");

  const source = fs.readFileSync(path.join(__dirname, "../public/features/deal-radar.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "../public/features/deal-radar.css"), "utf8");
  assert.equal(source.includes("?."), false, "feature entry avoids optional chaining for TV browsers");
  assert.equal(source.includes("??"), false, "feature entry avoids nullish coalescing for TV browsers");
  assert.equal(source.includes("innerHTML"), false, "rule content is rendered through textContent-owned nodes");
  assert.match(source, /aria-labelledby/);
  assert.match(source, /role", "alert/);
  assert.match(source, /"Keep Tabs"/);
  assert.match(source, /"Keep Tabs on Deals"/);
  assert.match(source, /"Ring the Deal Bell for matches"/);
  assert.match(source, /Deal Bell change pending/);
  assert.equal(source.includes("My Deal Radar"), false);
  assert.equal(source.includes("Clear Radar view"), false);
  assert.equal(source.includes("Radar alerts are synced"), false);
  assert.match(css, /@media \(max-width: 620px\)/);
  assert.match(css, /focus-visible/);
  assert.match(css, /prefers-reduced-motion/);

  console.log("deal radar tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
