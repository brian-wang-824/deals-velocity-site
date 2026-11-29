export const ALLOWED_THRESHOLDS = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];

export const DEFAULT_VELOCITY_THRESHOLDS = Object.freeze({
  warming: 12, hot: 18, surging: 24, blazing: 30, "on fire": 36, inferno: 42,
});

export function validateVelocityThresholds(value) {
  if (!isPlainObject(value) || Object.keys(value).length !== ALLOWED_THRESHOLDS.length) {
    throw Object.assign(new TypeError("Invalid velocity thresholds."), { code: "invalid_velocity_thresholds" });
  }
  const result = {};
  let previous = 0;
  for (const label of ALLOWED_THRESHOLDS) {
    const threshold = value[label];
    if (!Object.prototype.hasOwnProperty.call(value, label) || typeof threshold !== "number" ||
        !Number.isFinite(threshold) || threshold <= previous || threshold > Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new TypeError("Invalid velocity thresholds."), { code: "invalid_velocity_thresholds" });
    }
    result[label] = threshold;
    previous = threshold;
  }
  return result;
}

export function velocityObservation(deal) {
  const hasMetrics = Object.prototype.hasOwnProperty.call(deal, "recent_velocity") ||
    Object.prototype.hasOwnProperty.call(deal, "lifetime_velocity");
  const recent = deal.recent_velocity;
  const lifetime = deal.lifetime_velocity;
  return {
    has_velocity_metrics: hasMetrics,
    effective_velocity: typeof recent === "number" && Number.isFinite(recent) ? recent
      : typeof lifetime === "number" && Number.isFinite(lifetime) ? lifetime : null,
  };
}

function heatForVelocity(velocity, thresholds) {
  if (velocity === null) return "";
  for (let index = ALLOWED_THRESHOLDS.length - 1; index >= 0; index -= 1) {
    const label = ALLOWED_THRESHOLDS[index];
    if (velocity >= thresholds[label]) return label;
  }
  return "";
}

export const MAX_RADAR_ENVELOPE_BYTES = 8 * 1024;
export const MAX_SUBSCRIBE_REQUEST_BYTES = 32 * 1024;
// The Python dispatcher ASCII-escapes Unicode, which can triple a valid
// 2 MiB UTF-8 publication snapshot on the wire.
export const MAX_PROCESS_REQUEST_BYTES = 6 * 1024 * 1024;
export const MAX_PUSH_PAYLOAD_BYTES = 3500;

// A public enrollment endpoint must not become an arbitrary outbound HTTP
// client. Provider ownership also prevents private-address DNS rebinding.
const PUSH_PROVIDER_HOSTS = new Set([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
]);

function decodedPushKey(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  try {
    const decoded = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return decoded.length === length ? decoded : null;
  } catch (_error) {
    return null;
  }
}

export function validPushSubscription(subscription) {
  const expirationTime = subscription?.expirationTime;
  if (expirationTime !== undefined && expirationTime !== null &&
      (!Number.isSafeInteger(expirationTime) || expirationTime < 0)) return false;
  const endpoint = subscription?.endpoint;
  if (typeof endpoint !== "string" || endpoint.length > 4096 || /[\u0000-\u0020\u007f\\]/.test(endpoint)) return false;
  let url;
  try { url = new URL(endpoint); } catch (_error) { return false; }
  if (url.protocol !== "https:" || url.port && url.port !== "443" || url.username || url.password || url.hash) return false;
  // web-push uses Node's legacy URL parser. In particular, an encoded hostname
  // accepted by WHATWG URL can become an empty transport hostname (localhost).
  const authority = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:\/|\?|$)/i.exec(endpoint);
  if (!authority || authority[1].toLowerCase() !== url.hostname) return false;
  if (!PUSH_PROVIDER_HOSTS.has(url.hostname) &&
      !/^(?:[a-z0-9-]+\.)+(?:notify\.windows\.com|push\.apple\.com)$/.test(url.hostname)) return false;
  const publicKey = decodedPushKey(subscription?.keys?.p256dh, 65);
  return Boolean(publicKey && publicKey.charCodeAt(0) === 4 && decodedPushKey(subscription?.keys?.auth, 16));
}

