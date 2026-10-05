(function (root) {
  "use strict";

  var STORAGE_KEY = "deal-radar-v1";
  var MUTATION_LOCK_NAME = "deal-radar-v1-mutation";
  var FALLBACK_LOCK_PREFIX = "deal-radar-v1-lock:";
  var FALLBACK_LOCK_WAIT_MS = 10;
  var FALLBACK_LOCK_MAX_WAITS = 100;
  var STORAGE_UNAVAILABLE_MESSAGE = "Keep Tabs storage is unavailable. Your saved rules were not changed. Try again.";
  var STORAGE_BUSY_MESSAGE = "Keep Tabs is busy in another tab. Your saved rules were not changed. Try again.";
  var OWNER_ID = "deal-radar";
  var MAX_ENVELOPE_BYTES = 8 * 1024;
  var HEATS = ["warming", "hot", "surging", "blazing", "on fire", "inferno"];
  var UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var SIMPLE_PRICE_PATTERN = /^\s*\$(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{2})?\s*$/;
  var LOCAL_ENVELOPE_KEYS = ["activeRuleId", "rules", "schemaVersion"];
  var LOCAL_RULE_KEYS = [
    "excludeTerms", "id", "keywords", "maxSimplePriceCents", "minDiscountTenths",
    "minHeat", "name", "notifyAt", "stores",
  ];
  var REMOTE_RULE_KEYS = [
    "excludeTerms", "id", "keywords", "maxSimplePriceCents", "minDiscountTenths",
    "notifyAt", "stores",
  ];
  var TERMINAL_SYNC_ERROR_CODES = {
    invalid_radar_rules: true,
    radar_rules_too_large: true,
    request_too_large: true,
  };

  function utf8ByteLength(value) {
    var text = String(value);
    var length = 0;
    for (var index = 0; index < text.length; index += 1) {
      var code = text.charCodeAt(index);
      if (code < 0x80) length += 1;
      else if (code < 0x800) length += 2;
      else if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length &&
          text.charCodeAt(index + 1) >= 0xDC00 && text.charCodeAt(index + 1) <= 0xDFFF) {
        length += 4;
        index += 1;
      } else length += 3;
    }
    return length;
  }

  function isJsonbCompatibleText(value) {
    if (typeof value !== "string") return false;
    for (var index = 0; index < value.length; index += 1) {
      var code = value.charCodeAt(index);
      if (code === 0) return false;
      if (code >= 0xD800 && code <= 0xDBFF) {
        var next = value.charCodeAt(index + 1);
        if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
        index += 1;
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        return false;
      }
    }
    return true;
  }

  function jsonbSeparatorWhitespace(value) {
    if (Array.isArray(value)) {
      return Math.max(value.length - 1, 0) + value.reduce(function (total, item) {
        return total + jsonbSeparatorWhitespace(item);
      }, 0);
    }
    if (isPlainObject(value)) {
      var keys = Object.keys(value);
      return keys.length + Math.max(keys.length - 1, 0) + keys.reduce(function (total, key) {
        return total + jsonbSeparatorWhitespace(value[key]);
      }, 0);
    }
    return 0;
  }

  // Match PostgreSQL jsonb text's separator whitespace before enforcing 8 KiB.
  function jsonbTextByteLength(value) {
    return utf8ByteLength(JSON.stringify(value)) + jsonbSeparatorWhitespace(value);
  }

  function normalizeRadarText(value) {
    if (typeof value !== "string") return "";
    return value.trim().replace(/\s+/g, " ").normalize("NFKC").toLowerCase();
  }

  function isPlainObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    var prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  function hasExactKeys(value, expected) {
    var actual = Object.keys(value).sort();
    if (actual.length !== expected.length) return false;
    return expected.every(function (key, index) { return actual[index] === key; });
  }

  function validTermList(value) {
    if (!Array.isArray(value) || value.length > 5) return false;
    var seen = Object.create(null);
    for (var index = 0; index < value.length; index += 1) {
      var term = value[index];
      if (!isJsonbCompatibleText(term) || term !== term.trim()) return false;
      var normalized = normalizeRadarText(term);
      if (!normalized || Array.from(term).length > 40 || seen[normalized]) return false;
      seen[normalized] = true;
    }
    return true;
  }

  function validNotifyAt(value, allowEmpty) {
    if (!Array.isArray(value) || value.length > HEATS.length || (!allowEmpty && !value.length)) return false;
    var canonical = HEATS.filter(function (heat) { return value.indexOf(heat) !== -1; });
    return canonical.length === value.length && canonical.every(function (heat, index) {
      return heat === value[index];
    });
  }

  function validNullableInteger(value, minimum, maximum) {
    return value === null || (Number.isInteger(value) && value >= minimum && value <= maximum);
  }

  function hasCriteria(rule) {
    return Boolean(rule.keywords.length || rule.stores.length || rule.excludeTerms.length ||
      rule.maxSimplePriceCents !== null || rule.minDiscountTenths !== null);
  }

  function validateCommonRule(rule, expectedKeys, local) {
    if (!isPlainObject(rule) || !hasExactKeys(rule, expectedKeys)) throw new TypeError("Invalid Keep Tabs rule.");
    if (typeof rule.id !== "string" || !UUID_PATTERN.test(rule.id)) throw new TypeError("Invalid rule ID.");
    if (!validTermList(rule.keywords) || !validTermList(rule.stores) || !validTermList(rule.excludeTerms)) {
      throw new TypeError("Invalid rule terms.");
    }
    if (rule.keywords.length + rule.stores.length + rule.excludeTerms.length > 15) {
      throw new RangeError("A rule can contain at most 15 terms.");
    }
    if (!validNullableInteger(rule.maxSimplePriceCents, 0, 100000000) ||
        !validNullableInteger(rule.minDiscountTenths, 1, 1000)) {
      throw new TypeError("Invalid numeric criterion.");
    }
    if (!validNotifyAt(rule.notifyAt, local)) throw new TypeError("Invalid notification heat levels.");
    if (!hasCriteria(rule)) throw new TypeError("Add at least one deal criterion.");
    if (local) {
      if (typeof rule.name !== "string" || rule.name !== rule.name.trim() ||
          !isJsonbCompatibleText(rule.name) || Array.from(rule.name).length < 1 ||
          Array.from(rule.name).length > 40) {
        throw new TypeError("Rule name must contain 1 to 40 characters.");
      }
      if (HEATS.indexOf(rule.minHeat) === -1) throw new TypeError("Invalid minimum heat.");
    }
  }

  function validateLocalEnvelope(value) {
    if (!isPlainObject(value) || !hasExactKeys(value, LOCAL_ENVELOPE_KEYS) || value.schemaVersion !== 1 ||
        !Array.isArray(value.rules) || value.rules.length > 5) {
      throw new TypeError("Invalid Keep Tabs saved state.");
    }
    var ids = Object.create(null);
    value.rules.forEach(function (rule) {
      validateCommonRule(rule, LOCAL_RULE_KEYS, true);
      if (ids[rule.id]) throw new TypeError("Duplicate rule ID.");
      ids[rule.id] = true;
    });
    if (value.activeRuleId !== null &&
        (typeof value.activeRuleId !== "string" || !ids[value.activeRuleId])) {
      throw new TypeError("Invalid active rule.");
    }
    if (utf8ByteLength(JSON.stringify(value)) > MAX_ENVELOPE_BYTES) {
      throw new RangeError("Keep Tabs saved state is too large.");
    }
    return JSON.parse(JSON.stringify(value));
  }

  function validateRemoteEnvelope(value) {
    if (!isPlainObject(value) || !hasExactKeys(value, ["rules", "version"]) || value.version !== 1 ||
        !Array.isArray(value.rules) || value.rules.length > 5) {
      throw new TypeError("Invalid Keep Tabs remote state.");
    }
    var ids = Object.create(null);
    value.rules.forEach(function (rule) {
      validateCommonRule(rule, REMOTE_RULE_KEYS, false);
      if (ids[rule.id]) throw new TypeError("Duplicate rule ID.");
      ids[rule.id] = true;
    });
    if (jsonbTextByteLength(value) > MAX_ENVELOPE_BYTES) {
      throw new RangeError("Keep Tabs remote state is too large.");
    }
    return JSON.parse(JSON.stringify(value));
  }

  function projectRemoteEnvelope(localEnvelope) {
    var valid = validateLocalEnvelope(localEnvelope);
    return validateRemoteEnvelope({
      version: 1,
      rules: valid.rules.filter(function (rule) { return rule.notifyAt.length > 0; }).map(function (rule) {
        return {
          id: rule.id,
          keywords: rule.keywords.slice(),
          stores: rule.stores.slice(),
          excludeTerms: rule.excludeTerms.slice(),
          maxSimplePriceCents: rule.maxSimplePriceCents,
          minDiscountTenths: rule.minDiscountTenths,
          notifyAt: rule.notifyAt.slice(),
        };
      }),
    });
  }

  function parseSimplePriceCents(value) {
    if (typeof value !== "string" || !SIMPLE_PRICE_PATTERN.test(value)) return null;
    var numeric = Number(value.trim().slice(1).replace(/,/g, ""));
    if (!Number.isFinite(numeric)) return null;
    var cents = Math.round(numeric * 100);
    return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  }

  function matchesContent(rule, deal) {
    var title = normalizeRadarText(deal && deal.title);
    var store = normalizeRadarText(deal && deal.store);
    if (rule.keywords.length && !rule.keywords.some(function (term) {
      return title.indexOf(normalizeRadarText(term)) !== -1;
    })) return false;
    if (rule.stores.length && !rule.stores.some(function (term) {
      return store === normalizeRadarText(term);
    })) return false;
    if (rule.excludeTerms.some(function (term) {
      var normalized = normalizeRadarText(term);
      return title.indexOf(normalized) !== -1 || store.indexOf(normalized) !== -1;
    })) return false;
    if (rule.maxSimplePriceCents !== null) {
      var price = parseSimplePriceCents(deal && deal.price);
      if (price === null || price > rule.maxSimplePriceCents) return false;
    }
    if (rule.minDiscountTenths !== null) {
      var discount = deal && deal.discount_percentage;
      if (typeof discount !== "number" || !Number.isFinite(discount) ||
          Math.round(discount * 10) < rule.minDiscountTenths) return false;
    }
    return true;
  }

  function matchesView(rule, deal) {
    return matchesContent(rule, deal) &&
      HEATS.indexOf(String(deal && deal.velocity_label || "")) >= HEATS.indexOf(rule.minHeat);
  }

  function matchesNotification(rule, deal) {
    return rule.notifyAt.indexOf(String(deal && deal.velocity_label || "")) !== -1 && matchesContent(rule, deal);
  }

  function emptyLocalEnvelope() {
    return { schemaVersion: 1, activeRuleId: null, rules: [] };
  }

  function readLocalEnvelopeState(storage) {
    var empty = emptyLocalEnvelope();
    if (!storage || typeof storage.getItem !== "function") {
      return { envelope: empty, invalid: true, unavailable: true };
    }
    var raw = null;
    try { raw = storage.getItem(STORAGE_KEY); }
    catch (_error) { return { envelope: empty, invalid: true, unavailable: true }; }
    if (raw === null) return { envelope: empty, invalid: false, unavailable: false };
    try {
      return { envelope: validateLocalEnvelope(JSON.parse(raw)), invalid: false, unavailable: false };
    } catch (_error) {
      return { envelope: empty, invalid: true, unavailable: false };
    }
  }

  function readLocalEnvelope(storage) {
    var state = readLocalEnvelopeState(storage);
    return { envelope: state.envelope, invalid: state.invalid };
  }

  function writeLocalEnvelope(storage, envelope) {
    var valid = validateLocalEnvelope(envelope);
    storage.setItem(STORAGE_KEY, JSON.stringify(valid));
    return valid;
  }

  function parseTerms(value) {
    var seen = Object.create(null);
    return String(value || "").split(/[,\n]/).map(function (term) { return term.trim(); })
      .filter(function (term) {
        var normalized = normalizeRadarText(term);
        if (!normalized || seen[normalized]) return false;
        seen[normalized] = true;
        return true;
      });
  }

  function remoteEnvelopesEqual(left, right) {
    try { return JSON.stringify(validateRemoteEnvelope(left)) === JSON.stringify(validateRemoteEnvelope(right)); }
    catch (_error) { return false; }
  }

  function createElement(documentObject, tag, className, text) {
    var element = documentObject.createElement(tag);
    if (className) element.className = className;
    if (typeof text === "string") element.textContent = text;
    return element;
  }

  function generateUuid(windowObject) {
    if (windowObject.crypto && typeof windowObject.crypto.randomUUID === "function") {
      return windowObject.crypto.randomUUID();
    }
    var bytes = new Uint8Array(16);
    if (windowObject.crypto && typeof windowObject.crypto.getRandomValues === "function") {
      windowObject.crypto.getRandomValues(bytes);
    } else {
      for (var index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    }
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    var hex = Array.prototype.map.call(bytes, function (byte) { return (byte + 256).toString(16).slice(1); });
    return hex.slice(0, 4).join("") + "-" + hex.slice(4, 6).join("") + "-" +
      hex.slice(6, 8).join("") + "-" + hex.slice(8, 10).join("") + "-" + hex.slice(10).join("");
  }

  function storageUnavailableError() {
    var error = new Error(STORAGE_UNAVAILABLE_MESSAGE);
    error.code = "storage_unavailable";
    return error;
  }

  function storageBusyError() {
    var error = new Error(STORAGE_BUSY_MESSAGE);
    error.code = "storage_busy";
    return error;
  }

  function getWindowLocalStorage(windowObject) {
    try {
      var storage = windowObject.localStorage;
      if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") {
        throw storageUnavailableError();
      }
      return storage;
    } catch (_error) {
      throw storageUnavailableError();
    }
  }

  function initializeRadar(windowObject) {
    var documentObject = windowObject.document;
    var app = windowObject.DealsVelocityApp;
    if (!documentObject || !app || documentObject.getElementById("deal-radar-button")) return;
    var railControls = documentObject.querySelector(".rail-controls");
    if (!railControls) return;
    railControls.classList.add("deal-radar-controls");

    var stylesheet = documentObject.createElement("link");
    stylesheet.id = "deal-radar-styles";
    stylesheet.rel = "stylesheet";
    stylesheet.href = "/features/deal-radar.css";
    documentObject.head.appendChild(stylesheet);

    var openButton = createElement(documentObject, "button", "rail-notification-button deal-radar-button", "Keep Tabs");
    openButton.id = "deal-radar-button";
    openButton.type = "button";
    openButton.setAttribute("aria-haspopup", "dialog");
    openButton.setAttribute("aria-controls", "deal-radar-dialog");
    railControls.appendChild(openButton);

    var dialog = createElement(documentObject, "dialog", "deal-radar-dialog");
    var nativeDialog = typeof dialog.showModal === "function" && typeof dialog.close === "function";
    if (!nativeDialog) {
      dialog.hidden = true;
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("data-dialog-fallback", "");
    }
    dialog.id = "deal-radar-dialog";
    dialog.setAttribute("aria-labelledby", "deal-radar-title");
    var shell = createElement(documentObject, "div", "deal-radar-shell");
    var header = createElement(documentObject, "div", "deal-radar-header");
    var headingWrap = createElement(documentObject, "div");
    headingWrap.appendChild(createElement(documentObject, "p", "deal-radar-kicker", "Personal deal watch"));
    var title = createElement(documentObject, "h2", "", "Keep Tabs on Deals");
    title.id = "deal-radar-title";
    headingWrap.appendChild(title);
    var closeButton = createElement(documentObject, "button", "deal-radar-close", "\u00d7");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "Close Keep Tabs");
    closeButton.setAttribute("data-radar-focus-key", "dialog:close");
    header.appendChild(headingWrap);
    header.appendChild(closeButton);
    shell.appendChild(header);
    shell.appendChild(createElement(documentObject, "p", "deal-radar-intro", "Save up to five rules, show current matches, and optionally ring the Deal Bell at exact heat levels."));

    var syncPanel = createElement(documentObject, "div", "deal-radar-sync");
    var syncStatus = createElement(documentObject, "p", "deal-radar-sync-status");
    syncStatus.id = "deal-radar-sync-status";
    syncStatus.setAttribute("role", "status");
    syncStatus.setAttribute("aria-live", "polite");
    syncStatus.setAttribute("tabindex", "-1");
    var retryButton = createElement(documentObject, "button", "deal-radar-secondary", "Retry Deal Bell sync");
    retryButton.type = "button";
    retryButton.hidden = true;
    retryButton.setAttribute("data-radar-focus-key", "sync:retry");
    syncPanel.appendChild(syncStatus);
    syncPanel.appendChild(retryButton);
    shell.appendChild(syncPanel);

    var toolbar = createElement(documentObject, "div", "deal-radar-toolbar");
    var newButton = createElement(documentObject, "button", "deal-radar-primary", "New rule");
    newButton.type = "button";
    newButton.setAttribute("data-radar-focus-key", "toolbar:new");
    var clearButton = createElement(documentObject, "button", "deal-radar-secondary", "Show all tickets");
    clearButton.type = "button";
    clearButton.hidden = true;
    clearButton.setAttribute("data-radar-focus-key", "toolbar:clear");
    toolbar.appendChild(newButton);
    toolbar.appendChild(clearButton);
    shell.appendChild(toolbar);

    var stateNote = createElement(documentObject, "p", "deal-radar-state-note");
    stateNote.setAttribute("role", "status");
    stateNote.setAttribute("aria-live", "polite");
    shell.appendChild(stateNote);
    var ruleList = createElement(documentObject, "ul", "deal-radar-rule-list");
    ruleList.setAttribute("aria-label", "Saved Keep Tabs rules");
    shell.appendChild(ruleList);

    var editor = createElement(documentObject, "section", "deal-radar-editor");
    editor.hidden = true;
    editor.setAttribute("aria-labelledby", "deal-radar-editor-title");
    var editorTitle = createElement(documentObject, "h3", "", "New rule");
    editorTitle.id = "deal-radar-editor-title";
    editor.appendChild(editorTitle);
    var validation = createElement(documentObject, "p", "deal-radar-validation");
    validation.id = "deal-radar-validation";
    validation.setAttribute("role", "alert");
    validation.setAttribute("tabindex", "-1");
    validation.hidden = true;
    editor.appendChild(validation);

    function labeledInput(labelText, id, type, hint) {
      var wrap = createElement(documentObject, "label", "deal-radar-field");
      wrap.appendChild(createElement(documentObject, "span", "", labelText));
      var input = documentObject.createElement("input");
      input.id = id;
      input.type = type;
      wrap.appendChild(input);
      if (hint) wrap.appendChild(createElement(documentObject, "small", "", hint));
      editor.appendChild(wrap);
      return input;
    }

    var nameInput = labeledInput("Rule name", "deal-radar-name", "text", "1\u201340 characters");
    var keywordsInput = labeledInput("Title keywords", "deal-radar-keywords", "text", "Comma-separated; any keyword may match");
    var storesInput = labeledInput("Stores", "deal-radar-stores", "text", "Comma-separated; store names match exactly");
    var exclusionsInput = labeledInput("Exclude terms", "deal-radar-exclusions", "text", "Comma-separated; any match excludes the deal");
    var numericGrid = createElement(documentObject, "div", "deal-radar-numeric-grid");
    var priceLabel = createElement(documentObject, "label", "deal-radar-field");
    priceLabel.appendChild(createElement(documentObject, "span", "", "Maximum simple price"));
    var priceInput = documentObject.createElement("input");
    priceInput.id = "deal-radar-price";
    priceInput.type = "text";
    priceInput.inputMode = "decimal";
    priceInput.placeholder = "100.00";
    priceLabel.appendChild(priceInput);
    priceLabel.appendChild(createElement(documentObject, "small", "", "Ambiguous offers never match"));
    var discountLabel = createElement(documentObject, "label", "deal-radar-field");
    discountLabel.appendChild(createElement(documentObject, "span", "", "Minimum discount %"));
    var discountInput = documentObject.createElement("input");
    discountInput.id = "deal-radar-discount";
    discountInput.type = "number";
    discountInput.min = "0.1";
    discountInput.max = "100";
    discountInput.step = "0.1";
    discountLabel.appendChild(discountInput);
    numericGrid.appendChild(priceLabel);
    numericGrid.appendChild(discountLabel);
    editor.appendChild(numericGrid);

    var heatLabel = createElement(documentObject, "label", "deal-radar-field");
    heatLabel.appendChild(createElement(documentObject, "span", "", "Minimum heat in current view"));
    var minHeatInput = documentObject.createElement("select");
    minHeatInput.id = "deal-radar-min-heat";
    HEATS.forEach(function (heat) {
      var option = documentObject.createElement("option");
      option.value = heat;
      option.textContent = heat.replace(/\b\w/g, function (letter) { return letter.toUpperCase(); });
      minHeatInput.appendChild(option);
    });
    heatLabel.appendChild(minHeatInput);
    editor.appendChild(heatLabel);

    var pushToggleLabel = createElement(documentObject, "label", "deal-radar-push-toggle");
    var pushToggle = documentObject.createElement("input");
    pushToggle.type = "checkbox";
    pushToggle.id = "deal-radar-push-enabled";
    pushToggleLabel.appendChild(pushToggle);
    pushToggleLabel.appendChild(createElement(documentObject, "span", "", "Ring the Deal Bell for matches"));
    editor.appendChild(pushToggleLabel);
    var notifyFieldset = createElement(documentObject, "fieldset", "deal-radar-notify-levels");
    notifyFieldset.appendChild(createElement(documentObject, "legend", "", "Ring at exact heat levels"));
    var notifyInputs = [];
    HEATS.forEach(function (heat) {
      var label = documentObject.createElement("label");
      var input = documentObject.createElement("input");
      input.type = "checkbox";
      input.value = heat;
      label.appendChild(input);
      label.appendChild(createElement(documentObject, "span", "", heat.replace(/\b\w/g, function (letter) { return letter.toUpperCase(); })));
      notifyFieldset.appendChild(label);
      notifyInputs.push(input);
    });
    editor.appendChild(notifyFieldset);
    var pushNote = createElement(documentObject, "p", "deal-radar-push-note");
    editor.appendChild(pushNote);

    var editorActions = createElement(documentObject, "div", "deal-radar-editor-actions");
    var saveButton = createElement(documentObject, "button", "deal-radar-primary", "Save rule");
    saveButton.type = "button";
    var cancelButton = createElement(documentObject, "button", "deal-radar-secondary", "Cancel");
    cancelButton.type = "button";
    editorActions.appendChild(saveButton);
    editorActions.appendChild(cancelButton);
    editor.appendChild(editorActions);
    shell.appendChild(editor);
    dialog.appendChild(shell);
    documentObject.body.appendChild(dialog);

    var initialStorage = null;
    try { initialStorage = getWindowLocalStorage(windowObject); } catch (_error) {}
    var loaded = readLocalEnvelopeState(initialStorage);
    var envelope = loaded.envelope;
    var invalidStoredState = loaded.invalid;
    var mutationErrorMessage = loaded.unavailable ? STORAGE_UNAVAILABLE_MESSAGE : "";
    var snapshot = app.getCurrentSnapshot();
    var viewOwner = null;
    var editingId = null;
    var editingRuleRevision = null;
    var editorSession = 0;
    var savingEditor = false;
    var returnFocus = openButton;
    var fallbackBackground = null;
    var editorReturnFocusKey = "toolbar:new";
    var notificationAdapter = windowObject.DealNotifications || null;
    var notificationState = notificationAdapter ? notificationAdapter.getPublicState() : null;
    var startupSyncAttempted = false;
    var restoringView = true;
    var retryFocusToken = 0;
    var ruleControls = Object.create(null);
    var focusControls = Object.create(null);
    var pendingFocusKeys = null;
    var mutationTail = Promise.resolve();
    var fallbackLockId = generateUuid(windowObject);
    var fallbackLockKey = FALLBACK_LOCK_PREFIX + fallbackLockId;
    var fallbackLockSequence = 0;
    focusControls["dialog:close"] = closeButton;
    focusControls["toolbar:new"] = newButton;
    focusControls["toolbar:clear"] = clearButton;
    focusControls["sync:retry"] = retryButton;

    function focusKey(element) {
      return element && typeof element.getAttribute === "function"
        ? element.getAttribute("data-radar-focus-key") : null;
    }

    function dialogIsOpen() {
      return dialog.open === true || typeof dialog.hasAttribute === "function" && dialog.hasAttribute("open");
    }

    function controlIsUsable(element) {
      if (!element || element.disabled || typeof dialog.contains !== "function" || !dialog.contains(element)) return false;
      var candidate = element;
      while (candidate) {
        if (candidate.hidden) return false;
        if (candidate === dialog) return true;
        candidate = candidate.parentNode;
      }
      return false;
    }

    function fallbackTabControls() {
      return Array.prototype.slice.call(dialog.querySelectorAll("a[href],button,input,select,textarea,[tabindex]"))
        .filter(function (control) {
          return control.tabIndex >= 0 && controlIsUsable(control) &&
            (typeof control.getClientRects !== "function" || control.getClientRects().length > 0);
        });
    }

    function containFallbackFocus() {
      if (fallbackBackground && !controlIsUsable(documentObject.activeElement)) closeButton.focus();
    }

    function beginFallbackModal() {
      fallbackBackground = Array.prototype.slice.call(documentObject.body.children).filter(function (element) {
        return element !== dialog && !element.contains(dialog);
      }).map(function (element) {
        var saved = { element: element, inert: element.getAttribute("inert"), ariaHidden: element.getAttribute("aria-hidden") };
        element.setAttribute("inert", "");
        element.setAttribute("aria-hidden", "true");
        return saved;
      });
      dialog.setAttribute("aria-modal", "true");
    }

    function endFallbackModal() {
      var background = fallbackBackground;
      fallbackBackground = null;
      if (!background) return;
      background.forEach(function (saved) {
        if (saved.inert === null) saved.element.removeAttribute("inert");
        else saved.element.setAttribute("inert", saved.inert);
        if (saved.ariaHidden === null) saved.element.removeAttribute("aria-hidden");
        else saved.element.setAttribute("aria-hidden", saved.ariaHidden);
      });
      dialog.removeAttribute("aria-modal");
    }

    function blockFallbackBackground(event) {
      if (!fallbackBackground || dialog.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      // Keep the guard through click so a closing pointerdown cannot activate the page.
      if (event.type === "click") closeDialog();
    }

    if (!nativeDialog) {
      documentObject.addEventListener("focusin", containFallbackFocus, true);
      documentObject.addEventListener("pointerdown", blockFallbackBackground, true);
      documentObject.addEventListener("mousedown", blockFallbackBackground, true);
      documentObject.addEventListener("click", blockFallbackBackground, true);
    }

    function focusCandidates(keys) {
      if (!dialogIsOpen()) return false;
      for (var index = 0; index < keys.length; index += 1) {
        var candidate = focusControls[keys[index]];
        if (controlIsUsable(candidate) && typeof candidate.focus === "function") {
          candidate.focus();
          return true;
        }
      }
      return false;
    }

    function queueFocus(keys) {
      pendingFocusKeys = keys.slice();
    }

    function restoreFocusAfterRender(previousFocusKey) {
      if (pendingFocusKeys) {
        var requested = pendingFocusKeys;
        pendingFocusKeys = null;
        if (focusCandidates(requested)) return;
      }
      if (!controlIsUsable(documentObject.activeElement) && previousFocusKey) {
        focusCandidates([previousFocusKey, "toolbar:new", "dialog:close"]);
      }
    }

    function ruleByIdInEnvelope(localEnvelope, id) {
      return localEnvelope.rules.filter(function (rule) { return rule.id === id; })[0] || null;
    }

    function ruleById(id) {
      return ruleByIdInEnvelope(envelope, id);
    }

    function ruleRevision(rule) {
      return JSON.stringify(LOCAL_RULE_KEYS.map(function (key) { return rule[key]; }));
    }

    function currentMatches(rule) {
      var deals = snapshot && Array.isArray(snapshot.deals) ? snapshot.deals : [];
      return deals.filter(function (deal) { return matchesView(rule, deal); });
    }

    function storageOperation(callback) {
      try { return callback(); }
      catch (_error) { throw storageUnavailableError(); }
    }

    function fallbackDelay() {
      return new Promise(function (resolve) {
        if (typeof windowObject.setTimeout === "function") {
          windowObject.setTimeout(resolve, FALLBACK_LOCK_WAIT_MS);
        } else {
          Promise.resolve().then(resolve);
        }
      });
    }

    function mutationCheckpoint() {
      return new Promise(function (resolve) {
        if (typeof windowObject.queueMicrotask === "function") windowObject.queueMicrotask(resolve);
        else Promise.resolve().then(resolve);
      });
    }

    function parseFallbackLock(raw) {
      try {
        var value = JSON.parse(raw);
        if (!isPlainObject(value) || typeof value.id !== "string" || typeof value.token !== "string" ||
            typeof value.choosing !== "boolean" || !Number.isInteger(value.ticket) || value.ticket < 0 ||
            typeof value.holding !== "boolean") return null;
        return value;
      } catch (_error) {
        return null;
      }
    }

    function readFallbackLocks(storage) {
      if (typeof storage.key !== "function" || typeof storage.removeItem !== "function") {
        throw storageUnavailableError();
      }
      var length = storageOperation(function () { return storage.length; });
      if (!Number.isInteger(length) || length < 0) throw storageUnavailableError();
      var keys = [];
      for (var index = 0; index < length; index += 1) {
        var key = storageOperation(function () { return storage.key(index); });
        if (typeof key === "string" && key.indexOf(FALLBACK_LOCK_PREFIX) === 0) keys.push(key);
      }
      var locks = [];
      keys.forEach(function (key) {
        var raw = storageOperation(function () { return storage.getItem(key); });
        var lock = raw === null ? null : parseFallbackLock(raw);
        if (!lock) {
          storageOperation(function () { storage.removeItem(key); });
          return;
        }
        locks.push(lock);
      });
      return locks;
    }

    function writeFallbackLock(storage, record) {
      storageOperation(function () { storage.setItem(fallbackLockKey, JSON.stringify(record)); });
    }

    function removeFallbackLock(storage, token) {
      try {
        var current = parseFallbackLock(storage.getItem(fallbackLockKey));
        if (current && current.token === token) storage.removeItem(fallbackLockKey);
      } catch (_error) {}
    }

    function fallbackLockIsOwned(storage, token) {
      var current = storageOperation(function () {
        return parseFallbackLock(storage.getItem(fallbackLockKey));
      });
      return Boolean(current && current.token === token && current.holding);
    }

    function removeOwnFallbackLock() {
      try {
        var storage = getWindowLocalStorage(windowObject);
        var current = parseFallbackLock(storage.getItem(fallbackLockKey));
        if (current && current.id === fallbackLockId) removeFallbackLock(storage, current.token);
      } catch (_error) {}
    }

    async function withFallbackOriginLock(callback) {
      var storage = getWindowLocalStorage(windowObject);
      if (typeof storage.key !== "function" || typeof storage.removeItem !== "function") {
        throw storageUnavailableError();
      }
      while (true) {
        var token = fallbackLockId + "-" + String(++fallbackLockSequence);
        var record = {
          id: fallbackLockId,
          token: token,
          choosing: true,
          ticket: 0,
          holding: false,
        };
        writeFallbackLock(storage, record);
        var restart = false;
        var waitCount = 0;
        try {
          var locks = readFallbackLocks(storage);
          record.ticket = locks.reduce(function (maximum, lock) {
            return Math.max(maximum, lock.ticket);
          }, 0) + 1;
          record.choosing = false;
          writeFallbackLock(storage, record);
          while (true) {
            locks = readFallbackLocks(storage);
            var ownsTicket = locks.some(function (lock) { return lock.token === token; });
            if (!ownsTicket) {
              restart = true;
              break;
            }
            var blocked = locks.some(function (lock) {
              if (lock.token === token) return false;
              if (lock.choosing) return true;
              return lock.ticket > 0 && (lock.ticket < record.ticket ||
                lock.ticket === record.ticket && lock.id < record.id);
            });
            if (!blocked) break;
            waitCount += 1;
            if (waitCount >= FALLBACK_LOCK_MAX_WAITS) throw storageBusyError();
            await fallbackDelay();
          }
          if (!restart) {
            record.holding = true;
            writeFallbackLock(storage, record);
            return await callback(storage, function () {
              if (!fallbackLockIsOwned(storage, token)) throw storageBusyError();
            });
          }
        } finally {
          removeFallbackLock(storage, token);
        }
      }
    }

    function withOriginMutationLock(callback) {
      var locks = null;
      try { locks = windowObject.navigator && windowObject.navigator.locks; } catch (_error) {}
      if (locks && typeof locks.request === "function") {
        return locks.request(MUTATION_LOCK_NAME, { mode: "exclusive" }, function () {
          return callback(getWindowLocalStorage(windowObject), null);
        });
      }
      return withFallbackOriginLock(callback);
    }

    function queueMutation(callback) {
      var operation = mutationTail.then(function () {
        return withOriginMutationLock(callback);
      }, function () {
        return withOriginMutationLock(callback);
      });
      mutationTail = operation.then(function () {}, function () {});
      return operation;
    }

    function persistMutation(mutator, onCommitted) {
      return queueMutation(async function (storage, assertLockOwned) {
        var latest = readLocalEnvelopeState(storage);
        if (latest.unavailable) throw storageUnavailableError();
        if (latest.invalid && !invalidStoredState) {
          throw new TypeError("Saved Keep Tabs data changed and could not be read. Reload and try again.");
        }
        var previous = latest.invalid ? envelope : latest.envelope;
        var nextEnvelope = mutator(previous);
        await mutationCheckpoint();
        if (assertLockOwned) assertLockOwned();
        if (nextEnvelope === null) {
          envelope = previous;
          invalidStoredState = latest.invalid;
          mutationErrorMessage = "";
          return { changed: false, previous: previous, replacedInvalid: latest.invalid };
        }
        var validEnvelope = validateLocalEnvelope(nextEnvelope);
        var saved;
        try { saved = writeLocalEnvelope(storage, validEnvelope); }
        catch (_error) { throw storageUnavailableError(); }
        envelope = saved;
        invalidStoredState = false;
        mutationErrorMessage = "";
        var result = { changed: true, previous: previous, replacedInvalid: latest.invalid };
        if (typeof onCommitted === "function") result.followup = onCommitted(result);
        return result;
      });
    }

    function setValidation(message) {
      validation.textContent = message || "";
      validation.hidden = !message;
    }

    function reportMutationFailure(error, editorFailure) {
      var message = error && error.message ? error.message : STORAGE_UNAVAILABLE_MESSAGE;
      mutationErrorMessage = message;
      renderRules();
      if (editorFailure) {
        setValidation(message);
        validation.focus();
      }
    }

    function updatePushControls() {
      var supported = Boolean(notificationState && notificationState.supported);
      pushToggle.disabled = !supported;
      notifyInputs.forEach(function (input) { input.disabled = !supported || !pushToggle.checked; });
      notifyFieldset.disabled = !supported || !pushToggle.checked;
      pushNote.textContent = supported
        ? "Exact levels only. Turning on the Deal Bell may ask for notification permission."
        : "Web Push is unavailable here; local Keep Tabs views still work.";
    }

    function terminalSyncBlocked(projection, state) {
      return Boolean(projection && state && state.syncStatus === "error" &&
        TERMINAL_SYNC_ERROR_CODES[state.errorCode] &&
        remoteEnvelopesEqual(projection, state.desiredRadarRules));
    }

    function renderSyncState() {
      if (!notificationAdapter || !notificationState) {
        syncStatus.textContent = "Deal Bell sync is unavailable; local Keep Tabs views still work.";
        retryButton.hidden = true;
        updatePushControls();
        return;
      }
      var localProjection = invalidStoredState ? null : projectRemoteEnvelope(envelope);
      var localDiverged = Boolean(localProjection && (
        !remoteEnvelopesEqual(localProjection, notificationState.desiredRadarRules) ||
        !remoteEnvelopesEqual(localProjection, notificationState.acknowledgedRadarRules)
      ));
      var diverged = localDiverged ||
        !remoteEnvelopesEqual(notificationState.desiredRadarRules, notificationState.acknowledgedRadarRules);
      var terminalBlocked = terminalSyncBlocked(localProjection, notificationState);
      if (diverged || notificationState.syncStatus === "pending" || notificationState.syncStatus === "error") {
        syncStatus.textContent = "Deal Bell change pending \u2014 your previous notification settings may still be active.";
        retryButton.hidden = terminalBlocked;
      } else if (notificationState.enrolled && notificationState.desiredRadarRules.rules.length) {
        syncStatus.textContent = "Deal Bell is synced with Keep Tabs.";
        retryButton.hidden = true;
      } else {
        syncStatus.textContent = "Rules stay on this device until you turn on the Deal Bell.";
        retryButton.hidden = true;
      }
      retryButton.disabled = Boolean(notificationState.busy || terminalBlocked);
      saveButton.disabled = savingEditor || Boolean(notificationState.busy);
      updatePushControls();
    }

    function activateRule(rule, resetPage) {
      var ids = currentMatches(rule).map(function (deal) { return String(deal.thread_id); });
      app.setVisibleThreadIds(OWNER_ID, ids, { resetPage: resetPage });
    }

    function reconcileOwnedView() {
      if (viewOwner !== OWNER_ID) return;
      var active = ruleById(envelope.activeRuleId);
      if (active) activateRule(active, false);
      else app.clearVisibleThreadIds(OWNER_ID);
    }

    function refreshFromStorage() {
      try {
        var latest = readLocalEnvelopeState(getWindowLocalStorage(windowObject));
        if (latest.unavailable) throw storageUnavailableError();
        envelope = latest.envelope;
        invalidStoredState = latest.invalid;
        mutationErrorMessage = "";
        reconcileOwnedView();
      } catch (error) {
        mutationErrorMessage = error && error.message ? error.message : STORAGE_UNAVAILABLE_MESSAGE;
      }
      renderRules();
    }

    function createRuleControls(ruleId) {
      var item = createElement(documentObject, "li", "deal-radar-rule");
      item.setAttribute("data-radar-rule-id", ruleId);
      var copy = createElement(documentObject, "div", "deal-radar-rule-copy");
      var name = createElement(documentObject, "strong");
      var detail = createElement(documentObject, "span");
      var active = createElement(documentObject, "em", "", "Active view");
      copy.appendChild(name);
      copy.appendChild(detail);
      copy.appendChild(active);
      var actions = createElement(documentObject, "div", "deal-radar-rule-actions");
      var show = createElement(documentObject, "button", "deal-radar-secondary", "Show matches");
      show.type = "button";
      show.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":show");
      show.addEventListener("click", async function () {
        try {
          var selectedRule = null;
          var mutation = await persistMutation(function (latest) {
            selectedRule = ruleByIdInEnvelope(latest, ruleId);
            if (!selectedRule) return null;
            return { schemaVersion: 1, activeRuleId: selectedRule.id, rules: latest.rules };
          });
          if (!mutation.changed) {
            renderRules();
            return;
          }
          activateRule(selectedRule, true);
          renderRules();
        } catch (error) {
          reportMutationFailure(error, false);
        }
      });
      var edit = createElement(documentObject, "button", "deal-radar-secondary", "Edit");
      edit.type = "button";
      edit.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":edit");
      edit.addEventListener("click", function () {
        var rule = ruleById(ruleId);
        if (rule) openEditor(rule);
      });
      var remove = createElement(documentObject, "button", "deal-radar-danger", "Delete");
      remove.type = "button";
      remove.setAttribute("data-radar-focus-key", "rule:" + ruleId + ":delete");
      remove.addEventListener("click", function () {
        var rule = ruleById(ruleId);
        if (rule) return deleteRule(rule);
      });
      actions.appendChild(show);
      actions.appendChild(edit);
      actions.appendChild(remove);
      item.appendChild(copy);
      item.appendChild(actions);
      focusControls[focusKey(show)] = show;
      focusControls[focusKey(edit)] = edit;
      focusControls[focusKey(remove)] = remove;
      return { item: item, name: name, detail: detail, active: active };
    }

    function renderRules() {
      var previousFocusKey = focusKey(documentObject.activeElement);
      clearButton.hidden = viewOwner !== OWNER_ID;
      openButton.setAttribute("aria-pressed", viewOwner === OWNER_ID ? "true" : "false");
      if (mutationErrorMessage) stateNote.textContent = mutationErrorMessage;
      else if (invalidStoredState) stateNote.textContent = "Saved Keep Tabs data could not be read. Create a valid rule to replace it.";
      else if (!envelope.rules.length) stateNote.textContent = "No rules yet. Create one to filter the current deals.";
      else if (envelope.activeRuleId && viewOwner === null) stateNote.textContent = "Your Keep Tabs rule is saved, but its view is not active.";
      else if (envelope.activeRuleId && viewOwner !== OWNER_ID) stateNote.textContent = "Another feature is controlling the deal list. Your Keep Tabs rule is still saved.";
      else stateNote.textContent = envelope.rules.length + " of 5 rules saved.";
      newButton.disabled = envelope.rules.length >= 5;

      var liveRuleIds = Object.create(null);
      envelope.rules.forEach(function (rule) {
        liveRuleIds[rule.id] = true;
        var controls = ruleControls[rule.id];
        if (!controls) {
          controls = createRuleControls(rule.id);
          ruleControls[rule.id] = controls;
        }
        controls.name.textContent = rule.name;
        var count = currentMatches(rule).length;
        var detail = count + " current match" + (count === 1 ? "" : "es");
        if (rule.notifyAt.length) detail += " \u00b7 bell at " + rule.notifyAt.join(", ");
        controls.detail.textContent = detail;
        controls.active.hidden = !(envelope.activeRuleId === rule.id && viewOwner === OWNER_ID);
        ruleList.appendChild(controls.item);
      });
      Object.keys(ruleControls).forEach(function (ruleId) {
        if (liveRuleIds[ruleId]) return;
        var controls = ruleControls[ruleId];
        if (controls.item.parentNode) controls.item.parentNode.removeChild(controls.item);
        delete focusControls["rule:" + ruleId + ":show"];
        delete focusControls["rule:" + ruleId + ":edit"];
        delete focusControls["rule:" + ruleId + ":delete"];
        delete ruleControls[ruleId];
      });
      renderSyncState();
      restoreFocusAfterRender(previousFocusKey);
    }

    function openEditor(rule) {
      editorSession += 1;
      editorReturnFocusKey = focusKey(documentObject.activeElement) || "toolbar:new";
      editingId = rule ? rule.id : null;
      editingRuleRevision = rule ? ruleRevision(rule) : null;
      editorTitle.textContent = rule ? "Edit rule" : "New rule";
      nameInput.value = rule ? rule.name : "";
      keywordsInput.value = rule ? rule.keywords.join(", ") : "";
      storesInput.value = rule ? rule.stores.join(", ") : "";
      exclusionsInput.value = rule ? rule.excludeTerms.join(", ") : "";
      priceInput.value = rule && rule.maxSimplePriceCents !== null ? (rule.maxSimplePriceCents / 100).toFixed(2) : "";
      discountInput.value = rule && rule.minDiscountTenths !== null ? String(rule.minDiscountTenths / 10) : "";
      minHeatInput.value = rule ? rule.minHeat : "warming";
      pushToggle.checked = Boolean(rule && rule.notifyAt.length);
      notifyInputs.forEach(function (input) { input.checked = Boolean(rule && rule.notifyAt.indexOf(input.value) !== -1); });
      setValidation("");
      editor.hidden = false;
      updatePushControls();
      nameInput.focus();
    }

    function closeEditor(restoreMode) {
      editorSession += 1;
      editingId = null;
      editingRuleRevision = null;
      editor.hidden = true;
      setValidation("");
      if (restoreMode === false) return;
      var candidates = [editorReturnFocusKey, "toolbar:new", "dialog:close"];
      if (restoreMode === "after-render") queueFocus(candidates);
      else focusCandidates(candidates);
    }

    function priceCriterion() {
      var value = priceInput.value.trim();
      if (!value) return null;
      if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(value)) throw new TypeError("Enter a maximum price from 0 to 1,000,000 with up to two decimals.");
      var cents = Math.round(Number(value) * 100);
      if (!Number.isInteger(cents) || cents < 0 || cents > 100000000) throw new RangeError("Maximum price is out of range.");
      return cents;
    }

    function discountCriterion() {
      var value = discountInput.value.trim();
      if (!value) return null;
      var numeric = Number(value);
      var tenths = Math.round(numeric * 10);
      if (!Number.isFinite(numeric) || tenths < 1 || tenths > 1000 || Math.abs(numeric * 10 - tenths) > 0.000001) {
        throw new RangeError("Minimum discount must be 0.1% to 100.0% in tenths.");
      }
      return tenths;
    }

    async function syncRemoteEnvelope(projection, allowPermissionPrompt) {
      if (!notificationAdapter) return null;
      try {
        await notificationAdapter.saveRadarRules(projection, {
          allowPermissionPrompt: Boolean(allowPermissionPrompt),
        });
      } catch (_error) {}
      notificationState = notificationAdapter.getPublicState();
      renderSyncState();
      return notificationState;
    }

    async function syncRemoteConverged(projection, allowPermissionPrompt) {
      await syncRemoteEnvelope(projection, allowPermissionPrompt);
      var latest;
      try { latest = readLocalEnvelopeState(getWindowLocalStorage(windowObject)); }
      catch (_error) { return notificationState; }
      if (latest.invalid || latest.unavailable) return notificationState;
      envelope = latest.envelope;
      invalidStoredState = false;
      mutationErrorMessage = "";
      reconcileOwnedView();
      renderRules();
      var latestProjection = projectRemoteEnvelope(latest.envelope);
      if (remoteEnvelopesEqual(projection, latestProjection)) return notificationState;
      return await syncRemoteConverged(latestProjection, false);
    }

    function syncRemote(allowPermissionPrompt) {
      return syncRemoteConverged(projectRemoteEnvelope(envelope), allowPermissionPrompt);
    }

    async function retryRemoteSync() {
      var token = ++retryFocusToken;
      var ownsFocus = documentObject.activeElement === retryButton && dialogIsOpen();
      if (ownsFocus && typeof syncStatus.focus === "function") syncStatus.focus();
      await syncRemote(false);
      if (!ownsFocus || token !== retryFocusToken || !dialogIsOpen() ||
          documentObject.activeElement !== syncStatus) return;
      if (!retryButton.hidden && !retryButton.disabled && typeof retryButton.focus === "function") {
        retryButton.focus();
      }
    }

    function retryCurrentRemoteSync() {
      if (invalidStoredState) return;
      var projection = projectRemoteEnvelope(envelope);
      if (!terminalSyncBlocked(projection, notificationState)) retryRemoteSync();
    }

    async function saveEditor() {
      if (savingEditor) return;
      var savedEditingId = editingId;
      var savedEditingRuleRevision = editingRuleRevision;
      var savedEditorSession = editorSession;
      try {
        var notifyAt = pushToggle.checked ? HEATS.filter(function (heat) {
          return notifyInputs.some(function (input) { return input.value === heat && input.checked; });
        }) : [];
        if (pushToggle.checked && !notifyAt.length) notifyAt = [minHeatInput.value];
        var rule = {
          id: savedEditingId || generateUuid(windowObject),
          name: nameInput.value.trim(),
          keywords: parseTerms(keywordsInput.value),
          stores: parseTerms(storesInput.value),
          excludeTerms: parseTerms(exclusionsInput.value),
          maxSimplePriceCents: priceCriterion(),
          minDiscountTenths: discountCriterion(),
          minHeat: minHeatInput.value,
          notifyAt: notifyAt,
        };
        validateCommonRule(rule, LOCAL_RULE_KEYS, true);
        savingEditor = true;
        saveButton.disabled = true;
        var priorRule = null;
        var mutation = await persistMutation(function (latest) {
          priorRule = savedEditingId ? ruleByIdInEnvelope(latest, savedEditingId) : null;
          if (savedEditingId && !priorRule) {
            throw new Error("This rule was deleted in another tab. Close the editor and try again.");
          }
          if (priorRule && ruleRevision(priorRule) !== savedEditingRuleRevision) {
            throw new Error("This rule changed in another tab. Close the editor and reopen it before saving.");
          }
          var rules = latest.rules.slice();
          if (savedEditingId) {
            rules = rules.map(function (candidate) { return candidate.id === savedEditingId ? rule : candidate; });
          } else {
            if (rules.length >= 5) throw new RangeError("You can save at most five rules.");
            rules.push(rule);
          }
          return { schemaVersion: 1, activeRuleId: latest.activeRuleId, rules: rules };
        }, function (result) {
          var oldRemote = projectRemoteEnvelope(result.previous);
          var newRemote = projectRemoteEnvelope(envelope);
          var adapterMismatch = Boolean(notificationState && (
            !remoteEnvelopesEqual(newRemote, notificationState.desiredRadarRules) ||
            !remoteEnvelopesEqual(newRemote, notificationState.acknowledgedRadarRules)
          ));
          var terminalUnchanged = terminalSyncBlocked(newRemote, notificationState);
          if (!terminalUnchanged && (
            !remoteEnvelopesEqual(oldRemote, newRemote) || result.replacedInvalid && adapterMismatch
          )) {
            var firstEnable = Boolean(rule.notifyAt.length && (!priorRule || !priorRule.notifyAt.length));
            return syncRemoteConverged(newRemote, firstEnable);
          }
          return null;
        });
        reconcileOwnedView();
        if (editorSession === savedEditorSession) closeEditor("after-render");
        renderRules();
        if (mutation.followup) mutation.followup.catch(function () {});
      } catch (error) {
        reportMutationFailure(error, editorSession === savedEditorSession);
      } finally {
        savingEditor = false;
        saveButton.disabled = Boolean(notificationState && notificationState.busy);
      }
    }

    async function deleteRule(rule) {
      if (typeof windowObject.confirm === "function" && !windowObject.confirm("Delete \"" + rule.name + "\"?")) return;
      try {
        var wasActive = false;
        var nextRule = null;
        var mutation = await persistMutation(function (latest) {
          var currentRule = ruleByIdInEnvelope(latest, rule.id);
          if (!currentRule) return null;
          wasActive = latest.activeRuleId === rule.id;
          var ruleIndex = latest.rules.indexOf(currentRule);
          nextRule = latest.rules[ruleIndex + 1] || latest.rules[ruleIndex - 1] || null;
          return {
            schemaVersion: 1,
            activeRuleId: wasActive ? null : latest.activeRuleId,
            rules: latest.rules.filter(function (candidate) { return candidate.id !== rule.id; }),
          };
        }, function (result) {
          var oldRemote = projectRemoteEnvelope(result.previous);
          var newRemote = projectRemoteEnvelope(envelope);
          return remoteEnvelopesEqual(oldRemote, newRemote) ? null : syncRemoteConverged(newRemote, false);
        });
        if (!mutation.changed) {
          renderRules();
          return;
        }
        var restoreDeleteFocus = focusKey(documentObject.activeElement) === "rule:" + rule.id + ":delete" ||
          editingId === rule.id && editor.contains(documentObject.activeElement);
        if (restoreDeleteFocus) {
          queueFocus([
            nextRule ? "rule:" + nextRule.id + ":delete" : "toolbar:new",
            "toolbar:new",
            "dialog:close",
          ]);
        }
        if (editingId === rule.id) closeEditor(false);
        reconcileOwnedView();
        renderRules();
        if (mutation.followup) mutation.followup.catch(function () {});
      } catch (error) {
        reportMutationFailure(error, false);
      }
    }

    function closeDialog() {
      if (nativeDialog) dialog.close();
      else {
        dialog.removeAttribute("open");
        dialog.hidden = true;
        endFallbackModal();
      }
      if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus();
    }

    openButton.addEventListener("click", function () {
      if (!nativeDialog && fallbackBackground) return;
      refreshFromStorage();
      returnFocus = documentObject.activeElement || openButton;
      if (nativeDialog) dialog.showModal();
      else {
        dialog.hidden = false;
        dialog.setAttribute("open", "");
      }
      closeButton.focus();
      if (!nativeDialog) beginFallbackModal();
    });
    closeButton.addEventListener("click", closeDialog);
    dialog.addEventListener("close", function () {
      if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus();
    });
    dialog.addEventListener("keydown", function (event) {
      if (!nativeDialog && dialogIsOpen() && (event.key === "Escape" || event.key === "Esc")) {
        event.preventDefault();
        closeDialog();
      } else if (!nativeDialog && fallbackBackground && event.key === "Tab") {
        var controls = fallbackTabControls();
        var index = controls.indexOf(documentObject.activeElement);
        if (index === -1 || event.shiftKey && index === 0 || !event.shiftKey && index === controls.length - 1) {
          event.preventDefault();
          ((event.shiftKey ? controls[controls.length - 1] : controls[0]) || closeButton).focus();
        }
      }
    });
    dialog.addEventListener("click", function (event) { if (event.target === dialog) closeDialog(); });
    newButton.addEventListener("click", function () { openEditor(null); });
    cancelButton.addEventListener("click", closeEditor);
    saveButton.addEventListener("click", function () { return saveEditor(); });
    clearButton.addEventListener("click", async function () {
      try {
        await persistMutation(function (latest) {
          return { schemaVersion: 1, activeRuleId: null, rules: latest.rules };
        });
        app.clearVisibleThreadIds(OWNER_ID);
        renderRules();
      } catch (error) {
        reportMutationFailure(error, false);
      }
    });
    pushToggle.addEventListener("change", function () {
      if (pushToggle.checked && !notifyInputs.some(function (input) { return input.checked; })) {
        notifyInputs.forEach(function (input) { input.checked = input.value === minHeatInput.value; });
      }
      updatePushControls();
    });
    retryButton.addEventListener("click", retryCurrentRemoteSync);
    if (typeof windowObject.addEventListener === "function") {
      windowObject.addEventListener("storage", function (event) {
        if (!event || event.key !== STORAGE_KEY && event.key !== null) return;
        try {
          if (event.storageArea && event.storageArea !== getWindowLocalStorage(windowObject)) return;
        } catch (_error) {}
        refreshFromStorage();
      });
      windowObject.addEventListener("pagehide", removeOwnFallbackLock);
    }

    app.subscribeViewOwner(function (owner) {
      viewOwner = owner;
      renderRules();
    });
    app.subscribeSnapshots(function (nextSnapshot) {
      snapshot = nextSnapshot;
      var active = ruleById(envelope.activeRuleId);
      if (active && (viewOwner === OWNER_ID || (restoringView && viewOwner === null))) activateRule(active, false);
      restoringView = false;
      renderRules();
    });
    if (notificationAdapter) {
      notificationAdapter.subscribeState(function (nextState) {
        notificationState = nextState;
        renderSyncState();
        if (!startupSyncAttempted && !invalidStoredState) {
          startupSyncAttempted = true;
          var desired = projectRemoteEnvelope(envelope);
          var terminalUnchanged = terminalSyncBlocked(desired, nextState);
          if (!terminalUnchanged && (
            !remoteEnvelopesEqual(desired, nextState.desiredRadarRules) ||
            !remoteEnvelopesEqual(desired, nextState.acknowledgedRadarRules)
          )) syncRemote(false);
        }
      });
    }
    renderRules();
  }

  var publicApi = {
    HEATS: HEATS.slice(),
    STORAGE_KEY: STORAGE_KEY,
    matchesContent: matchesContent,
    matchesNotification: matchesNotification,
    matchesView: matchesView,
    normalizeRadarText: normalizeRadarText,
    isJsonbCompatibleText: isJsonbCompatibleText,
    jsonbTextByteLength: jsonbTextByteLength,
    parseSimplePriceCents: parseSimplePriceCents,
    parseTerms: parseTerms,
    projectRemoteEnvelope: projectRemoteEnvelope,
    readLocalEnvelope: readLocalEnvelope,
    remoteEnvelopesEqual: remoteEnvelopesEqual,
    utf8ByteLength: utf8ByteLength,
    validateLocalEnvelope: validateLocalEnvelope,
    validateRemoteEnvelope: validateRemoteEnvelope,
    writeLocalEnvelope: writeLocalEnvelope,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = publicApi;
  if (root && root.document) initializeRadar(root);
})(typeof window !== "undefined" ? window : null);
