const assert = require("assert");
const fs = require("fs");
const path = require("path");

const {
  renderDealCard,
  renderVoteMetric,
} = require("../public/app.js");

const deal = {
  discount_percentage: 70,
  image_url: "https://example.com/sleeve.jpg",
  original_price: "$40",
  posted_time: "2026-08-10T19:56:00Z",
  price: "$12",
  store: "Osprey",
  thread_id: "deal-2",
  title: '16\" or 14\" Osprey Arcane Laptop Sleeve',
  url: "https://example.com/deal-2",
  velocity_label: "hot",
  vote_delta: 2,
  votes: 27,
};

const tallyMarkup = `<span class="tally" aria-label="27 votes">
    <svg viewBox="0 0 20 14" aria-hidden="true">
      <g fill="none" stroke="currentColor" stroke-width="1.6">
        <line x1="2" y1="2" x2="2" y2="12" />
        <line x1="6" y1="2" x2="6" y2="12" />
        <line x1="10" y1="2" x2="10" y2="12" />
        <line x1="14" y1="2" x2="14" y2="12" />
        <line x1="1" y1="12" x2="15" y2="1" />
      </g>
    </svg>
    27
  </span>`;

assert.strictEqual(renderVoteMetric(deal), tallyMarkup, "the original tally icon and accessible vote count stay exact");

const card = renderDealCard(deal);
const copyStart = card.indexOf('<div class="ticket-ledger-copy">');
const titleStart = card.indexOf('class="ticket-name"');
const sourceStart = card.indexOf('class="ticket-source"');
const summaryStart = card.indexOf('<div class="ticket-ledger-summary">');
const priceStart = card.indexOf('class="ticket-price-row');
const tallyStart = card.indexOf('class="tally"');
const footStart = card.indexOf('<div class="ticket-foot">');
const rateStart = card.indexOf('<div class="ticket-rate-row">');

assert.ok(card.includes('<div class="ticket-ledger">'), "the body uses the split-ledger layout");
assert.ok(copyStart < titleStart && titleStart < sourceStart, "title and source remain grouped in reading order");
assert.ok(sourceStart < summaryStart, "the summary is the second ledger column");
assert.ok(summaryStart < priceStart && priceStart < tallyStart, "price and the unchanged tally form the summary column");
assert.ok(tallyStart < footStart && footStart < rateStart, "the delta footer follows the summary");
assert.strictEqual((card.match(/class="tally"/g) || []).length, 1, "the tally is rendered exactly once");
assert.strictEqual((card.match(/<line /g) || []).length, 5, "the five-stroke tally icon is unchanged");
assert.ok(card.includes('<span class="badge-heat badge-hot">HOT</span>'), "the existing heat stamp markup is preserved");
assert.strictEqual((card.match(/>HOT</g) || []).length, 1, "heat is not repeated beside the vote count");
assert.ok(card.includes('class="ticket-rate-value"'), "the latest change is the footer's primary annotation");
assert.ok(card.includes('class="ticket-rate-caption"'), "the count context stays attached to the latest change");
assert.ok(card.includes('<img src="https://example.com/sleeve.jpg" alt="" loading="lazy" />'),
  "available deal images retain their decorative lazy-loaded markup");

for (const discount of [0.1, 0.49, null, 0, -0.1]) {
  assert.doesNotMatch(renderDealCard({ ...deal, discount_percentage: discount }), /class="ticket-discount"/,
    "a discount that displays no positive whole percent does not create a zero-percent badge");
}
for (const [discount, label] of [[0.5, "-1%"], [70, "-70%"], [99.6, "-100%"]]) {
  assert.ok(renderDealCard({ ...deal, discount_percentage: discount }).includes(
    `<span class="ticket-discount">${label}</span>`,
  ), "positive rounded discounts retain the existing badge format");
}

for (const imageUrl of [null, undefined, "", "   "]) {
  const noImageCard = renderDealCard({ ...deal, image_url: imageUrl });
  assert.doesNotMatch(noImageCard, /<img\b/, "missing images do not create a broken image element");
  assert.match(noImageCard, /<div class="ticket-photo">\s*<\/div>/,
    "the existing image stage remains present to preserve card dimensions");
}