export const PUSH_DELIVERY_OPTIONS = Object.freeze({
  // Request enough retention for an overnight Android Doze interval without
  // allowing time-sensitive deal notifications to arrive more than a day late.
  TTL: 24 * 60 * 60,
  // These alerts always produce a user-visible notification, so ask the push
  // service to attempt immediate delivery instead of batching for power savings.
  urgency: "high",
});

export const DELIVERY_STATUS = Object.freeze({
  PENDING: "pending",
  PROCESSING: "processing",
  ACCEPTED: "accepted",
  DELIVERED: "delivered",
  FAILED_TRANSIENT: "failed_transient",
  FAILED_PERMANENT: "failed_permanent",
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIMPLE_PRICE_PATTERN = /^\s*\$(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{2})?\s*$/;
const REMOTE_RULE_KEYS = [
  "excludeTerms",
  "id",
  "keywords",
  "maxSimplePriceCents",
  "minDiscountTenths",
  "notifyAt",
  "stores",
];

export function acceptedDeliveryValues(acceptedAt) {
  return {
    status: DELIVERY_STATUS.ACCEPTED,
    accepted_at: acceptedAt,
    error_message: null,
  };
}

export function assertDeliveryStatusPersisted(result) {
  if (result?.error) {
    const message = result.error.message || String(result.error);
    throw new Error(`Could not persist notification delivery status: ${message}`);
  }
  if (!result?.data) {
    throw new Error("Could not persist notification delivery status: no matching delivery row.");
  }
  return result.data;
}

export function normalizeThresholds(value) {
  if (!Array.isArray(value)) return [];
  return ALLOWED_THRESHOLDS.filter((item) => value.includes(item));
}

export function utf8ByteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}

export function isJsonbCompatibleText(value) {
  if (typeof value !== "string") return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) return false;
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      index += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

function postgresCompatibleText(value) {
  // Unicode mode leaves valid astral pairs intact while matching lone surrogates.
  return typeof value === "string" ? value.replace(/\u0000|[\uD800-\uDFFF]/gu, "\uFFFD") : value;
}

function jsonbSeparatorWhitespace(value) {
  if (Array.isArray(value)) {
    return Math.max(value.length - 1, 0) + value.reduce(
      (total, item) => total + jsonbSeparatorWhitespace(item),
      0,
    );
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    return keys.length + Math.max(keys.length - 1, 0) + keys.reduce(
      (total, key) => total + jsonbSeparatorWhitespace(value[key]),
      0,
    );
  }
  return 0;
}

// PostgreSQL jsonb text adds one space after each structural colon and comma.
// Preflighting that canonical form keeps the database's 8 KiB CHECK from
// accepting fewer bytes than the browser and Edge validators.
export function jsonbTextByteLength(value) {
  return utf8ByteLength(JSON.stringify(value)) + jsonbSeparatorWhitespace(value);
}

export function normalizeRadarText(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/gu, " ").normalize("NFKC").toLowerCase();
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, expected) {
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length) return false;
  return expected.every((key, index) => actual[index] === key);
}

function validTermList(value) {
  if (!Array.isArray(value) || value.length > 5) return false;
  const seen = new Set();
  for (const term of value) {
    if (!isJsonbCompatibleText(term) || term !== term.trim()) return false;
    const characters = Array.from(term);
    const normalized = normalizeRadarText(term);
    if (!normalized || characters.length > 40 || seen.has(normalized)) return false;
    seen.add(normalized);
  }
  return true;
}

function validCanonicalNotifyAt(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > ALLOWED_THRESHOLDS.length) return false;
  const normalized = normalizeThresholds(value);
  return normalized.length === value.length && normalized.every((item, index) => item === value[index]);
}

function validNullableInteger(value, minimum, maximum) {
  return value === null || (Number.isInteger(value) && value >= minimum && value <= maximum);
}

