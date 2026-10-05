(function initializeMomentumStory(root, factory) {
  var implementation = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = implementation;
  }
  if (root && root.document) {
    implementation.install(root);
  }
})(typeof window !== "undefined" ? window : null, function createMomentumStory() {
  "use strict";

  var SVG_NAMESPACE = "http://www.w3.org/2000/svg";
  var BUCKET_COUNT = 16;
  var VIEWBOX_WIDTH = 160;
  var VIEWBOX_HEIGHT = 64;
  var PADDING = 4;
  var BASELINE_Y = 52;
  var MIN_POSITIVE_SCALE = 5;
  var MIN_NEGATIVE_SCALE = 1;
  var SCALE_PERCENTILE = 0.9;
  var SAFE_INTEGER_LIMIT = 9007199254740991;
  var titleSequence = 0;

  function isSafeInteger(value) {
    return typeof value === "number"
      && isFinite(value)
      && Math.floor(value) === value
      && Math.abs(value) <= SAFE_INTEGER_LIMIT;
  }

  function readSparklineVotes(deal) {
    if (!deal || typeof deal !== "object" || Array.isArray(deal)) return null;
    if (!isSafeInteger(deal.votes)) return null;

    var story = deal.momentum_story;
    if (!story || typeof story !== "object" || Array.isArray(story)) return null;
    var keys = Object.keys(story);
    if (keys.length !== 1 || keys[0] !== "sparkline_votes") return null;

    var values = story.sparkline_votes;
    if (!Array.isArray(values) || values.length !== BUCKET_COUNT) return null;
    for (var index = 0; index < values.length; index += 1) {
      if (values[index] !== null && !isSafeInteger(values[index])) return null;
    }
    if (values[BUCKET_COUNT - 1] !== deal.votes) return null;
    return values;
  }

  function deriveIntervalSeries(values) {
    if (!Array.isArray(values) || values.length !== BUCKET_COUNT) return null;

    var observed = [];
    var index;
    for (index = 0; index < values.length; index += 1) {
      var value = values[index];
      if (value === null) continue;
      if (!isSafeInteger(value)) return null;
      observed.push({ index: index, value: value });
    }
    if (observed.length < 2) return null;

    var intervals = [];
    for (index = 1; index < values.length; index += 1) {
      if (values[index - 1] === null || values[index] === null) continue;
      var change = values[index] - values[index - 1];
      if (!isFinite(change)) return null;
      intervals.push({ index: index, change: change });
    }
    if (!intervals.length) return null;

    var latestInterval = intervals[intervals.length - 1];
    var latestChangeExact = null;
    if (!isSafeInteger(latestInterval.change) && typeof BigInt === "function") {
      latestChangeExact = String(BigInt(values[latestInterval.index]) - BigInt(values[latestInterval.index - 1]));
    }

    return {
      firstValue: observed[0].value,
      latestValue: observed[observed.length - 1].value,
      observedCount: observed.length,
      intervals: intervals,
      latestChangeExact: latestChangeExact,
    };
  }

  function percentileScale(values, minimum) {
    if (!values.length) return minimum;
    var sorted = values.slice().sort(function sortNumbers(left, right) {
      return left - right;
    });
    var percentileIndex = Math.max(0, Math.ceil(sorted.length * SCALE_PERCENTILE) - 1);
    return Math.max(minimum, sorted[percentileIndex]);
  }

  function buildSharedScale(seriesList) {
    var positive = [];
    var negative = [];
    if (!Array.isArray(seriesList)) seriesList = [];
    for (var seriesIndex = 0; seriesIndex < seriesList.length; seriesIndex += 1) {
      var derived = deriveIntervalSeries(seriesList[seriesIndex]);
      if (!derived) continue;
      for (var intervalIndex = 0; intervalIndex < derived.intervals.length; intervalIndex += 1) {
        var change = derived.intervals[intervalIndex].change;
        if (change > 0) positive.push(change);
        if (change < 0) negative.push(Math.abs(change));
      }
    }
    return {
      positive: percentileScale(positive, MIN_POSITIVE_SCALE),
      negative: percentileScale(negative, MIN_NEGATIVE_SCALE),
    };
  }

  function yForChange(change, scale) {
    if (change >= 0) {
      var positiveRatio = Math.min(change / scale.positive, 1);
      return BASELINE_Y - positiveRatio * (BASELINE_Y - PADDING);
    }
    var negativeRatio = Math.min(Math.abs(change) / scale.negative, 1);
    return BASELINE_Y + negativeRatio * (VIEWBOX_HEIGHT - PADDING - BASELINE_Y);
  }

  function buildChartModel(values, sharedScale) {
    var derived = deriveIntervalSeries(values);
    if (!derived) return null;

    var scale = sharedScale;
    if (
      !scale
      || typeof scale !== "object"
      || !isFinite(scale.positive)
      || scale.positive <= 0
      || !isFinite(scale.negative)
      || scale.negative <= 0
    ) {
      scale = buildSharedScale([values]);
    }

    var usableWidth = VIEWBOX_WIDTH - 2 * PADDING;
    var firstIntervalIndex = derived.intervals[0].index;
    var lastIntervalIndex = derived.intervals[derived.intervals.length - 1].index;
    var intervalSpan = lastIntervalIndex - firstIntervalIndex;
    var intervals = [];
    var intervalByIndex = Object.create(null);
    var minimumChange = Infinity;
    var maximumChange = -Infinity;
    for (var index = 0; index < derived.intervals.length; index += 1) {
      var rawInterval = derived.intervals[index];
      var x = intervalSpan === 0
        ? VIEWBOX_WIDTH / 2
        : PADDING + ((rawInterval.index - firstIntervalIndex) / intervalSpan) * usableWidth;
      var y = yForChange(rawInterval.change, scale);
      if (!isFinite(x) || !isFinite(y)) return null;
      var interval = {
        index: rawInterval.index,
        change: rawInterval.change,
        x: x,
        y: y,
      };
      intervals.push(interval);
      intervalByIndex[interval.index] = interval;
      if (interval.change < minimumChange) minimumChange = interval.change;
      if (interval.change > maximumChange) maximumChange = interval.change;
    }

    var segments = [];
    var segment = [];
    for (index = 1; index < BUCKET_COUNT; index += 1) {
      if (!intervalByIndex[index]) {
        if (segment.length) segments.push(segment);
        segment = [];
      } else {
        segment.push(intervalByIndex[index]);
      }
    }
    if (segment.length) segments.push(segment);

    return {
      baselineY: BASELINE_Y,
      firstValue: derived.firstValue,
      intervalCount: intervals.length,
      intervals: intervals,
      latestChange: intervals[intervals.length - 1].change,
      latestChangeExact: derived.latestChangeExact,
      latestValue: derived.latestValue,
      maximumChange: maximumChange,
      minimumChange: minimumChange,
      observedCount: derived.observedCount,
      segments: segments,
    };
  }

  function formatCoordinate(value) {
    var rounded = Math.round(value * 100) / 100;
    return String(rounded === 0 ? 0 : rounded);
  }

  function signedNumber(value) {
    return (value > 0 ? "+" : "") + String(value);
  }

  function accessibleTitle(model) {
    var tallyWord = Math.abs(model.latestChange) === 1 ? "tally" : "tallies";
    var hasExactChange = typeof model.latestChangeExact === "string";
    var change = hasExactChange ? model.latestChangeExact : model.latestChange;
    var approximation = hasExactChange || isSafeInteger(model.latestChange) ? "" : "about ";
    return "Vote gain cadence over up to 8 hours: total votes moved from "
      + model.firstValue
      + " to "
      + model.latestValue
      + "; most recent observed interval changed by "
      + approximation
      + signedNumber(change)
      + " "
      + tallyWord
      + "; "
      + model.intervalCount
      + " of 15 intervals observed.";
  }

  function monotoneTangents(segment) {
    if (segment.length < 2) return [0];

    var slopes = [];
    var tangents = [];
    var index;
    for (index = 0; index < segment.length - 1; index += 1) {
      slopes.push((segment[index + 1].y - segment[index].y) / (segment[index + 1].x - segment[index].x));
    }

    tangents[0] = slopes[0];
    for (index = 1; index < segment.length - 1; index += 1) {
      tangents[index] = slopes[index - 1] * slopes[index] <= 0
        ? 0
        : (slopes[index - 1] + slopes[index]) / 2;
    }
    tangents[segment.length - 1] = slopes[slopes.length - 1];

    for (index = 0; index < slopes.length; index += 1) {
      if (slopes[index] === 0) {
        tangents[index] = 0;
        tangents[index + 1] = 0;
        continue;
      }
      var firstRatio = tangents[index] / slopes[index];
      var secondRatio = tangents[index + 1] / slopes[index];
      var ratioLength = firstRatio * firstRatio + secondRatio * secondRatio;
      if (ratioLength > 9) {
        var scale = 3 / Math.sqrt(ratioLength);
        tangents[index] = scale * firstRatio * slopes[index];
        tangents[index + 1] = scale * secondRatio * slopes[index];
      }
    }
    return tangents;
  }

  function smoothCurveCommands(segment) {
    var commands = [
      "M " + formatCoordinate(segment[0].x) + " " + formatCoordinate(segment[0].y),
    ];
    if (segment.length < 2) return commands;

    var tangents = monotoneTangents(segment);
    for (var index = 0; index < segment.length - 1; index += 1) {
      var point = segment[index];
      var nextPoint = segment[index + 1];
      var width = nextPoint.x - point.x;
      var minimumY = Math.min(point.y, nextPoint.y);
      var maximumY = Math.max(point.y, nextPoint.y);
      var firstControlY = Math.max(minimumY, Math.min(maximumY, point.y + tangents[index] * width / 3));
      var secondControlY = Math.max(minimumY, Math.min(maximumY, nextPoint.y - tangents[index + 1] * width / 3));
      commands.push(
        "C "
          + formatCoordinate(point.x + width / 3)
          + " "
          + formatCoordinate(firstControlY)
          + " "
          + formatCoordinate(nextPoint.x - width / 3)
          + " "
          + formatCoordinate(secondControlY)
          + " "
          + formatCoordinate(nextPoint.x)
          + " "
          + formatCoordinate(nextPoint.y),
      );
    }
    return commands;
  }

  function smoothLineCommands(segment) {
    return smoothCurveCommands(segment).join(" ");
  }

  function smoothAreaCommands(segment, baselineY) {
    var curve = smoothCurveCommands(segment);
    var commands = [
      "M " + formatCoordinate(segment[0].x) + " " + formatCoordinate(baselineY),
      "L " + formatCoordinate(segment[0].x) + " " + formatCoordinate(segment[0].y),
    ].concat(curve.slice(1));
    commands.push("L " + formatCoordinate(segment[segment.length - 1].x) + " " + formatCoordinate(baselineY));
    commands.push("Z");
    return commands.join(" ");
  }

  function createChart(documentObject, model, version) {
    titleSequence += 1;
    var titleId = "momentum-story-title-" + titleSequence;
    var svg = documentObject.createElementNS(SVG_NAMESPACE, "svg");
    svg.setAttribute("class", "momentum-story");
    svg.setAttribute("viewBox", "0 0 " + VIEWBOX_WIDTH + " " + VIEWBOX_HEIGHT);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("role", "img");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("aria-labelledby", titleId);
    svg.setAttribute("data-momentum-version", typeof version === "string" ? version : "");

    var title = documentObject.createElementNS(SVG_NAMESPACE, "title");
    title.setAttribute("id", titleId);
    title.textContent = accessibleTitle(model);
    svg.appendChild(title);

    var gradientId = "momentum-story-fill-" + titleSequence;
    var definitions = documentObject.createElementNS(SVG_NAMESPACE, "defs");
    var gradient = documentObject.createElementNS(SVG_NAMESPACE, "linearGradient");
    gradient.setAttribute("id", gradientId);
    gradient.setAttribute("x1", "0");
    gradient.setAttribute("x2", "0");
    gradient.setAttribute("y1", String(PADDING));
    gradient.setAttribute("y2", String(BASELINE_Y));
    gradient.setAttribute("gradientUnits", "userSpaceOnUse");
    var strongStop = documentObject.createElementNS(SVG_NAMESPACE, "stop");
    strongStop.setAttribute("class", "momentum-story-fill-start");
    strongStop.setAttribute("offset", "0%");
    var faintStop = documentObject.createElementNS(SVG_NAMESPACE, "stop");
    faintStop.setAttribute("class", "momentum-story-fill-end");
    faintStop.setAttribute("offset", "100%");
    gradient.appendChild(strongStop);
    gradient.appendChild(faintStop);
    definitions.appendChild(gradient);
    svg.appendChild(definitions);

    var baseline = documentObject.createElementNS(SVG_NAMESPACE, "line");
    baseline.setAttribute("class", "momentum-story-baseline");
    baseline.setAttribute("x1", String(PADDING));
    baseline.setAttribute("x2", String(VIEWBOX_WIDTH - PADDING));
    baseline.setAttribute("y1", String(BASELINE_Y));
    baseline.setAttribute("y2", String(BASELINE_Y));
    baseline.setAttribute("vector-effect", "non-scaling-stroke");
    svg.appendChild(baseline);

    for (var segmentIndex = 0; segmentIndex < model.segments.length; segmentIndex += 1) {
      var segment = model.segments[segmentIndex];
      var area = documentObject.createElementNS(SVG_NAMESPACE, "path");
      area.setAttribute("class", "momentum-story-area");
      area.setAttribute("d", smoothAreaCommands(segment, model.baselineY));
      area.setAttribute("fill", "url(#" + gradientId + ")");
      svg.appendChild(area);

      var path = documentObject.createElementNS(SVG_NAMESPACE, "path");
      path.setAttribute("class", "momentum-story-line");
      path.setAttribute("d", smoothLineCommands(segment));
      path.setAttribute("vector-effect", "non-scaling-stroke");
      svg.appendChild(path);

      var firstSample = segment[0];
      var lastSample = segment[segment.length - 1];
      var endpoints = firstSample === lastSample ? [firstSample] : [firstSample, lastSample];
      for (var endpointIndex = 0; endpointIndex < endpoints.length; endpointIndex += 1) {
        var sample = endpoints[endpointIndex];
        var circle = documentObject.createElementNS(SVG_NAMESPACE, "circle");
        var pointClass = endpointIndex === 0 ? "momentum-story-point momentum-story-point-start" : "momentum-story-point momentum-story-point-end";
        if (endpoints.length === 1) pointClass += " momentum-story-point-end";
        circle.setAttribute("class", pointClass);
        circle.setAttribute("cx", formatCoordinate(sample.x));
        circle.setAttribute("cy", formatCoordinate(sample.y));
        circle.setAttribute("r", endpointIndex === 0 && endpoints.length > 1 ? "1.45" : "2.1");
        circle.setAttribute("vector-effect", "non-scaling-stroke");
        svg.appendChild(circle);
      }
    }

    return svg;
  }

  function removeChart(ticket) {
    var existing = ticket.querySelector(".momentum-story");
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }

  function enhanceRenderedCards(container, snapshot, documentObject) {
    if (!container || !snapshot || !Array.isArray(snapshot.deals) || !documentObject) return;

    var storiesByThread = Object.create(null);
    var seriesForScale = [];
    for (var dealIndex = 0; dealIndex < snapshot.deals.length; dealIndex += 1) {
      var deal = snapshot.deals[dealIndex];
      if (!deal || typeof deal.thread_id !== "string") continue;
      var storyValues = readSparklineVotes(deal);
      if (!storyValues) continue;
      storiesByThread[deal.thread_id] = storyValues;
      seriesForScale.push(storyValues);
    }
    var sharedScale = buildSharedScale(seriesForScale);

    var tickets = container.querySelectorAll("article.ticket[data-thread-id]");
    for (var ticketIndex = 0; ticketIndex < tickets.length; ticketIndex += 1) {
      var ticket = tickets[ticketIndex];
      var existing = ticket.querySelector(".momentum-story");
      var values = storiesByThread[ticket.getAttribute("data-thread-id")];
      var model = values ? buildChartModel(values, sharedScale) : null;

      if (!model) {
        if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
        continue;
      }
      if (
        existing
        && existing.getAttribute("data-momentum-version") === snapshot.version
      ) {
        continue;
      }

      removeChart(ticket);
      var rateRow = ticket.querySelector(".ticket-rate-row");
      if (!rateRow) continue;
      var chart = createChart(documentObject, model, snapshot.version);
      rateRow.appendChild(chart);
    }
  }

  function reportFailure(rootObject, error) {
    if (rootObject.console && typeof rootObject.console.error === "function") {
      rootObject.console.error("Momentum Story enhancement failed.", error);
    }
  }

  function ensureStyles(documentObject) {
    if (documentObject.getElementById("momentum-story-styles")) return;
    var link = documentObject.createElement("link");
    link.setAttribute("id", "momentum-story-styles");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", "/features/momentum-story.css");
    documentObject.head.appendChild(link);
  }

  function install(rootObject) {
    var application = rootObject && rootObject.DealsVelocityApp;
    var documentObject = rootObject && rootObject.document;
    var container = documentObject && documentObject.querySelector("#deals-list");
    if (
      !application
      || typeof application.subscribeSnapshots !== "function"
      || !documentObject
      || !container
    ) {
      return { installed: false };
    }

    ensureStyles(documentObject);
    var currentSnapshot = null;
    var render = function renderMomentum(snapshot) {
      currentSnapshot = snapshot;
      try {
        enhanceRenderedCards(container, snapshot, documentObject);
      } catch (error) {
        reportFailure(rootObject, error);
      }
    };
    var unsubscribe = application.subscribeSnapshots(render);
    var observer = null;
    if (typeof rootObject.MutationObserver === "function") {
      observer = new rootObject.MutationObserver(function handleTicketMutation() {
        if (!currentSnapshot) return;
        try {
          enhanceRenderedCards(container, currentSnapshot, documentObject);
        } catch (error) {
          reportFailure(rootObject, error);
        }
      });
      observer.observe(container, { childList: true, subtree: true });
    }

    return { installed: true, observer: observer, unsubscribe: unsubscribe };
  }

  return {
    accessibleTitle: accessibleTitle,
    buildChartModel: buildChartModel,
    buildSharedScale: buildSharedScale,
    enhanceRenderedCards: enhanceRenderedCards,
    install: install,
    readSparklineVotes: readSparklineVotes,
  };
});