for (const title of ["", "   \t\n", "\u00a0"]) {
  const untitledCard = renderDealCard({ ...deal, title });
  assert.match(untitledCard, /class="ticket-name">\s*Untitled deal\s*<\/a>/,
    "blank deal titles leave a visible, named keyboard link");
}
const escapedTitleCard = renderDealCard({ ...deal, title: '  <Deals & "Offers">  ' });
const carriageReturnIdCard = renderDealCard({ ...deal, thread_id: "a\rb" });
assert.ok(carriageReturnIdCard.includes('data-thread-id="a&#13;b"'),
  "carriage returns must survive HTML parsing so DOM IDs match the published snapshot");
assert.ok(escapedTitleCard.includes('  &lt;Deals &amp; &quot;Offers&quot;&gt;  '),
  "nonblank titles preserve their original text and escaping");

const conditionedCard = renderDealCard({
  ...deal,
  original_price: null,
  price: "Extra 10% Off",
  title: "Prime Members: Extra 10% Off Select Items",
});
const conditionedTitleStart = conditionedCard.indexOf('class="ticket-name"');
const conditionStart = conditionedCard.indexOf('class="ticket-condition"');
const conditionedSourceStart = conditionedCard.indexOf('class="ticket-source"');
const conditionedSummaryStart = conditionedCard.indexOf('<div class="ticket-ledger-summary">');
assert.ok(
  conditionedTitleStart < conditionStart &&
    conditionStart < conditionedSourceStart &&
    conditionedSourceStart < conditionedSummaryStart,
  "deal conditions stay with descriptive copy instead of crowding the value column",
);
assert.doesNotMatch(
  conditionedCard.slice(conditionedSummaryStart, conditionedCard.indexOf('<div class="ticket-foot">')),
  /ticket-condition/,
  "the summary column contains only price and tally information",
);

const css = fs.readFileSync(path.resolve(__dirname, "../src/input.css"), "utf8");
assert.match(
  css,
  /\.ticket-photo\s*\{[^}]*aspect-ratio:\s*16\s*\/\s*9;/s,
  "the card image stage uses the compact 16:9 layout",
);
assert.match(
  css,
  /\.ticket-ledger-summary\s*\{[^}]*border-left:\s*1px\s+solid\s+var\(--paper-line\);/s,
  "the summary column has the subtle ledger rule",
);
assert.match(
  css,
  /\.ticket-foot\s*\{[^}]*margin-top:\s*auto;[^}]*border-top:/s,
  "the cohesive footer stays bottom aligned below the divider",
);
assert.match(
  css,
  /\.ticket-rate-row\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(5\.5rem,\s*max-content\)\s+minmax\(0,\s*1fr\);/s,
  "the delta and Momentum chart form one intentional two-column module",
);
assert.match(
  css,
  /\.ticket-rate-row\s*>\s*\.momentum-story\s*\{[^}]*width:\s*100%;/s,
  "the Momentum chart uses the footer space beside the delta",
);
assert.match(
  css,
  /\.ticket-tear\s*\{[^}]*height:\s*7px;[^}]*\/\s*8px\s+8px\s+repeat-x/s,
  "the single top ribbed edge is quieter than before",
);
assert.match(
  css,
  /\.badge-heat\s*\{[^}]*transform:\s*rotate\(4deg\);[^}]*border:\s*1\.5px\s+solid;/s,
  "the original stamp treatment remains intact",
);

const indexHtml = fs.readFileSync(path.resolve(__dirname, "../src/index.html"), "utf8");
assert.ok(indexHtml.includes("<h1>I'LL HAVE WHAT YOU'RE HAVING</h1>"), "the site title is unchanged");
assert.ok(
  indexHtml.includes("<p>The crowd already ordered. We're just counting tickets.</p>"),
  "the site tagline is unchanged",
);
assert.match(
  indexHtml,
  /<img src="\/assets\/logo-mark\.svg" alt="" width="28" height="43"\s*\/>/,
  "the original logo asset is unchanged",
);

console.log("deal card layout tests passed");