function validRemoteRule(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, REMOTE_RULE_KEYS)) return false;
  if (typeof value.id !== "string" || !UUID_PATTERN.test(value.id)) return false;
  if (!validTermList(value.keywords) || !validTermList(value.stores) || !validTermList(value.excludeTerms)) {
    return false;
  }
  if (value.keywords.length + value.stores.length + value.excludeTerms.length > 15) return false;
  if (!validNullableInteger(value.maxSimplePriceCents, 0, 100000000)) return false;
  if (!validNullableInteger(value.minDiscountTenths, 1, 1000)) return false;
  if (!validCanonicalNotifyAt(value.notifyAt)) return false;
  return Boolean(
    value.keywords.length || value.stores.length || value.excludeTerms.length ||
    value.maxSimplePriceCents !== null || value.minDiscountTenths !== null
  );
}

export function validateRemoteRadarEnvelope(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, ["rules", "version"])) {
    throw new TypeError("Invalid Keep Tabs envelope.");
  }
  if (value.version !== 1 || !Array.isArray(value.rules) || value.rules.length > 5) {
    throw new TypeError("Invalid Keep Tabs envelope.");
  }
  const ruleIds = new Set();
  for (const rule of value.rules) {
    if (!validRemoteRule(rule) || ruleIds.has(rule.id)) {
      throw new TypeError("Invalid Keep Tabs rule.");
    }
    ruleIds.add(rule.id);
  }
  if (jsonbTextByteLength(value) > MAX_RADAR_ENVELOPE_BYTES) {
    const error = new RangeError("Keep Tabs envelope is too large.");
    error.code = "radar_rules_too_large";
    throw error;
  }
  return JSON.parse(JSON.stringify(value));
}

