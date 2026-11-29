(function bootstrapSinceYouWereAway(root, factory) {
  "use strict";

  var feature = factory();
  if (typeof module === "object" && module.exports) module.exports = feature;
  if (root && root.document) feature.install(root);
})(typeof window !== "undefined" ? window : null, function createSinceYouWereAwayFeature() {
  "use strict";

  var DATABASE_NAME = "deals-velocity-since-away-v1";
  var DATABASE_VERSION = 1;
  var STORE_NAME = "baselines";
  var BASELINE_KEY = "current";
  var BASELINE_SCHEMA = 1;
  var BASELINE_MAX_DEALS = 1000;
  var BASELINE_MAX_ID_CODE_POINTS = 128;
  var BASELINE_MAX_BYTES = 256 * 1024;
  var BASELINE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
  var OWNER_ID = "since-away";
  var VERSION_PATTERN = /^[0-9a-f]{64}$/;
  var UTC_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
  var HEAT_LABELS = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];
  var HEAT_RANK = Object.create(null);

  HEAT_LABELS.forEach(function assignHeatRank(label, index) {
    HEAT_RANK[label] = index;
  });

  function isPlainObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function parseUtcTimestamp(value) {
    if (typeof value !== "string") return null;
    var match = value.match(UTC_TIMESTAMP_PATTERN);
    if (!match) return null;
    var year = Number(match[1]);
    var month = Number(match[2]);
    var day = Number(match[3]);
    var hour = Number(match[4]);
    var minute = Number(match[5]);
    var second = Number(match[6]);
    if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
    var monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    var leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    if (leapYear) monthLengths[1] = 29;
    if (day < 1 || day > monthLengths[month - 1] || !Number.isFinite(Date.parse(value))) return null;
    var fraction = (match[7] || "") + "000000000";
    var wholeSecond = match[1] + "-" + match[2] + "-" + match[3] + "T" +
      match[4] + ":" + match[5] + ":" + match[6] + "Z";
    return {
      comparisonKey: match[1] + match[2] + match[3] + match[4] + match[5] + match[6] + fraction.slice(0, 9),
      fractionNanoseconds: fraction.slice(0, 9),
      wholeSecondMilliseconds: Date.parse(wholeSecond),
    };
  }

  function isValidUtcTimestamp(value) {
    return parseUtcTimestamp(value) !== null;
  }

  function utcComparisonKey(value) {
    var parsed = parseUtcTimestamp(value);
    return parsed ? parsed.comparisonKey : null;
  }

  function utcEpochNanoseconds(value) {
    var parsed = parseUtcTimestamp(value);
    if (!parsed || typeof BigInt !== "function") {
      throw new TypeError("Since Away requires exact UTC timestamp arithmetic.");
    }
    return BigInt(parsed.wholeSecondMilliseconds) * BigInt(1000000) +
      BigInt(parsed.fractionNanoseconds);
  }

  function unicodeLength(value) {
    return Array.from(value).length;
  }

  function utf8Length(value) {
    var text = String(value);
    var bytes = 0;
    for (var index = 0; index < text.length; index += 1) {
      var code = text.charCodeAt(index);
      if (code <= 0x7f) {
        bytes += 1;
      } else if (code <= 0x7ff) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
        var next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function serializedSize(value) {
    var serialized;
    try {
      serialized = JSON.stringify(value);
    } catch (_error) {
      return Number.POSITIVE_INFINITY;
    }
    return typeof serialized === "string" ? utf8Length(serialized) : Number.POSITIVE_INFINITY;
  }

  function hasExactKeys(value, expected) {
    var actual = Object.keys(value).sort();
    var sortedExpected = expected.slice().sort();
    if (actual.length !== sortedExpected.length) return false;
    for (var index = 0; index < actual.length; index += 1) {
      if (actual[index] !== sortedExpected[index]) return false;
    }
    return true;
  }

  function isValidHeat(value) {
    return value === null || Object.prototype.hasOwnProperty.call(HEAT_RANK, value);
  }

  function isValidThreadId(value) {
    return typeof value === "string" && value.length > 0 && unicodeLength(value) <= BASELINE_MAX_ID_CODE_POINTS;
  }

  function validHeatThresholds(value) {
    if (!Array.isArray(value) || value.length !== HEAT_LABELS.length) return false;
    var previous = 0;
    return value.every(function (threshold) {
      var valid = typeof threshold === "number" && Number.isFinite(threshold) &&
        threshold > previous && threshold <= Number.MAX_SAFE_INTEGER;
      previous = threshold;
      return valid;
    });
  }

  function validateBaselineRecord(value) {
    if (!isPlainObject(value)) return null;
    var keys = ["schema", "publication", "scrapedAt", "acknowledgedAt", "deals"];
    var hasHeatThresholds = Object.prototype.hasOwnProperty.call(value, "heatThresholds");
    if (hasHeatThresholds) keys.push("heatThresholds");
    if (!hasExactKeys(value, keys) || hasHeatThresholds && !validHeatThresholds(value.heatThresholds)) return null;
    if (value.schema !== BASELINE_SCHEMA) return null;
    if (typeof value.publication !== "string" || !VERSION_PATTERN.test(value.publication)) return null;
    if (!isValidUtcTimestamp(value.scrapedAt) || !isValidUtcTimestamp(value.acknowledgedAt)) return null;
    if (!Array.isArray(value.deals) || value.deals.length > BASELINE_MAX_DEALS) return null;
    if (serializedSize(value) > BASELINE_MAX_BYTES) return null;

    var seen = new Set();
    var normalizedDeals = [];
    for (var index = 0; index < value.deals.length; index += 1) {
      var tuple = value.deals[index];
      if (!Array.isArray(tuple) || tuple.length !== 3) return null;
      var threadId = tuple[0];
      var votes = tuple[1];
      var heat = tuple[2];
      if (!isValidThreadId(threadId) || seen.has(threadId)) return null;
      if (!Number.isSafeInteger(votes) || !isValidHeat(heat)) return null;
      seen.add(threadId);
      normalizedDeals.push([threadId, votes, heat]);
    }

    var normalized = {
      schema: BASELINE_SCHEMA,
      publication: value.publication,
      scrapedAt: value.scrapedAt,
      acknowledgedAt: value.acknowledgedAt,
      deals: normalizedDeals,
    };
    if (hasHeatThresholds) normalized.heatThresholds = value.heatThresholds.slice();
    return normalized;
  }

  function compactSnapshot(snapshot, acknowledgedAtMs) {
    if (!isPlainObject(snapshot)) throw new TypeError("The Since Away snapshot is invalid.");
    if (typeof snapshot.version !== "string" || !VERSION_PATTERN.test(snapshot.version)) {
      throw new TypeError("The Since Away publication is invalid.");
    }
    if (!isValidUtcTimestamp(snapshot.scrapedAt)) {
      throw new TypeError("The Since Away snapshot timestamp is invalid.");
    }
    if (!Array.isArray(snapshot.deals) || snapshot.deals.length > BASELINE_MAX_DEALS) {
      throw new RangeError("The Since Away snapshot exceeds the deal limit.");
    }
    if (!Number.isFinite(acknowledgedAtMs)) {
      throw new TypeError("The Since Away acknowledgement time is invalid.");
    }

    var acknowledgedAt = new Date(acknowledgedAtMs).toISOString();
    var seen = new Set();
    var deals = snapshot.deals.map(function compactDeal(deal) {
      if (!isPlainObject(deal) || !isValidThreadId(deal.thread_id) || seen.has(deal.thread_id)) {
        throw new TypeError("The Since Away snapshot contains an invalid deal ID.");
      }
      if (!Number.isSafeInteger(deal.votes) || !isValidHeat(deal.velocity_label)) {
        throw new TypeError("The Since Away snapshot contains invalid compact fields.");
      }
      seen.add(deal.thread_id);
      return [deal.thread_id, deal.votes, deal.velocity_label];
    });
    var record = {
      schema: BASELINE_SCHEMA,
      publication: snapshot.version,
      scrapedAt: snapshot.scrapedAt,
      acknowledgedAt: acknowledgedAt,
      deals: deals,
    };
    if (Object.prototype.hasOwnProperty.call(snapshot, "heatThresholds")) {
      if (!validHeatThresholds(snapshot.heatThresholds)) throw new TypeError("The Since Away heat settings are invalid.");
      record.heatThresholds = snapshot.heatThresholds.slice();
    }
    if (serializedSize(record) > BASELINE_MAX_BYTES) {
      throw new RangeError("The Since Away baseline exceeds the byte limit.");
    }
    return record;
  }

  function decideBaselineMutation(storedValue, incomingValue, acknowledgedAtMs) {
    var incoming = validateBaselineRecord(incomingValue);
    if (!incoming) throw new TypeError("The incoming Since Away baseline is invalid.");
    if (!Number.isFinite(acknowledgedAtMs)) throw new TypeError("The Since Away comparison time is invalid.");

    var prior = validateBaselineRecord(storedValue);
    if (!prior) return { kind: "seed", write: true, prior: null };
    var incomingTime = utcComparisonKey(incoming.scrapedAt);
    var priorTime = utcComparisonKey(prior.scrapedAt);
    if (incomingTime < priorTime) return { kind: "older", write: false, prior: null };
    if (incomingTime === priorTime) {
      if (incoming.publication !== prior.publication) {
        return { kind: "equal-time-conflict", write: false, prior: null };
      }
      if (JSON.stringify(incoming.heatThresholds) !== JSON.stringify(prior.heatThresholds)) {
        return { kind: "reseed-heat-settings", write: true, prior: null };
      }
      var acknowledgementAdvanced = utcComparisonKey(incoming.acknowledgedAt) >
        utcComparisonKey(prior.acknowledgedAt);
      return { kind: "same-version", write: acknowledgementAdvanced, prior: null };
    }
    if (incoming.publication === prior.publication) {
      return { kind: "same-version-conflict", write: false, prior: null };
    }
    if (JSON.stringify(incoming.heatThresholds) !== JSON.stringify(prior.heatThresholds)) {
      return { kind: "reseed-heat-settings", write: true, prior: null };
    }

    var baselineAgeNanoseconds = utcEpochNanoseconds(incoming.acknowledgedAt) -
      utcEpochNanoseconds(prior.acknowledgedAt);
    if (baselineAgeNanoseconds > BigInt(BASELINE_MAX_AGE_MS) * BigInt(1000000)) {
      return { kind: "reseed-stale", write: true, prior: null };
    }
    return { kind: "advance", write: true, prior: prior };
  }

  function compareSnapshots(baselineValue, currentSnapshot) {
    var baseline = validateBaselineRecord(baselineValue);
    if (!baseline) throw new TypeError("The comparison baseline is invalid.");
    var currentRecord = compactSnapshot(currentSnapshot, Date.parse(baseline.acknowledgedAt));
    var baselineById = new Map();
    baseline.deals.forEach(function indexBaseline(tuple) {
      baselineById.set(tuple[0], { votes: tuple[1], heat: tuple[2] });
    });

    var currentIds = new Set();
    var newIds = [];
    var heatedIds = [];
    var cooledIds = [];
    var movers = [];
    currentRecord.deals.forEach(function compareCurrent(tuple, index) {
      var threadId = tuple[0];
      var votes = tuple[1];
      var heat = tuple[2];
      currentIds.add(threadId);
      if (!baselineById.has(threadId)) {
        newIds.push(threadId);
        return;
      }
      var prior = baselineById.get(threadId);
      if (prior.heat !== null && heat !== null) {
        if (HEAT_RANK[heat] > HEAT_RANK[prior.heat]) heatedIds.push(threadId);
        if (HEAT_RANK[heat] < HEAT_RANK[prior.heat]) cooledIds.push(threadId);
      }
      if (typeof BigInt !== "function") {
        throw new TypeError("Since Away requires exact safe-integer arithmetic.");
      }
      var exactGain = BigInt(votes) - BigInt(prior.votes);
      if (exactGain > BigInt(0)) {
        var sourceDeal = currentSnapshot.deals[index];
        var title = typeof sourceDeal.title === "string" && sourceDeal.title.trim().length > 0
          ? sourceDeal.title
          : "Untitled deal";
        var url = typeof sourceDeal.url === "string" && sourceDeal.url.length > 0
          ? sourceDeal.url
          : null;
        movers.push({ threadId: threadId, exactGain: exactGain, title: title, url: url, index: index });
      }
    });

    var leftCount = 0;
    baseline.deals.forEach(function countLeft(tuple) {
      if (!currentIds.has(tuple[0])) leftCount += 1;
    });
    movers.sort(function sortMovers(left, right) {
      if (left.exactGain > right.exactGain) return -1;
      if (left.exactGain < right.exactGain) return 1;
      return left.index - right.index;
    });
    var result = {
      newIds: newIds,
      heatedIds: heatedIds,
      cooledIds: cooledIds,
      leftCount: leftCount,
      moverCount: movers.length,
      movers: movers.slice(0, 3).map(function publicMover(mover) {
        var result = { threadId: mover.threadId, gain: mover.exactGain.toString(), title: mover.title };
        if (mover.url) result.url = mover.url;
        return result;
      }),
    };
    result.meaningful = result.newIds.length > 0 || result.heatedIds.length > 0 ||
      result.cooledIds.length > 0 || result.leftCount > 0 || result.moverCount > 0;
    return result;
  }

  function createStorageError(message, cause) {
    var error = new Error(message);
    error.name = "SinceAwayStorageError";
    if (cause) error.cause = cause;
    return error;
  }

  function createIndexedDbBaselineStore(indexedDb, options) {
    var settings = options || {};
    var database = null;
    var openPromise = null;
    var closed = false;
    if (!indexedDb || typeof indexedDb.open !== "function") {
      throw createStorageError("IndexedDB is unavailable.");
    }

    function reportFatal(error) {
      if (typeof settings.onFatal === "function") settings.onFatal(error);
    }

    function openDatabase() {
      if (closed) return Promise.reject(createStorageError("Since Away storage is closed."));
      if (database) return Promise.resolve(database);
      if (openPromise) return openPromise;
      openPromise = new Promise(function openExecutor(resolve, reject) {
        var request;
        var settled = false;
        try {
          request = indexedDb.open(DATABASE_NAME, DATABASE_VERSION);
        } catch (error) {
          reject(createStorageError("IndexedDB could not be opened.", error));
          return;
        }
        request.onupgradeneeded = function createSchema() {
          var upgradeDatabase = request.result;
          if (!upgradeDatabase.objectStoreNames.contains(STORE_NAME)) {
            upgradeDatabase.createObjectStore(STORE_NAME);
          }
        };
        request.onblocked = function handleBlocked() {
          if (settled) return;
          settled = true;
          reject(createStorageError("IndexedDB opening was blocked."));
        };
        request.onerror = function handleOpenError() {
          if (settled) return;
          settled = true;
          reject(createStorageError("IndexedDB could not be opened.", request.error));
        };
        request.onsuccess = function handleOpenSuccess() {
          var openedDatabase = request.result;
          if (settled || closed) {
            openedDatabase.close();
            if (!settled) reject(createStorageError("Since Away storage was closed during opening."));
            return;
          }
          settled = true;
          database = openedDatabase;
          database.onversionchange = function handleVersionChange() {
            var error = createStorageError("IndexedDB changed version while Since Away was active.");
            database.close();
            database = null;
            reportFatal(error);
          };
          resolve(database);
        };
      });
      return openPromise;
    }

    function acknowledge(snapshot, acknowledgedAtMs) {
      var incoming;
      try {
        incoming = compactSnapshot(snapshot, acknowledgedAtMs);
      } catch (error) {
        return Promise.reject(error);
      }
      return openDatabase().then(function useDatabase(openedDatabase) {
        return new Promise(function transactionExecutor(resolve, reject) {
          var transaction;
          var request;
          var decision = null;
          var transactionError = null;
          var settled = false;
          function rejectOnce(message, cause) {
            if (settled) return;
            settled = true;
            reject(createStorageError(message, cause));
          }
          try {
            transaction = openedDatabase.transaction([STORE_NAME], "readwrite");
            request = transaction.objectStore(STORE_NAME).get(BASELINE_KEY);
          } catch (error) {
            rejectOnce("IndexedDB transaction setup failed.", error);
            return;
          }
          request.onerror = function handleReadError() {
            transactionError = request.error || createStorageError("IndexedDB baseline read failed.");
          };
          request.onsuccess = function handleReadSuccess() {
            try {
              decision = decideBaselineMutation(request.result, incoming, acknowledgedAtMs);
              if (decision.write) transaction.objectStore(STORE_NAME).put(incoming, BASELINE_KEY);
            } catch (error) {
              transactionError = error;
              try {
                transaction.abort();
              } catch (_abortError) {
                rejectOnce("IndexedDB baseline transaction failed.", error);
              }
            }
          };
          transaction.onerror = function handleTransactionError(event) {
            transactionError = transaction.error || (event && event.target && event.target.error) || transactionError;
          };
          transaction.onabort = function handleTransactionAbort() {
            rejectOnce("IndexedDB baseline transaction aborted.", transactionError || transaction.error);
          };
          transaction.oncomplete = function handleTransactionComplete() {
            if (settled) return;
            if (!decision) {
              rejectOnce("IndexedDB transaction completed without a baseline decision.", transactionError);
              return;
            }
            settled = true;
            resolve(decision);
          };
        });
      });
    }

    function close() {
      closed = true;
      if (database) {
        database.close();
        database = null;
      }
    }
    return { acknowledge: acknowledge, close: close };
  }

  function createElement(documentObject, tagName, className, text) {
    var element = documentObject.createElement(tagName);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function injectStylesheet(documentObject) {
    if (documentObject.querySelector('link[data-since-away-style="true"]')) return;
    var link = documentObject.createElement("link");
    link.rel = "stylesheet";
    link.href = "/features/since-you-were-away.css";
    link.setAttribute("data-since-away-style", "true");
    documentObject.head.appendChild(link);
  }

  function categoryIds(briefing, category) {
    if (!briefing) return [];
    if (category === "new") return briefing.newIds;
    if (category === "heated") return briefing.heatedIds;
    if (category === "cooled") return briefing.cooledIds;
    return [];
  }

  function countLabel(label, count) {
    return label + " " + String(count);
  }

  function summaryText(briefing) {
    var parts = [];
    if (briefing.newIds.length > 0) parts.push(countLabel("new", briefing.newIds.length));
    if (briefing.heatedIds.length > 0) parts.push(countLabel("heated up", briefing.heatedIds.length));
    if (briefing.cooledIds.length > 0) parts.push(countLabel("cooled", briefing.cooledIds.length));
    if (briefing.leftCount > 0) parts.push(countLabel("left the frontpage", briefing.leftCount));
    if (parts.length === 0 && briefing.moverCount > 0) parts.push(countLabel("gained votes", briefing.moverCount));
    return "Compared with the last count you saw: " + parts.join(", ") + ".";
  }

  function createBriefingView(documentObject, handlers) {
    var dealsList = documentObject.getElementById("deals-list");
    if (!dealsList || !dealsList.parentNode) throw new Error("Since Away could not find the ticket grid.");
    var section = createElement(documentObject, "section", "since-away");
    section.id = "since-away-briefing";
    section.hidden = true;
    section.setAttribute("aria-labelledby", "since-away-heading");

    var header = createElement(documentObject, "div", "since-away-header");
    var headingGroup = createElement(documentObject, "div", "since-away-heading-group");
    var heading = createElement(documentObject, "h2", "since-away-heading", "Since You Were Away");
    heading.id = "since-away-heading";
    heading.setAttribute("tabindex", "-1");
    var scope = createElement(documentObject, "p", "since-away-scope", "Compared with the last count you saw");
    headingGroup.appendChild(heading);
    headingGroup.appendChild(scope);
    var headerActions = createElement(documentObject, "div", "since-away-header-actions");
    var clearButton = createElement(documentObject, "button", "since-away-clear", "Clear view");
    clearButton.type = "button";
    clearButton.hidden = true;
    clearButton.setAttribute("aria-controls", "deals-list");
    clearButton.addEventListener("click", handlers.onClear);
    var dismissButton = createElement(documentObject, "button", "since-away-dismiss", "Dismiss");
    dismissButton.type = "button";
    dismissButton.setAttribute("aria-label", "Dismiss Since You Were Away");
    dismissButton.addEventListener("click", handlers.onDismiss);
    headerActions.appendChild(clearButton);
    headerActions.appendChild(dismissButton);
    header.appendChild(headingGroup);
    header.appendChild(headerActions);

    var summary = createElement(documentObject, "p", "since-away-summary");
    summary.setAttribute("role", "status");
    summary.setAttribute("aria-live", "polite");
    summary.setAttribute("aria-atomic", "true");
    var counts = createElement(documentObject, "div", "since-away-counts");
    counts.setAttribute("aria-label", "Changes since the last visible count");
    var movers = createElement(documentObject, "div", "since-away-movers");
    section.appendChild(header);
    section.appendChild(summary);
    section.appendChild(counts);
    section.appendChild(movers);
    dealsList.parentNode.insertBefore(section, dealsList);

    var categoryButtons = Object.create(null);
    var moverLinks = Object.create(null);
    var activeCategory = null;
    function updateActive(nextActiveCategory) {
      if (nextActiveCategory === null && documentObject.activeElement === clearButton && !section.hidden) {
        heading.focus();
      }
      activeCategory = nextActiveCategory;
      Object.keys(categoryButtons).forEach(function updateButton(category) {
        var button = categoryButtons[category];
        var isActive = category === activeCategory;
        button.className = isActive ? "since-away-count since-away-count-active" : "since-away-count";
        button.setAttribute("aria-pressed", isActive ? "true" : "false");
      });
      clearButton.hidden = activeCategory === null;
    }
    function addCategoryButton(category, label, count) {
      if (count === 0) return;
      var button = createElement(documentObject, "button", "since-away-count", countLabel(label, count));
      button.type = "button";
      button.setAttribute("data-category", category);
      button.setAttribute("aria-controls", "deals-list");
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", function activateCategory() { handlers.onActivate(category); });
      categoryButtons[category] = button;
      counts.appendChild(button);
    }
    function render(briefing, nextActiveCategory) {
      if (!briefing || !briefing.meaningful) {
        hide();
        counts.textContent = "";
        movers.textContent = "";
        categoryButtons = Object.create(null);
        moverLinks = Object.create(null);
        return;
      }
      var focused = documentObject.activeElement;
      var replacingFocusedControl = counts.contains(focused) || movers.contains(focused);
      var focusedCategory = replacingFocusedControl ? focused.getAttribute("data-category") : null;
      var focusedThread = replacingFocusedControl ? focused.getAttribute("data-mover-thread-id") : null;
      counts.textContent = "";
      movers.textContent = "";
      categoryButtons = Object.create(null);
      moverLinks = Object.create(null);
      summary.textContent = summaryText(briefing);
      addCategoryButton("new", "New", briefing.newIds.length);
      addCategoryButton("heated", "Heated up", briefing.heatedIds.length);
      addCategoryButton("cooled", "Cooled", briefing.cooledIds.length);
      if (briefing.leftCount > 0) {
        counts.appendChild(createElement(
          documentObject,
          "span",
          "since-away-count since-away-count-static",
          countLabel("Left the frontpage", briefing.leftCount),
        ));
      }
      if (briefing.movers.length > 0) {
        var moverHeading = createElement(documentObject, "h3", "since-away-movers-heading", "Biggest movers");
        var moverList = createElement(documentObject, "ol", "since-away-movers-list");
        briefing.movers.forEach(function renderMover(mover) {
          var item = createElement(documentObject, "li", "since-away-mover");
          var title = createElement(
            documentObject,
            mover.url ? "a" : "span",
            "since-away-mover-title",
            mover.title,
          );
          if (mover.url) {
            title.href = mover.url;
            title.target = "_blank";
            title.rel = "noopener";
            title.setAttribute("data-mover-thread-id", mover.threadId);
            moverLinks[mover.threadId] = title;
          }
          item.appendChild(title);
          var voteWord = String(mover.gain) === "1" ? " vote" : " votes";
          item.appendChild(createElement(documentObject, "strong", "since-away-mover-gain", "+" + mover.gain + voteWord));
          moverList.appendChild(item);
        });
        movers.appendChild(moverHeading);
        movers.appendChild(moverList);
      }
      section.hidden = false;
      updateActive(nextActiveCategory);
      if (replacingFocusedControl) {
        var replacement = focusedCategory ? categoryButtons[focusedCategory] : moverLinks[focusedThread];
        (replacement || heading).focus();
      }
    }
    function hide() {
      if (section.contains(documentObject.activeElement)) {
        var destination = documentObject.getElementById("results-meta") || dealsList;
        destination.focus();
      }
      section.hidden = true;
      updateActive(null);
    }
    return { element: section, render: render, hide: hide, updateActive: updateActive };
  }

  function createSinceAwayController(options) {
    var settings = options || {};
    var application = settings.app;
    var documentObject = settings.document;
    var storage = settings.storage;
    var now = typeof settings.now === "function" ? settings.now : Date.now;
    var logger = settings.logger || { error: function ignoreError() {} };
    var disabled = false;
    var latestSnapshot = null;
    var latestVisibleSnapshot = null;
    var hiddenSnapshotPending = false;
    var wasHidden = documentObject && documentObject.visibilityState === "hidden";
    var returnCutoffMs = null;
    var hasQueuedVisibleAcknowledgement = false;
    var activeCategory = null;
    var currentBriefing = null;
    var pending = Promise.resolve();
    var unsubscribeSnapshots = null;
    var unsubscribeOwner = null;
    var view = null;

    if (!application || typeof application.subscribeSnapshots !== "function" ||
      typeof application.setVisibleThreadIds !== "function" ||
      typeof application.clearVisibleThreadIds !== "function" ||
      typeof application.subscribeViewOwner !== "function") {
      throw new TypeError("The Since Away foundation API is unavailable.");
    }
    if (!documentObject || !storage || typeof storage.acknowledge !== "function") {
      throw new TypeError("The Since Away controller dependencies are invalid.");
    }

    function reportError(error) {
      try {
        logger.error("Since You Were Away disabled.", error);
      } catch (_loggerError) {
        // Reporting must not affect the core application.
      }
    }
    function clearOwnedView() {
      try {
        application.clearVisibleThreadIds(OWNER_ID);
      } catch (error) {
        reportError(error);
      }
      activeCategory = null;
      if (view) view.updateActive(null);
    }
    function disable(error) {
      if (disabled) return;
      disabled = true;
      if (unsubscribeSnapshots) unsubscribeSnapshots();
      if (unsubscribeOwner) unsubscribeOwner();
      if (typeof documentObject.removeEventListener === "function") {
        documentObject.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      clearOwnedView();
      if (view) view.hide();
      if (typeof storage.close === "function") storage.close();
      if (error) reportError(error);
    }
    function activateCategory(category) {
      if (disabled || !currentBriefing) return;
      var ids = categoryIds(currentBriefing, category);
      if (ids.length === 0) return;
      try {
        application.setVisibleThreadIds(OWNER_ID, ids, { resetPage: true });
        activeCategory = category;
        view.updateActive(category);
      } catch (error) {
        disable(error);
      }
    }
    function clearCategory() {
      if (!disabled) clearOwnedView();
    }
    function dismiss() {
      if (disabled) return;
      clearOwnedView();
      currentBriefing = null;
      view.hide();
    }
    view = createBriefingView(documentObject, {
      onActivate: activateCategory,
      onClear: clearCategory,
      onDismiss: dismiss,
    });

    function replaceBriefing(briefing) {
      if (activeCategory !== null) {
        var replacementIds = categoryIds(briefing, activeCategory);
        try {
          if (replacementIds.length === 0) {
            application.clearVisibleThreadIds(OWNER_ID);
            activeCategory = null;
          } else {
            application.setVisibleThreadIds(OWNER_ID, replacementIds, { resetPage: false });
          }
        } catch (error) {
          disable(error);
          return;
        }
      }
      currentBriefing = briefing && briefing.meaningful ? briefing : null;
      view.render(currentBriefing, activeCategory);
    }
    function handleAcknowledgement(outcome, snapshot, mode) {
      if (disabled || !outcome) return;
      if (outcome.kind === "reseed-heat-settings") {
        replaceBriefing(null);
        return;
      }
      if (mode === "poll") return;
      if (outcome.kind === "advance") {
        replaceBriefing(compareSnapshots(outcome.prior, snapshot));
        return;
      }
      if (mode === "return" && (outcome.kind === "seed" || outcome.kind === "reseed-stale")) {
        replaceBriefing(null);
      }
    }
    function queueAcknowledgement(snapshot, mode) {
      hasQueuedVisibleAcknowledgement = true;
      var acknowledgedAtMs = now();
      pending = pending.then(function runAcknowledgement() {
        if (disabled) return null;
        return storage.acknowledge(snapshot, acknowledgedAtMs).then(function acknowledged(outcome) {
          handleAcknowledgement(outcome, snapshot, mode);
          return outcome;
        });
      }).catch(function handleAcknowledgementFailure(error) {
        disable(error);
        return null;
      });
      return pending;
    }
    function isHidden() {
      return documentObject.visibilityState === "hidden";
    }
    function handleSnapshot(snapshot) {
      if (disabled) return;
      latestSnapshot = snapshot;
      if (isHidden()) {
        hiddenSnapshotPending = true;
        return;
      }
      latestVisibleSnapshot = snapshot;
      var mode = hasQueuedVisibleAcknowledgement ? "poll" : "initial";
      if (returnCutoffMs !== null) {
        // Background polling may be suspended; only pre-return publications count as unseen data.
        var returnCutoffKey = utcComparisonKey(new Date(returnCutoffMs).toISOString());
        if (mode === "poll" && utcComparisonKey(snapshot.scrapedAt) <= returnCutoffKey) mode = "return";
        returnCutoffMs = null;
      }
      queueAcknowledgement(snapshot, mode);
    }
    function handleVisibilityChange() {
      if (disabled) return;
      if (isHidden()) {
        // The last displayed count was visible until departure, even when polling found no new version.
        if (!wasHidden && latestVisibleSnapshot) queueAcknowledgement(latestVisibleSnapshot, "poll");
        wasHidden = true;
        returnCutoffMs = null;
        return;
      }
      if (!wasHidden) return;
      wasHidden = false;
      latestVisibleSnapshot = latestSnapshot;
      returnCutoffMs = now();
      if (!hiddenSnapshotPending || !latestSnapshot) return;
      hiddenSnapshotPending = false;
      returnCutoffMs = null;
      queueAcknowledgement(latestSnapshot, hasQueuedVisibleAcknowledgement ? "return" : "initial");
    }
    function handleOwnerChange(ownerId) {
      if (disabled) return;
      if (ownerId !== OWNER_ID && activeCategory !== null) {
        activeCategory = null;
        view.updateActive(null);
      }
    }

    unsubscribeOwner = application.subscribeViewOwner(handleOwnerChange);
    if (typeof documentObject.addEventListener === "function") {
      documentObject.addEventListener("visibilitychange", handleVisibilityChange);
    }
    unsubscribeSnapshots = application.subscribeSnapshots(handleSnapshot);
    return {
      disable: disable,
      whenIdle: function whenIdle() { return pending; },
      isDisabled: function isDisabled() { return disabled; },
      getActiveCategory: function getActiveCategory() { return activeCategory; },
      getBriefing: function getBriefing() { return currentBriefing; },
      view: view,
    };
  }

  function install(root) {
    var documentObject = root.document;
    if (!documentObject || documentObject.getElementById("since-away-briefing")) return null;
    var application = root.DealsVelocityApp;
    var controller = null;
    try {
      var indexedDb = application ? root.indexedDB : null;
      if (!application || !indexedDb) {
        try {
          root.console.error("Since You Were Away is unavailable because IndexedDB or the feature API is missing.");
        } catch (_error) {
          // A missing optional feature must not interrupt the page.
        }
        return null;
      }
      injectStylesheet(documentObject);
      var storage = createIndexedDbBaselineStore(indexedDb, {
        onFatal: function handleFatalStorageError(error) {
          if (controller) controller.disable(error);
        },
      });
      controller = createSinceAwayController({
        app: application,
        document: documentObject,
        storage: storage,
        now: function currentTime() { return Date.now(); },
        logger: root.console,
      });
      return controller;
    } catch (error) {
      if (controller) controller.disable(error);
      try {
        root.console.error("Since You Were Away could not start.", error);
      } catch (_reportingError) {
        // Startup failure remains isolated from the core application.
      }
      return null;
    }
  }

  return {
    BASELINE_MAX_AGE_MS: BASELINE_MAX_AGE_MS,
    BASELINE_MAX_BYTES: BASELINE_MAX_BYTES,
    compactSnapshot: compactSnapshot,
    compareSnapshots: compareSnapshots,
    createIndexedDbBaselineStore: createIndexedDbBaselineStore,
    createSinceAwayController: createSinceAwayController,
    decideBaselineMutation: decideBaselineMutation,
    install: install,
    serializedSize: serializedSize,
    summaryText: summaryText,
    validateBaselineRecord: validateBaselineRecord,
  };
});
