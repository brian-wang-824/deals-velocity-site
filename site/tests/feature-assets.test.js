const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildFeatureAssets } = require("../scripts/copy-assets.js");

const EMPTY_MANIFEST = "window.DEALS_VELOCITY_FEATURES = Object.freeze([]);\n";

function writeFixture(root, relativePath, contents) {
  const target = path.join(root, "public", "features", relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function testFeatureSubtreeIsCopiedAndManifestIsProductionOnly() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-feature-assets-"));
  const dist = path.join(root, "dist");

  try {
    writeFixture(root, "zeta.js", "window.ZETA_LOADED = true;\n");
    writeFixture(root, "alpha.js", "window.ALPHA_LOADED = true;\n");
    writeFixture(root, "fixture.test.js", "throw new Error('must not load');\n");
    writeFixture(root, "alpha.js.map", "{}\n");
    writeFixture(root, "alpha.css", ".alpha { display: block; }\n");
    writeFixture(root, "assets/icon.svg", "<svg></svg>\n");
    writeFixture(root, "nested/nested.js", "window.NESTED_LOADED = true;\n");

    const entries = buildFeatureAssets(root, dist);

    assert.deepStrictEqual(entries, [
      "/features/alpha.js",
      "/features/zeta.js",
    ]);
    assert.strictEqual(
      fs.readFileSync(path.join(dist, "feature-manifest.js"), "utf8"),
      "window.DEALS_VELOCITY_FEATURES = Object.freeze([\"/features/alpha.js\",\"/features/zeta.js\"]);\n",
    );

    for (const relativePath of [
      "zeta.js",
      "alpha.js",
      "fixture.test.js",
      "alpha.js.map",
      "alpha.css",
      "assets/icon.svg",
      "nested/nested.js",
    ]) {
      assert.strictEqual(
        fs.readFileSync(path.join(dist, "features", relativePath), "utf8"),
        fs.readFileSync(path.join(root, "public", "features", relativePath), "utf8"),
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function testMissingAndNonProductionOnlyDirectoriesCreateEmptyManifest() {
  const missingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-feature-empty-"));
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deals-velocity-feature-filtered-"));

  try {
    const missingDist = path.join(missingRoot, "dist");
    assert.deepStrictEqual(buildFeatureAssets(missingRoot, missingDist), []);
    assert.strictEqual(
      fs.readFileSync(path.join(missingDist, "feature-manifest.js"), "utf8"),
      EMPTY_MANIFEST,
    );
    assert.strictEqual(fs.existsSync(path.join(missingDist, "features")), false);

    writeFixture(fixtureRoot, "only.test.js", "throw new Error('must not load');\n");
    writeFixture(fixtureRoot, "only.js.map", "{}\n");
    writeFixture(fixtureRoot, "feature.css", ".feature {}\n");

    const fixtureDist = path.join(fixtureRoot, "dist");
    assert.deepStrictEqual(buildFeatureAssets(fixtureRoot, fixtureDist), []);
    assert.strictEqual(
      fs.readFileSync(path.join(fixtureDist, "feature-manifest.js"), "utf8"),
      EMPTY_MANIFEST,
    );
    assert.strictEqual(fs.existsSync(path.join(fixtureDist, "features", "only.test.js")), true);
    assert.strictEqual(fs.existsSync(path.join(fixtureDist, "features", "only.js.map")), true);
    assert.strictEqual(fs.existsSync(path.join(fixtureDist, "features", "feature.css")), true);
  } finally {
    fs.rmSync(missingRoot, { recursive: true, force: true });
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

testFeatureSubtreeIsCopiedAndManifestIsProductionOnly();
testMissingAndNonProductionOnlyDirectoriesCreateEmptyManifest();
console.log("feature asset tests passed");