export function parseSimplePriceCents(value) {
  if (typeof value !== "string" || !SIMPLE_PRICE_PATTERN.test(value)) return null;
  const numeric = Number(value.trim().slice(1).replace(/,/g, ""));
  if (!Number.isFinite(numeric)) return null;
  const cents = Math.round(numeric * 100);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

function prepareRadarRule(rule) {
  return {
    keywords: rule.keywords.map(normalizeRadarText),
    stores: rule.stores.map(normalizeRadarText),
    excludeTerms: rule.excludeTerms.map(normalizeRadarText),
    maxSimplePriceCents: rule.maxSimplePriceCents,
    minDiscountTenths: rule.minDiscountTenths,
    notifyAt: rule.notifyAt,
  };
}

function prepareRadarDeal(deal, needsPrice) {
  return {
    title: normalizeRadarText(deal?.title),
    store: normalizeRadarText(deal?.store),
    price: needsPrice ? parseSimplePriceCents(deal?.price) : null,
    discount: deal?.discount_percentage,
  };
}

function preparedRuleMatchesDeal(rule, deal) {
  if (rule.keywords.length && !rule.keywords.some((term) => deal.title.includes(term))) return false;
  if (rule.stores.length && !rule.stores.includes(deal.store)) return false;
  if (rule.excludeTerms.some((term) => deal.title.includes(term) || deal.store.includes(term))) return false;
  if (rule.maxSimplePriceCents !== null) {
    if (deal.price === null || deal.price > rule.maxSimplePriceCents) return false;
  }
  if (rule.minDiscountTenths !== null) {
    const discount = deal.discount;
    if (typeof discount !== "number" || !Number.isFinite(discount) ||
        Math.round(discount * 10) < rule.minDiscountTenths) return false;
  }
  return true;
}

export function remoteRuleMatchesDeal(rule, deal) {
  return preparedRuleMatchesDeal(prepareRadarRule(rule), prepareRadarDeal(deal, rule.maxSimplePriceCents !== null));
}

export function matchingRadarRuleCount(deal, remoteEnvelope) {
  if (!remoteEnvelope || !Array.isArray(remoteEnvelope.rules)) return 0;
  const currentHeat = String(deal?.velocity_label || "");
  let count = 0;
  for (const rule of remoteEnvelope.rules) {
    if (rule.notifyAt.includes(currentHeat) && remoteRuleMatchesDeal(rule, deal)) count += 1;
  }
  return Math.min(count, 5);
}

export function enteredHigherHeat(previousLabel, currentLabel) {
  const currentRank = ALLOWED_THRESHOLDS.indexOf(currentLabel);
  if (currentRank === -1) return false;
  if (typeof previousLabel !== "string") return true;
  if (previousLabel === currentLabel) return false;
  const previousRank = ALLOWED_THRESHOLDS.indexOf(previousLabel);
  return currentRank > previousRank;
}

function notificationBody(deal) {
  const details = [deal.store, deal.price].filter(Boolean).join(" \u00b7 ");
  return details || "Tap to view this deal.";
}

function sourceMetadata(source, matchedRuleCount) {
  const safeSource = ["threshold", "radar", "both"].includes(source) ? source : "threshold";
  const safeCount = Number.isInteger(matchedRuleCount)
    ? Math.min(Math.max(matchedRuleCount, 0), 5) : 0;
  return { source: safeSource, matched_rule_count: safeCount };
}

export function payloadByteLength(payload) {
  return utf8ByteLength(JSON.stringify(payload));
}

function boundedHeatLabel(deal) {
  const heat = String(deal?.velocity_label || "");
  return ALLOWED_THRESHOLDS.includes(heat) ? heat : "deal";
}

export function notificationPayload(deal, metadata = {}) {
  const heat = boundedHeatLabel(deal);
  const source = sourceMetadata(metadata.source, metadata.matched_rule_count);
  const defaultIcon = "/icons/app-icon-192.png";
  const normal = {
    title: postgresCompatibleText(`${heat.toUpperCase()}: ${deal?.title || "Order Up!"}`),
    body: postgresCompatibleText(notificationBody(deal || {})),
    url: postgresCompatibleText(deal?.url || "/"),
    tag: postgresCompatibleText(`${String(deal?.thread_id || "deal")}:${heat}`),
    icon: postgresCompatibleText(deal?.image_url || defaultIcon),
    ...source,
  };
  if (payloadByteLength(normal) <= MAX_PUSH_PAYLOAD_BYTES) return normal;

  // Optional image metadata should not displace the deal text or destination.
  const normalWithoutImage = { ...normal, icon: defaultIcon };
  if (normal.icon !== defaultIcon && payloadByteLength(normalWithoutImage) <= MAX_PUSH_PAYLOAD_BYTES) {
    return normalWithoutImage;
  }

  const genericBody = source.source === "threshold"
    ? "Tap to view this deal." : "Keep Tabs found a match.";
  const generic = {
    ...normal,
    title: `${heat.toUpperCase()}: Order Up!`,
    body: genericBody,
  };
  if (payloadByteLength(generic) <= MAX_PUSH_PAYLOAD_BYTES) return generic;

  const genericWithoutImage = { ...generic, icon: defaultIcon };
  if (generic.icon !== defaultIcon && payloadByteLength(genericWithoutImage) <= MAX_PUSH_PAYLOAD_BYTES) {
    return genericWithoutImage;
  }

  const bounded = {
    ...generic,
    url: "/",
    icon: defaultIcon,
    tag: `deal-alert:${heat}`,
  };
  if (payloadByteLength(bounded) <= MAX_PUSH_PAYLOAD_BYTES) return bounded;
  throw new RangeError("Notification payload exceeds the delivery limit.");
}

export function deliveriesForTransitions(transitions, subscriptions, priorByThread = null) {
  if (!transitions.length) return [];
  // Preparation is local to this call because callers may mutate their inputs between observations.
  const preparedSubscriptions = subscriptions.map((subscription) => ({
    subscription,
    velocityThresholds: validateVelocityThresholds(subscription.velocity_thresholds || DEFAULT_VELOCITY_THRESHOLDS),
    rules: subscription.radar_rules && Array.isArray(subscription.radar_rules.rules)
      ? subscription.radar_rules.rules.map(prepareRadarRule) : [],
  }));
  const needsPrice = preparedSubscriptions.some((entry) => entry.rules.some((rule) => rule.maxSimplePriceCents !== null));
  const deliveries = [];
  for (const deal of transitions) {
    const threadId = String(deal.thread_id);
    const observation = velocityObservation(deal);
    const prior = priorByThread && priorByThread.get(threadId);
    let preparedDeal = null;
    const payloads = new Map();
    for (const { subscription, rules, velocityThresholds } of preparedSubscriptions) {
      const velocityLabel = observation.has_velocity_metrics
        ? heatForVelocity(observation.effective_velocity, velocityThresholds) : String(deal.velocity_label || "");
      if (priorByThread) {
        // Migrated legacy rows have no numeric comparison for custom settings.
        // Seed the first real metric observation rather than inventing a crossing.
        if (observation.has_velocity_metrics && prior && !prior.has_velocity_metrics &&
            subscription.velocity_thresholds) continue;
        const priorLabel = observation.has_velocity_metrics && prior?.has_velocity_metrics
          ? heatForVelocity(prior.effective_velocity, velocityThresholds) : prior?.velocity_label;
        if (!enteredHigherHeat(priorLabel, velocityLabel)) continue;
      }
      const broadMatch = Array.isArray(subscription.thresholds) &&
        subscription.thresholds.includes(velocityLabel);
      let radarCount = 0;
      for (const rule of rules) {
        if (!rule.notifyAt.includes(velocityLabel)) continue;
        if (!preparedDeal) preparedDeal = prepareRadarDeal(deal, needsPrice);
        if (preparedRuleMatchesDeal(rule, preparedDeal)) radarCount += 1;
      }
      radarCount = Math.min(radarCount, 5);
      if (!broadMatch && !radarCount) continue;
      const source = broadMatch && radarCount ? "both" : radarCount ? "radar" : "threshold";
      const payloadKey = `${source}:${radarCount}`;
      const personalizedPayloadKey = `${velocityLabel}:${payloadKey}`;
      if (!payloads.has(personalizedPayloadKey)) {
        payloads.set(personalizedPayloadKey, notificationPayload({ ...deal, velocity_label: velocityLabel },
          { source, matched_rule_count: radarCount }));
      }
      deliveries.push({
        subscription_id: subscription.id,
        thread_id: threadId,
        velocity_label: velocityLabel,
        payload: { ...payloads.get(personalizedPayloadKey) },
        status: "pending",
        attempts: 0,
      });
    }
  }
  return deliveries;
}

export function classifyPushError(error) {
  const statusCode = Number(error?.statusCode || 0);
  if (statusCode === 404 || statusCode === 410) {
    return {
      status: DELIVERY_STATUS.FAILED_PERMANENT,
      errorMessage: "endpoint_invalid",
      deleteSubscription: true,
      retry: false,
    };
  }
  if (statusCode === 413) {
    return {
      status: DELIVERY_STATUS.FAILED_PERMANENT,
      errorMessage: "payload_too_large",
      deleteSubscription: false,
      retry: false,
    };
  }
  // Omit a surrogate pair split by the code-unit cap after making diagnostics database-safe.
  return {
    status: DELIVERY_STATUS.FAILED_TRANSIENT,
    errorMessage: postgresCompatibleText(String(error?.message || error)).slice(0, 1000).replace(/[\uD800-\uDBFF]$/, ""),
    deleteSubscription: false,
    retry: true,
  };
}

export async function readBoundedJsonRequest(request, maximumBytes = MAX_SUBSCRIBE_REQUEST_BYTES) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > maximumBytes) {
    return { ok: false, status: 413, code: "request_too_large" };
  }
  if (!request.body) return { ok: false, status: 400, code: "invalid_json" };
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximumBytes) {
        try {
          reader.cancel().catch(() => {});
        } catch (_error) {
          // Best-effort cancellation must not delay the size rejection.
        }
        return { ok: false, status: 413, code: "request_too_large" };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch (_error) {
    return { ok: false, status: 400, code: "invalid_json" };
  } finally {
    reader.releaseLock();
  }
}

