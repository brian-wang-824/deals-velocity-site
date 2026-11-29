const assert = require("node:assert/strict");
const { DEFAULT_VELOCITY_THRESHOLDS: defaults, validateVelocityThresholds, velocityLabelForDeal, applyVelocityThresholds, hourlyThresholdFromInput } = require("../public/app.js");

assert.deepEqual(defaults, { warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42 });
const tiers = Object.keys(defaults);
tiers.forEach((tier, index) => {
  const rate = defaults[tier];
  assert.equal(velocityLabelForDeal({ recent_velocity: rate - 0.01 }), index ? tiers[index - 1] : null);
  assert.equal(velocityLabelForDeal({ recent_velocity: rate }), tier);
  assert.equal(velocityLabelForDeal({ recent_velocity: rate + 0.01 }), tier);
  assert.equal(velocityLabelForDeal({ recent_velocity: null, lifetime_velocity: rate }), tier);
});
for (const rate of [0, -1, null, undefined, NaN, Infinity, "42"]) {
  assert.equal(velocityLabelForDeal({ recent_velocity: rate }), null);
}
assert.equal(velocityLabelForDeal({ recent_velocity: 0, lifetime_velocity: 42 }), null);
assert.equal(velocityLabelForDeal({ recent_velocity: null, lifetime_velocity: null }), null);
for (const invalid of [null, [], {}, { ...defaults, warming: 0 }, { ...defaults, hot: 12 },
  { ...defaults, hot: -1 }, { ...defaults, hot: "18" }, { ...defaults, inferno: Infinity },
  { ...defaults, inferno: Number.MAX_SAFE_INTEGER + 1 }, { ...defaults, extra: 1 }]) {
  assert.throws(() => validateVelocityThresholds(invalid), TypeError);
}
const custom = validateVelocityThresholds({ warming: 3, hot: 6, surging: 9, blazing: 12, "on fire": 15, inferno: 18 });
const source = [{ thread_id: "1", recent_velocity: 18, velocity_label: "hot", votes: 20 }];
assert.equal(applyVelocityThresholds(source, custom)[0].velocity_label, "inferno");
assert.equal(source[0].velocity_label, "hot", "personal settings do not mutate the published data");
assert.equal(applyVelocityThresholds(source, custom)[0].votes, 20);
for (const [input, expected] of [["0.1", 0.6], ["2.3", 13.8], ["2", 12], ["0.01", 0.06], ["1e-7", 6e-7], ["1e12", 6e12]]) {
  assert.equal(hourlyThresholdFromInput(input), expected);
  assert.equal(velocityLabelForDeal({ recent_velocity: expected }, { ...defaults, warming: hourlyThresholdFromInput(input) }),
    expected < 18 ? "warming" : "inferno");
}
console.log("velocity threshold boundary tests passed");