function timestampForOrdering(value) {
  if (typeof value !== "string") return null;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!parts || value.startsWith("0000-")) return null;
  const calendarTime = Date.parse(`${parts[1]}Z`);
  if (!Number.isFinite(calendarTime) || new Date(calendarTime).toISOString().slice(0, 19) !== parts[1]) return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  const utcYear = new Date(milliseconds).getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) return null;
  // Python and PostgreSQL preserve fractional precision beyond Date's milliseconds.
  return { milliseconds, remainder: parts[2] ? parts[2].padEnd(9, "0").slice(3, 9) : "000000" };
}

const CONSUMED_NOTIFICATION_TEXT_FIELDS = ["thread_id", "velocity_label", "title", "store", "price", "url", "image_url"];

export function validNotificationSnapshot(snapshot) {
  return isPlainObject(snapshot) && timestampForOrdering(snapshot.scraped_at) !== null &&
    Array.isArray(snapshot.deals) && snapshot.deals.every((deal) => isPlainObject(deal) &&
      CONSUMED_NOTIFICATION_TEXT_FIELDS.every((field) => deal[field] === null || typeof deal[field] !== "object") &&
      ["recent_velocity", "lifetime_velocity"].every((field) => deal[field] === undefined || deal[field] === null ||
        typeof deal[field] === "number" && Number.isFinite(deal[field])) &&
      (typeof deal.velocity_label !== "string" || isJsonbCompatibleText(deal.velocity_label)));
}

export async function processNotificationSnapshot(snapshot, dependencies) {
  const currentDeals = snapshot.deals.filter((deal) => {
    const threadId = String(deal.thread_id || "");
    // Omit identities that cannot be persisted losslessly, preserving the public ID contract.
    return threadId && isJsonbCompatibleText(threadId);
  });
  let queued = 0;

  if (currentDeals.length) {
    const threadIds = currentDeals.map((deal) => String(deal.thread_id));
    const priorRows = await dependencies.loadHeatState(threadIds);
    const priorByThread = new Map(priorRows.map((row) => [row.thread_id, row]));
    const snapshotTime = timestampForOrdering(snapshot.scraped_at);
    const freshDeals = currentDeals.filter((deal) => {
      const priorTime = timestampForOrdering(priorByThread.get(String(deal.thread_id))?.observed_at);
      return !priorTime || snapshotTime && (snapshotTime.milliseconds > priorTime.milliseconds ||
        snapshotTime.milliseconds === priorTime.milliseconds && snapshotTime.remainder > priorTime.remainder);
    });
    // Numeric thresholds belong to each installation, so even an unchanged
    // published label can cross a recipient's chosen heat boundary.
    const subscriptions = freshDeals.length ? await dependencies.loadActiveSubscriptions() : [];
    const deliveries = deliveriesForTransitions(freshDeals, subscriptions, priorByThread);

    if (deliveries.length) {
      await dependencies.enqueueDeliveries(deliveries);
      queued = deliveries.length;
    }
    if (freshDeals.length) await dependencies.advanceHeatState(freshDeals, snapshot.scraped_at);
  }

  let sent = 0;
  let failed = 0;
  const deliveryErrors = [];
  const claimedDeliveries = await dependencies.claimDeliveries();
  for (const delivery of claimedDeliveries) {
    try {
      if (await dependencies.sendDelivery(delivery)) sent += 1;
      else failed += 1;
    } catch (error) {
      failed += 1;
      deliveryErrors.push(error);
    }
  }
  if (deliveryErrors.length) {
    throw new AggregateError(
      deliveryErrors,
      `${deliveryErrors.length} notification delivery error(s) occurred while draining the queue.`,
    );
  }
  return { queued, sent, failed };
}
