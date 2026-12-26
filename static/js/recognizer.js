/* RxSuite handwriting recognition engines — CNN + personal profile + Tesseract
 * Requires (optional but recommended for best accuracy):
 *   /static/data/hw_cnn_weights.json
 *   /static/data/handwriting_archive.json
 * Bundled offline OCR:
 *   /static/vendor/tesseract/*
 * Exposes window.RxRecognizer
 */
(function (global) {
  "use strict";
  var GRID_SIZE = 40;
  var MAX_SAMPLES_PER_CHAR = 20;
  var PERSONAL_BOOST = 1.25;

  // ─── Unified acceptance model (single, explicit pattern for the 3
  //     library-based engines) ───
  // Every LIBRARY-BASED engine (personal handwriting profile, CNN,
  // Tesseract) computes its own raw confidence on its own native scale —
  // they are not directly comparable. SIMILARITY_CALIBRATION maps each
  // engine's raw score onto one shared 0..1 "similarity" scale, anchored so
  // that the score each engine has always needed to be trustworthy lands at
  // exactly MIN_SIMILARITY. This is the single rule finalize() applies to
  // every candidate from every library-based engine — no per-branch magic
  // numbers:
  //
  // The geometry engine is NOT part of this model and is never allowed to
  // independently produce a committed letter (see finalize() below for why:
  // its confidence numbers are hand-picked per shape rule, not a measured
  // similarity to anything, and meaningless scribbles satisfy those rules
  // often enough that including it here let random ink get "recognized").
  //   1. Convert every engine's guess to a similarity on this shared scale.
  //   2. Throw away anything below MIN_SIMILARITY — a shape that resembles
  //      no trained character well enough is left unrecognized, never
  //      guessed. Meaningless strokes fail this everywhere.
  //   3. Among what's left, take the single highest similarity — "nearest
  //      pattern wins".
  //   4. Handwriting (the doctor's own trained samples) gets priority: its
  //      similarity is weighted up before the comparison in step 3, so it
  //      wins ties and close calls against the generic CNN/geometry/OCR
  //      guesses, matching how a human reader would trust a familiar hand
  //      over a stranger's guess.
  var MIN_SIMILARITY = 0.70;
  var SIMILARITY_CALIBRATION = {
    // Recalibrated: 0.22 was set as if matchProfileGrid's minAccept floor
    // (~0.17-0.31 on the fuzzyGridScore scale) were the "safe to accept"
    // score, but that floor is deliberately low (it accepts weak matches
    // when the margin against other shapes is wide). Anchoring there meant
    // almost anything matchProfileGrid accepted internally mapped to
    // similarity >= MIN_SIMILARITY, so the 70% floor never actually
    // rejected anything for this engine. 0.50 sits above that floor.
    profile: 0.50,     // calibrated so a merely-acceptable profile match doesn't auto-clear 70%
    // cnn had the exact same flaw as profile above: its anchor was set
    // barely above its own permissive "still worth considering" floor —
    // see the `>= 0.12` softmax check in recognizeWithCnn. That meant
    // meaningless scribbles routinely scored a low-confidence guess that
    // cleared MIN_SIMILARITY on its own. Anchor raised well above the
    // engine's internal floor so only genuinely confident guesses clear 70%.
    cnn: 0.45,          // softmax prob for a guess actually worth trusting (floor for even considering one is 0.12)
    tesseract: 0.50     // Tesseract's own confidence/100 the OCR branch always required
    // NOTE: geometry is intentionally absent here — see finalize() and the
    // block comment above. It is never scored against MIN_SIMILARITY as an
    // independent candidate; it only corrects an already-accepted I/l/1/|
    // guess from another engine (see finalize()).
  };
  function toSimilarity(engineName, rawConf) {
    var anchor = SIMILARITY_CALIBRATION[engineName] || 0.5;
    if (!rawConf || rawConf <= 0) return 0;
    return Math.max(0, Math.min(0.97, (rawConf / anchor) * MIN_SIMILARITY));
  }

  var api = global.RxApi || function (url, opts) {
    opts = opts || {};
    return fetch(url, Object.assign({ headers: { "Content-Type": "application/json" } }, opts))
      .then(function (r) { return r.json().then(function (j) {
        if (!r.ok) throw new Error((j && j.error) || r.statusText); return j;
      }); });
  };
  var toast = function (m, t) { if (global.RxToast) global.RxToast(m, t); else console.log(m); };

  // ─── Local Tesseract (bundled under /static/vendor) + profile matcher ───
  var _tessWorker = null;
  var _tessReady = null;
  var _profileCache = null; // { char: [ Float32Array normalized 32x32 ] }
  var _profileCachePromise = null; // memoizes loadProfileTemplates() below

  // ─── Character-class lock (numbers-only / letters-only toggle) ───
  // null/"" = no restriction (default, both digits and letters considered).
  // "digits" = every engine is restricted to 0-9 plus dosage/quantity
  //            punctuation (Arabic and Latin comma, colon, Arabic and
  //            Latin semicolon, and dash), e.g. "1,000" or "2:1".
  // "letters" = every engine is restricted to A-Z/a-z only.
  var _charMode = null;
  var DIGIT_SYMBOLS = ["،", ",", ":", ";", "؛", "-"];
  function isCharAllowed(ch) {
    if (!ch) return false;
    if (_charMode === "digits") {
      return ch.length === 1 && ((ch >= "0" && ch <= "9") || DIGIT_SYMBOLS.indexOf(ch) !== -1);
    }
    if (_charMode === "letters") return ch.length === 1 && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"));
    return true;
  }

  function ensureTesseract() {
    if (_tessReady) return _tessReady;
    _tessReady = new Promise(function (resolve) {
      function startWorker() {
        if (typeof Tesseract === "undefined") { resolve(null); return; }
        Tesseract.createWorker("eng", 1, {
          workerPath: "/static/vendor/tesseract/worker.min.js",
          langPath: "/static/vendor/tesseract/lang",
          corePath: "/static/vendor/tesseract/tesseract-core.wasm.js",
          // The bundled eng.traineddata is stored uncompressed, but
          // Tesseract.js defaults to fetching "<lang>.traineddata.gz".
          // Without this flag that request 404s inside the worker thread,
          // the worker never rejects, and recognizeInk() hangs forever
          // waiting on this promise (status stuck on "recognizing").
          gzip: false,
          logger: function () {}
        }).then(function (worker) {
          _tessWorker = worker;
          resolve(worker);
        }).catch(function (err) {
          console.warn("[RxSuite] Tesseract worker failed", err);
          resolve(null);
        });
      }
      if (typeof Tesseract !== "undefined") {
        startWorker();
        return;
      }
      var s = document.createElement("script");
      s.src = "/static/vendor/tesseract/tesseract.min.js";
      s.async = true;
      s.onload = startWorker;
      s.onerror = function () {
        console.warn("[RxSuite] local Tesseract missing");
        resolve(null);
      };
      try { document.head.appendChild(s); } catch (e) { resolve(null); }
    });
    return _tessReady;
  }

  /** Find the tight pixel bounding box of "ink" inside an optional sub-region
   * of an ImageData. Returns null if no ink is found. Shared by every place
   * that needs to know "where is the actual drawing", so live strokes and
   * stored samples are always measured the same way. */
  function findInkBBox(imgData, w, h, x0, y0, x1, y1) {
    x0 = x0 == null ? 0 : x0; y0 = y0 == null ? 0 : y0;
    x1 = x1 == null ? w - 1 : x1; y1 = y1 == null ? h - 1 : y1;
    var d = imgData.data, minX = x1 + 1, minY = y1 + 1, maxX = x0 - 1, maxY = y0 - 1, found = false;
    for (var y = y0; y <= y1; y++) {
      for (var x = x0; x <= x1; x++) {
        var i = (y * w + x) * 4;
        if (d[i + 3] > 20 && (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240)) {
          found = true;
          if (x < minX) minX = x; if (y < minY) minY = y;
          if (x > maxX) maxX = x; if (y > maxY) maxY = y;
        }
      }
    }
    return found ? { minX: minX, minY: minY, maxX: maxX, maxY: maxY } : null;
  }

  /** Rebuild a canvas from a frozen ImageData snapshot. CNN/profile MUST
   * crop from this, never from the live #inkCanvas — commitCurrentGroup
   * clears the live canvas before recognition runs, so reading it yields
   * empty ink and every engine except Tesseract returns "". */
  function imageDataToCanvas(imgData, w, h) {
    var c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d").putImageData(imgData, 0, 0);
    return c;
  }


  /** Crop `box` out of `sourceCanvas` into a SQUARE, padded, centered
   * size×size grid — preserving aspect ratio and leaving consistent breathing
   * room. Same function is used for live ink and stored samples so they stay
   * comparable. Extra step: light morphological thickening so thin strokes
   * still match thicker template samples (and vice-versa). */
  function canvasToNormalizedGrid(sourceCanvas, box, size) {
    size = size || GRID_SIZE;
    var bw = box.maxX - box.minX + 1, bh = box.maxY - box.minY + 1;
    if (bw < 2 || bh < 2) return null;
    var side = Math.max(bw, bh);
    // Slightly tighter padding than before → more of the grid is useful ink.
    var padded = side * 1.28;
    var cx = (box.minX + box.maxX + 1) / 2, cy = (box.minY + box.maxY + 1) / 2;
    var sx = cx - padded / 2, sy = cy - padded / 2;
    var c = document.createElement("canvas"); c.width = size; c.height = size;
    var ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size);
    // High-quality downscale when the source is large.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    try { ctx.drawImage(sourceCanvas, sx, sy, padded, padded, 0, 0, size, size); }
    catch (e) { return null; }
    var data = ctx.getImageData(0, 0, size, size).data;
    var grid = new Float32Array(size * size);
    // Adaptive-ish threshold: anything clearly darker than near-white is ink.
    for (var i = 0, p = 0; i < data.length; i += 4, p++) {
      var v = (data[i] + data[i + 1] + data[i + 2]) / 3;
      grid[p] = v < 228 ? 1 : 0;
    }
    // One-pass dilate (3x3 max) so thin pen strokes become comparable to the
    // thicker strokes stored in the base archive / personal samples.
    var thick = new Float32Array(size * size);
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        var maxv = 0;
        for (var dy = -1; dy <= 1; dy++) {
          var ny = y + dy; if (ny < 0 || ny >= size) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var nx = x + dx; if (nx < 0 || nx >= size) continue;
            if (grid[ny * size + nx] > maxv) maxv = grid[ny * size + nx];
          }
        }
        thick[y * size + x] = maxv;
      }
    }
    return thick;
  }

  /**
   * Soft density grid for the CNN — continuous 0..1 ink strength, matching
   * the distribution of the offline-trained archive samples (not hard binary).
   */
  function canvasToSoftGrid(sourceCanvas, box, size) {
    size = size || GRID_SIZE;
    var bw = box.maxX - box.minX + 1, bh = box.maxY - box.minY + 1;
    if (bw < 2 || bh < 2) return null;
    var side = Math.max(bw, bh);
    var padded = side * 1.28;
    var cx = (box.minX + box.maxX + 1) / 2, cy = (box.minY + box.maxY + 1) / 2;
    var sx = cx - padded / 2, sy = cy - padded / 2;
    var c = document.createElement("canvas"); c.width = size; c.height = size;
    var ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    try { ctx.drawImage(sourceCanvas, sx, sy, padded, padded, 0, 0, size, size); }
    catch (e) { return null; }
    var data = ctx.getImageData(0, 0, size, size).data;
    var grid = new Float32Array(size * size);
    for (var i = 0, p = 0; i < data.length; i += 4, p++) {
      var v = (data[i] + data[i + 1] + data[i + 2]) / 3;
      // Map near-white → 0, dark ink → 1 (continuous, like archive)
      var ink = (255 - v) / 255;
      if (ink < 0.06) ink = 0;
      grid[p] = ink > 1 ? 1 : ink;
    }
    return blurGrid(grid, size);
  }

  /** Turn a crisp binary grid into a soft density map (simple box blur).
   * A hard pixel mask makes matching brittle: shift a stroke by one pixel
   * and a Jaccard/overlap score can collapse. Blurring both the templates
   * and the query the same way makes "close but not pixel-identical" ink —
   * which is normal, since nobody reproduces a letter exactly the same way
   * twice — score well instead of being rejected. */
  function blurGrid(grid, size) {
    var out = new Float32Array(size * size);
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        var sum = 0, count = 0;
        for (var dy = -1; dy <= 1; dy++) {
          var ny = y + dy; if (ny < 0 || ny >= size) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var nx = x + dx; if (nx < 0 || nx >= size) continue;
            sum += grid[ny * size + nx]; count++;
          }
        }
        out[y * size + x] = count ? sum / count : 0;
      }
    }
    return out;
  }

  function shiftGrid(grid, size, dx, dy) {
    if (!dx && !dy) return grid;
    var out = new Float32Array(size * size);
    for (var y = 0; y < size; y++) {
      var sy = y - dy; if (sy < 0 || sy >= size) continue;
      for (var x = 0; x < size; x++) {
        var sx = x - dx; if (sx < 0 || sx >= size) continue;
        out[y * size + x] = grid[sy * size + sx];
      }
    }
    return out;
  }

  function fuzzyGridScore(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    var inter = 0, uni = 0, dots = 0, na = 0, nb = 0;
    var inkA = 0, inkB = 0;
    for (var i = 0; i < a.length; i++) {
      var ai = a[i], bi = b[i];
      na += ai * ai; nb += bi * bi;
      dots += ai * bi;
      inter += Math.min(ai, bi);
      uni += Math.max(ai, bi);
      if (ai > 0.15) inkA++;
      if (bi > 0.15) inkB++;
    }
    var overlap = uni ? inter / uni : 0;
    var cos = (na && nb) ? dots / Math.sqrt(na * nb) : 0;
    // Density similarity: reject matches where one glyph is almost empty
    // and the other is dense (common failure mode for "I" vs "l" vs noise).
    var dens = 1;
    if (inkA > 0 && inkB > 0) {
      var r = inkA < inkB ? inkA / inkB : inkB / inkA;
      dens = 0.55 + 0.45 * r; // soft penalty
    }
    return (0.40 * overlap + 0.60 * cos) * dens;
  }

  /** Build a normalized+blurred grid straight from an already-loaded image,
   * re-detecting its own ink bounding box first (so old samples saved before
   * this fix — which stored the *entire* drawing canvas, mostly blank space
   * around a small letter — still get read correctly, with no need to
   * re-record them). */
  function loadImageToGrid(url, size) {
    size = size || GRID_SIZE;
    return new Promise(function (resolve) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        var w = img.naturalWidth || img.width || 1, h = img.naturalHeight || img.height || 1;
        var tmp = document.createElement("canvas"); tmp.width = w; tmp.height = h;
        var tctx = tmp.getContext("2d");
        tctx.fillStyle = "#fff"; tctx.fillRect(0, 0, w, h);
        tctx.drawImage(img, 0, 0, w, h);
        var imgData = tctx.getImageData(0, 0, w, h);
        var box = findInkBBox(imgData, w, h) || { minX: 0, minY: 0, maxX: w - 1, maxY: h - 1 };
        var grid = canvasToNormalizedGrid(tmp, box, size);
        resolve(grid ? blurGrid(grid, size) : null);
      };
      img.onerror = function () { resolve(null); };
      img.src = url;
    });
  }

  var _baseArchive = null; // { char: [ Float32Array ] } decoded once, cached forever
  function loadBaseArchive() {
    if (_baseArchive) return Promise.resolve(_baseArchive);
    return fetch("/static/data/handwriting_archive.json", { cache: "force-cache" })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        var out = {};
        if (data && data.chars) {
          var size = data.grid_size || GRID_SIZE;
          Object.keys(data.chars).forEach(function (ch) {
            out[ch] = data.chars[ch].map(function (b64) { return decodeGridB64(b64, size); }).filter(Boolean);
          });
        }
        _baseArchive = out;
        return out;
      }).catch(function () { _baseArchive = {}; return _baseArchive; });
  }
  function decodeGridB64(b64, size) {
    try {
      var bin = atob(b64);
      var grid = new Float32Array(size * size);
      for (var i = 0; i < grid.length && i < bin.length; i++) grid[i] = bin.charCodeAt(i) / 255;
      return grid;
    } catch (e) { return null; }
  }

  /** Personal samples + the bundled base archive, tagged so personal
   * handwriting is always preferred when both are plausible matches. This is
   * what lets the app recognize something reasonable from the very first use
   * (via the base archive) while getting steadily more "yours" as you train
   * characters in the Handwriting tab (personal samples win once present). */
  function loadProfileTemplates() {
    if (_profileCachePromise) return _profileCachePromise; // was missing — every letter re-fetched every sample
    _profileCachePromise = Promise.all([
      api("/api/handwriting/samples").catch(function () { return { samples: [] }; }),
      loadBaseArchive()
    ]).then(function (res) {
      var data = res[0], base = res[1] || {};
      var samples = (data && data.samples) || [];
      var byChar = {};
      // Base archive grids are already soft density maps (created offline).
      // Do NOT blur them again — double-blurring washes out discriminative
      // detail and hurts recognition when the user has no personal samples.
      Object.keys(base).forEach(function (ch) {
        byChar[ch] = base[ch].map(function (g) {
          return { grid: g, personal: false };
        });
      });
      var jobs = samples.map(function (s) {
        if (!s.image_url && !s.id) return Promise.resolve();
        var url = s.image_url || ("/api/handwriting/sample_image/" + s.id);
        return loadImageToGrid(url, GRID_SIZE).then(function (g) {
          if (!g) return;
          var ch = s.character;
          if (!byChar[ch]) byChar[ch] = [];
          byChar[ch].push({ grid: g, personal: true });
        });
      });
      return Promise.all(jobs).then(function () {
        _profileCache = byChar;
        var nChars = Object.keys(byChar).length;
        var nBase = 0;
        Object.keys(byChar).forEach(function (ch) {
          nBase += byChar[ch].filter(function (e) { return !e.personal; }).length;
        });
        console.log("[RxSuite] templates ready:", nChars, "chars,", nBase, "base samples");
        if (nBase <= 0) {
          try { toast("آرشیو پایه بارگذاری نشد — تشخیص ضعیف خواهد بود", "error"); } catch (e) {}
        }
        return byChar;
      });
    }).catch(function () {
      _profileCache = {};
      _profileCachePromise = null; // allow a retry on the next letter
      return {};
    });
    return _profileCachePromise;
  }

  // Local shifts for shift-tolerance.
  var MATCH_SHIFTS = [
    [0, 0],
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [-1, -1], [1, -1], [-1, 1],
    [2, 0], [-2, 0], [0, 2], [0, -2]
  ];
  
  var SAME_SHAPE_CASE_PAIRS = { c: 1, o: 1, s: 1, u: 1, v: 1, w: 1, x: 1, z: 1 };
  var SHIFT_REFINE_MARGIN = 0.20;

  /**
   * Match live grid against template bank.
   * Designed to work from the BASE ARCHIVE alone (no personal samples):
   *  - Per-character aggregation (peak + top-3 mean)
   *  - Case-insensitive shape ranking: "S" and "s" compete as one shape,
   *    then the better-matching case is chosen. This eliminates the largest
   *    class of archive self-test errors.
   *  - Adaptive threshold for clear winners
   */
  function matchProfileGrid(grid) {
    if (!_profileCache || !grid) return null;

    // Pass 1: zero-shift scores per exact character (case-sensitive key).
    var perChar = {};
    var globalBest0 = 0;
    Object.keys(_profileCache).forEach(function (ch) {
      if (!isCharAllowed(ch)) return; // char-class lock: skip other class entirely
      var arr = _profileCache[ch];
      var scores = [];
      var anyPersonal = false;
      for (var i = 0; i < arr.length; i++) {
        var entry = arr[i];
        var raw = fuzzyGridScore(grid, entry.grid);
        var weighted = entry.personal ? raw * PERSONAL_BOOST : raw;
        scores.push(weighted);
        if (entry.personal) anyPersonal = true;
        if (weighted > globalBest0) globalBest0 = weighted;
      }
      scores.sort(function (a, b) { return b - a; });
      perChar[ch] = { scores: scores, personal: anyPersonal };
    });
    if (globalBest0 < 0.20) return null;

    // Pass 2: shift-refine near-best exact characters.
    var shifted = null;
    var exactResults = []; // { ch, score, peak, personal }
    var cutoff = globalBest0 - SHIFT_REFINE_MARGIN;
    Object.keys(perChar).forEach(function (ch) {
      var info = perChar[ch];
      var best0 = info.scores[0] || 0;
      if (best0 < cutoff) return;

      var arr = _profileCache[ch];
      var refinedMax = best0;
      if (!shifted) {
        shifted = MATCH_SHIFTS.map(function (o) {
          return shiftGrid(grid, GRID_SIZE, o[0], o[1]);
        });
      }
      for (var i = 0; i < arr.length; i++) {
        var entry = arr[i];
        var raw0 = fuzzyGridScore(grid, entry.grid);
        var w0 = entry.personal ? raw0 * PERSONAL_BOOST : raw0;
        if (w0 < best0 - 0.12) continue;
        var localBest = w0;
        for (var s = 0; s < shifted.length; s++) {
          var sc = fuzzyGridScore(shifted[s], entry.grid);
          var w = entry.personal ? sc * PERSONAL_BOOST : sc;
          if (w > localBest) localBest = w;
        }
        if (localBest > refinedMax) refinedMax = localBest;
      }
      var top = info.scores.slice(0, 3);
      if (top.length) top[0] = Math.max(top[0], refinedMax);
      var meanTop = top.reduce(function (a, b) { return a + b; }, 0) / top.length;
      var agg = 0.70 * refinedMax + 0.30 * meanTop;
      exactResults.push({ ch: ch, score: agg, peak: refinedMax, personal: info.personal });
    });
    if (!exactResults.length) return null;

    // Pass 3: group by case-insensitive shape key. Within each group pick the
    // better case; rank groups by shape score. This is what makes base-archive
    // recognition reliable for S/s, C/c, O/o, etc.
    var byShape = {};
    exactResults.forEach(function (r) {
      var key = r.ch.toLowerCase();
      // Digits stay as their own shape key
      if (r.ch >= "0" && r.ch <= "9") key = r.ch;
      var existing = byShape[key];
      if (!existing) {
        byShape[key] = r;
      } else if (r.score > existing.score) {
        // The losing same-shape case (e.g. lowercase "c" losing to "C")
        // used to be thrown away here, which is why match.second could
        // never be "the same letter, other case" — it was always a
        // completely different shape, and resolveCasePair() below never
        // had a real case pair to resolve. Keep it as caseAlt instead.
        r.caseAlt = existing;
        byShape[key] = r;
      } else {
        existing.caseAlt = r;
      }
    });
    var shapeResults = Object.keys(byShape).map(function (k) { return byShape[k]; });
    shapeResults.sort(function (a, b) { return b.score - a.score; });

    var best = shapeResults[0];
    var second = shapeResults.length > 1 ? shapeResults[1] : null;
    // A same-letter case alternative that's close enough in score is a more
    // useful "second" than an unrelated shape — it's exactly the c/C-style
    // ambiguity the accept threshold below exists to catch.
    if (best.caseAlt && (best.score - best.caseAlt.score) <= 0.12) {
      second = best.caseAlt;
    }

    // Margin against a *different* shape (not just different case)
    var margin = best.score - (second ? second.score : 0);
    var minAccept = 0.26;
    if (best.personal) minAccept = 0.24;
    if (margin >= 0.06) minAccept -= 0.04;
    if (margin >= 0.12) minAccept -= 0.03;
    if (margin < 0.03 && second && second.ch.toLowerCase() !== best.ch.toLowerCase()) {
      minAccept += 0.05;
    }
    if (best.peak >= 0.50) minAccept = Math.min(minAccept, 0.24);

    if (best.score < minAccept) return null;

    return {
      char: best.ch,
      score: best.score,
      personal: best.personal,
      second: second ? { char: second.ch, score: second.score, personal: second.personal } : null
    };
  }

  /** When the two best matches are literally the same letter in different
   * case (e.g. best="V", second="v") and are close enough that either could
   * be right on shape alone, break the tie using how tall this segment was
   * *before* normalization, relative to the tallest segment in the same
   * stroke. */
  function resolveCasePair(match, heightRatio) {
    if (!match || !match.second || heightRatio == null) return match;
    var a = match.char, b = match.second.char;
    var lower = a.toLowerCase();
    if (lower !== b.toLowerCase() || a === b) return match;
    if (!SAME_SHAPE_CASE_PAIRS[lower]) return match;
    if (Math.abs(match.score - match.second.score) > 0.12) return match;
    var wantUpper = heightRatio >= 0.82;
    var wantLower = heightRatio <= 0.7;
    if (!wantUpper && !wantLower) return match;
    var upperIsA = a === a.toUpperCase();
    var pickSecond = (wantUpper && !upperIsA) || (wantLower && upperIsA);
    return pickSecond ? match.second : match;
  }

  /**
   * Disambiguate classic look-alike pairs using geometry of the raw box
   * (aspect ratio + fill density). This is the single biggest accuracy win
   * for isolated handwritten glyphs after pure shape matching.
   * Pairs handled: I/l/1, O/0/o, S/5/s, B/8, Z/2, G/6, etc.
   */
  function resolveConfusionPair(match, box) {
    if (!match || !match.char || !box) return match;
    var bw = box.maxX - box.minX + 1;
    var bh = box.maxY - box.minY + 1;
    if (bw < 1 || bh < 1) return match;
    var aspect = bw / bh;          // wide > 1, tall < 1
    var area = bw * bh;
    var ch = match.char;
    var second = match.second ? match.second.char : null;
    var scoreGap = match.second ? (match.score - match.second.score) : 1;

    // Only intervene when the top-2 are actually competing look-alikes
    // or the top score alone is in a known confusion set.
    function inSet(c, set) { return set.indexOf(c) !== -1; }
    function prefer(want) {
      if (ch === want) return match;
      if (second === want) {
        return { char: want, score: match.second.score, personal: match.second.personal, second: match };
      }
      // Force the preferred char even if it wasn't second — only when
      // geometry is very decisive and current pick is in the confusion set.
      return { char: want, score: match.score * 0.98, personal: match.personal, second: match };
    }

    // A confident PERSONAL match is exactly what the doctor already taught
    // this engine — via a candidate-bar correction, saved as a sample for
    // that character (see learnFromCommit in app.js). If geometry were
    // still allowed to override it, every correction would get silently
    // re-overridden on the very next letter of the same shape, which is
    // the actual engine cannot learn the ink is 'o' not '0' correction.
    // So: trust a confident personal match outright; geometry only acts as
    // a tie-breaker before training, or when the match itself is unsure.
    var trustedPersonal = !!match.personal && (match.score || 0) >= 0.55;

    // --- I / l / 1 / | ---
    // Very tall & thin → prefer "l" or "1" over "I" depending on density cues;
    // slightly wider upright → "I".
    var tallThin = aspect < 0.38 && bh >= bw * 2.2;
    if (!trustedPersonal && tallThin && inSet(ch, ["I", "l", "1", "i", "|"])) {
      // Prefer lowercase L for handwriting (doctors rarely write serif I)
      if (aspect < 0.22) return prefer("1");      // extremely thin → digit 1
      if (aspect < 0.30) return prefer("l");      // thin lowercase L
      return prefer("l");
    }
    if (!trustedPersonal && second && tallThin && inSet(second, ["I", "l", "1"]) && scoreGap < 0.10) {
      if (aspect < 0.22) return prefer("1");
      if (aspect < 0.30) return prefer("l");
      return prefer("l");
    }

    // --- O / 0 / o ---
    // Round + nearly square → O/o; slightly taller → 0. (Only a default —
    // see trustedPersonal above.)
    if (!trustedPersonal && (inSet(ch, ["O", "0", "o"]) || (second && inSet(second, ["O", "0", "o"]) && scoreGap < 0.10))) {
      if (aspect >= 0.85 && aspect <= 1.15) {
        // nearly square circle → letter O (or o if small; size unknown → O)
        return prefer(ch === "o" || second === "o" ? "o" : "O");
      }
      if (aspect < 0.75) return prefer("0"); // taller than wide → zero
    }

    // --- S / 5 / s ---
    if (!trustedPersonal && (inSet(ch, ["S", "5", "s"]) || (second && inSet(second, ["S", "5", "s"]) && scoreGap < 0.10))) {
      // 5 often has a flatter top / more angular; pure shape already helps.
      // Prefer digit when aspect is more compact.
      if (aspect > 0.70 && aspect < 1.05 && scoreGap < 0.08) {
        if (ch === "5" || second === "5") return prefer("5");
      }
    }

    // --- B / 8 ---
    if (!trustedPersonal && (inSet(ch, ["B", "8"]) || (second && inSet(second, ["B", "8"]) && scoreGap < 0.10))) {
      // 8 is usually more symmetric vertically; B has a flatter left side.
      // Without edge features, prefer the higher shape score unless very close
      // and aspect is very round → 8.
      if (aspect > 0.65 && aspect < 1.1 && scoreGap < 0.06) {
        if (ch === "8" || second === "8") return prefer("8");
      }
    }

    // --- Z / 2 ---
    if (!trustedPersonal && (inSet(ch, ["Z", "2"]) || (second && inSet(second, ["Z", "2"]) && scoreGap < 0.10))) {
      if (aspect > 0.9 && scoreGap < 0.07) {
        if (ch === "2" || second === "2") return prefer("2");
      }
    }

    return match;
  }

  /** Column-wise ink density in [minX,maxX] x [minY,maxY]. Used both by the
   * pixel-only fallback segmenter and — regardless of which segmenter
   * produced the base letter boundaries — by the DP splitter below, whose
   * only job is finding where ink is locally thinnest inside an oversized
   * run. */
  function colInkArray(imgData, w, h, minX, minY, maxX, maxY) {
    var colInk = new Array(maxX - minX + 1).fill(0);
    var d = imgData.data;
    for (var y = minY; y <= maxY; y++) {
      for (var x = minX; x <= maxX; x++) {
        var i = (y * w + x) * 4;
        if (d[i + 3] > 20 && (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240)) {
          colInk[x - minX]++;
        }
      }
    }
    return colInk;
  }

  /** Pixel-only base segmentation via vertical-projection gaps. This is the
   * ORIGINAL segmentation strategy, kept only as a fallback for when no
   * usable stroke record exists (e.g. ink restored from an old saved
   * snapshot that predates stroke tracking). It's also the reason
   * recognition used to swing between "too many" and "too few" letters with
   * no visible pattern: guessing letter boundaries from a flattened raster,
   * after the fact, has no way to tell a crossed "t" (one letter, two
   * strokes with a real pixel gap between them) from a genuine gap between
   * two different letters — both look identical to a column-density scan. */
  function columnRunSegments(colInk, minX, letterH) {
    var segments = [];
    var inRun = false, start = 0;
    var gapThresh = Math.max(1, Math.floor(letterH * 0.02));
    for (var c = 0; c < colInk.length; c++) {
      if (colInk[c] > gapThresh) {
        if (!inRun) { inRun = true; start = c; }
      } else if (inRun) {
        inRun = false;
        if (c - start >= 3) segments.push({ x0: minX + start, x1: minX + c - 1 });
      }
    }
    if (inRun && colInk.length - start >= 3) {
      segments.push({ x0: minX + start, x1: minX + colInk.length - 1 });
    }
    if (!segments.length) segments.push({ x0: minX, x1: minX + Math.max(0, colInk.length - 1) });
    // Merge segments separated by a very small gap relative to their own
    // width — usually a broken stroke inside one letter, not a real space
    // between two letters. Only needed here: the stroke-based segmenter
    // below handles this case directly and more reliably, from the actual
    // pen strokes rather than a percentage-of-width guess.
    var merged = [];
    segments.forEach(function (seg) {
      var prevSeg = merged[merged.length - 1];
      if (prevSeg) {
        var gap = seg.x0 - prevSeg.x1;
        var refWidth = Math.min(prevSeg.x1 - prevSeg.x0 + 1, seg.x1 - seg.x0 + 1);
        if (gap <= Math.max(3, refWidth * 0.28)) { prevSeg.x1 = seg.x1; return; }
      }
      merged.push({ x0: seg.x0, x1: seg.x1 });
    });
    return merged;
  }

  /** PRIMARY base segmentation: cluster the actual pen strokes captured
   * while writing (state.strokes — bounding boxes only, recorded live by
   * bindInk). This is ground truth about how many separate pen-down/pen-up
   * motions made up the ink, which is exactly the information a flattened
   * raster throws away. Clustering is done purely on horizontal position
   * (sorted by x0, independent of the order the strokes were drawn in —
   * doctors routinely finish a word and then go back to cross a "t" or dot
   * an "i", so temporal order is not a safe signal, but final horizontal
   * position always is). Two strokes join the same letter-cluster when
   * their x-ranges overlap or sit within mergeGap of each other, which
   * comfortably bridges a crossbar or dot that doesn't quite touch its
   * stem while still keeping genuinely separate letters apart whenever
   * there's real horizontal space between them.
   *
   * Returns null (meaning "fall back to columnRunSegments") when there
   * isn't a usable stroke record, so the app never regresses below its
   * previous behavior on old/restored ink. */
  function strokeClusterSegments(strokes, minX, maxX, letterH) {
    if (!strokes || !strokes.length) return null;
    var valid = strokes.filter(function (s) {
      return s && isFinite(s.x0) && isFinite(s.x1) && s.x1 >= s.x0 &&
        s.x1 >= minX - 1 && s.x0 <= maxX + 1;
    });
    if (!valid.length) return null;
    valid = valid.map(function (s) {
      return { x0: Math.max(minX, s.x0), x1: Math.min(maxX, s.x1) };
    });
    valid.sort(function (a, b) { return a.x0 - b.x0; });
    var mergeGap = Math.max(3, letterH * 0.22);
    var clusters = [{ x0: valid[0].x0, x1: valid[0].x1 }];
    for (var i = 1; i < valid.length; i++) {
      var s = valid[i];
      var cur = clusters[clusters.length - 1];
      if (s.x0 <= cur.x1 + mergeGap) {
        if (s.x1 > cur.x1) cur.x1 = s.x1;
      } else {
        clusters.push({ x0: s.x0, x1: s.x1 });
      }
    }
    return clusters;
  }

  /** Segment ink blob into character-like pieces. Strokes are the primary
   * signal (see strokeClusterSegments); a run that's still wider than one
   * letter afterwards — a handful of letters genuinely written touching
   * each other, or a whole word in one continuous cursive stroke — is
   * split by the DP optimizer below, which finds the set of cut points
   * that (a) keeps every piece within a plausible single-letter width
   * range and (b) sits on the least possible ink, given how wide this
   * word's own unambiguous letters actually are. The width/height ratios
   * (0.81 typical, ~1.32 widest) are measured from this app's own trained
   * handwriting archive (static/data/handwriting_archive.json). */
  function segmentInkColumns(imgData, w, h, minX, minY, maxX, maxY, strokes) {
    var letterH = maxY - minY + 1;
    var colInk = colInkArray(imgData, w, h, minX, minY, maxX, maxY);
    // strokes is expected to be a frozen snapshot passed in by the caller
    // (see recognizeInk) — falling back to the live state.strokes only
    // covers stray/legacy call sites, never the main recognition path.
    var base = strokeClusterSegments(strokes || [], minX, maxX, letterH);
    if (!base || !base.length) base = columnRunSegments(colInk, minX, letterH);

    var ARCHIVE_MEDIAN_WH = 0.81;
    var GATE_MULT = 1.6; // above the widest observed single letter (~1.32x)
    var refWidths = base
      .filter(function (s) { return (s.x1 - s.x0 + 1) <= letterH * GATE_MULT; })
      .map(function (s) { return s.x1 - s.x0 + 1; });
    var refWidth = refWidths.length
      ? refWidths.reduce(function (a, b) { return a + b; }, 0) / refWidths.length
      : letterH * ARCHIVE_MEDIAN_WH;
    refWidth = Math.max(6, refWidth);
    var gateWidth = letterH * GATE_MULT;
    var minW = Math.max(4, Math.round(refWidth * 0.5));
    var maxW = Math.max(minW + 2, Math.round(refWidth * 1.75));

    /** Optimal K-way split of one oversized run by minimum-cost DP: choose
     * K-1 interior cut columns so every piece's width is in [minW,maxW]
     * and the total ink density sitting on the chosen cuts is as low as
     * possible. Returns null if no valid K-piece partition exists (caller
     * falls back to leaving the run intact rather than guessing). */
    function dpSplit(seg, K) {
      var segW = seg.x1 - seg.x0 + 1;
      if (K < 2 || K > Math.floor(segW / minW)) return null;
      var local = new Array(segW);
      for (var x = 0; x < segW; x++) local[x] = colInk[(seg.x0 - minX) + x];
      var NEG = Infinity;
      var dp = []; var parent = [];
      for (var k = 0; k <= K; k++) {
        dp.push(new Array(segW + 1).fill(NEG));
        parent.push(new Array(segW + 1).fill(-1));
      }
      dp[0][0] = 0;
      for (var kk = 1; kk <= K - 1; kk++) {
        var posLo = kk * minW, posHi = Math.min(segW, kk * maxW);
        for (var pos = posLo; pos <= posHi; pos++) {
          var prevLo = Math.max((kk - 1) * minW, pos - maxW);
          var prevHi = Math.min(pos - minW, (kk - 1) * maxW);
          var best = NEG, bestPrev = -1;
          for (var prev = prevLo; prev <= prevHi; prev++) {
            if (dp[kk - 1][prev] === NEG) continue;
            var cost = dp[kk - 1][prev] + local[pos];
            if (cost < best) { best = cost; bestPrev = prev; }
          }
          dp[kk][pos] = best; parent[kk][pos] = bestPrev;
        }
      }
      var prevLo2 = Math.max((K - 1) * minW, segW - maxW);
      var prevHi2 = Math.min(segW - minW, (K - 1) * maxW);
      var bestFinal = NEG, bestFinalPrev = -1;
      for (var p2 = prevLo2; p2 <= prevHi2; p2++) {
        if (dp[K - 1][p2] === NEG) continue;
        if (dp[K - 1][p2] < bestFinal) { bestFinal = dp[K - 1][p2]; bestFinalPrev = p2; }
      }
      if (bestFinal === NEG) return null;
      var bounds = [segW];
      var curK = K - 1, curPos = bestFinalPrev;
      while (curK >= 1) { bounds.push(curPos); curPos = parent[curK][curPos]; curK--; }
      bounds.push(0);
      bounds.reverse();
      var pieces = [];
      for (var i = 0; i < bounds.length - 1; i++) {
        pieces.push({ x0: seg.x0 + bounds[i], x1: seg.x0 + bounds[i + 1] - 1 });
      }
      return pieces;
    }

    var finalSegs = [];
    base.forEach(function (seg) {
      var segW = seg.x1 - seg.x0 + 1;
      if (segW <= gateWidth) { finalSegs.push(seg); return; }
      var kEst = Math.max(2, Math.round(segW / refWidth));
      // Try the width-implied count first, then its immediate neighbors —
      // covers cases where the width estimate is off by one letter without
      // exhaustively searching every possible K.
      var tryOrder = [kEst, kEst - 1, kEst + 1, kEst - 2, kEst + 2];
      var pieces = null;
      for (var t = 0; t < tryOrder.length; t++) {
        if (tryOrder[t] < 2) continue;
        pieces = dpSplit(seg, tryOrder[t]);
        if (pieces) break;
      }
      finalSegs = finalSegs.concat(pieces || [seg]);
    });
    return finalSegs;
  }

  function recognizeWithProfile(imgData, w, h, overall, strokes) {
    if (!imgData || !w || !h) return Promise.resolve({ text: "", engine: "profile", conf: 0 });
    overall = overall || findInkBBox(imgData, w, h);
    if (!overall) return Promise.resolve({ text: "", engine: "profile", conf: 0 });
    var canvas = imageDataToCanvas(imgData, w, h);
    var segs = segmentInkColumns(imgData, w, h, overall.minX, overall.minY, overall.maxX, overall.maxY, strokes);
    var out = "";
    var scores = [];
    var personalFlags = [];
    var charCandidates = [];
    // Tallest segment's raw (pre-normalization) height, used only as a
    // same-word size reference for resolveCasePair() below — never applied
    // for a single isolated segment, since then it's just its own height.
    var maxSegHeight = 0;
    var boxes = [];
    segs.forEach(function (seg) {
      var box = findInkBBox(imgData, w, h, seg.x0, overall.minY, seg.x1, overall.maxY);
      boxes.push(box);
      if (box) maxSegHeight = Math.max(maxSegHeight, box.maxY - box.minY + 1);
    });
    segs.forEach(function (seg, idx) {
      // Re-detect the ink box for THIS segment alone (own tight height, not
      // the whole word's), exactly like a stored per-character sample would
      // be normalized — this is what makes the live query and the templates
      // comparable.
      var box = boxes[idx];
      if (!box) return;
      var bw = box.maxX - box.minX + 1, bh = box.maxY - box.minY + 1;
      // Reject tiny noise blobs (accidental dots / stylus jitter).
      if (bw * bh < 40) return;
      var grid = canvasToNormalizedGrid(canvas, box, GRID_SIZE);
      if (!grid) return;
      grid = blurGrid(grid, GRID_SIZE);
      var m = matchProfileGrid(grid);
      // Captured before resolveCasePair can replace `m` outright with
      // `m.second` (which has no .second of its own) — otherwise a single
      // isolated letter like "c" would lose the "C" alternative the moment
      // resolveCasePair silently picked one, and charCandidates would end
      // up with only one option instead of the tap-to-correct pair.
      var origChar = m ? m.char : null;
      var origCharInfo = m ? { char: m.char, score: m.score, personal: m.personal } : null;
      var origSecond = m ? m.second : null;
      // No longer gated to segs.length > 1: a lone character needs this
      // same case-pair data fed into charCandidates just as much as a
      // multi-letter word does.
      if (m && maxSegHeight > 0) {
        var heightRatio = (box.maxY - box.minY + 1) / maxSegHeight;
        m = resolveCasePair(m, heightRatio);
      }
      if (m) m = resolveConfusionPair(m, box);
      // Same per-character gate as CNN above, for the same reason: without
      // this, matchProfileGrid's own weak internal accept floor (~0.17-0.31)
      // let low-confidence segments into the word, and only the whole
      // word's averaged confidence was checked against MIN_SIMILARITY —
      // so a couple of confident letters could carry several meaningless
      // ones along with them. A segment only makes it into `out` if its
      // own score would independently clear MIN_SIMILARITY.
      if (m && m.score >= SIMILARITY_CALIBRATION.profile) {
        out += m.char; scores.push(m.score); personalFlags.push(!!m.personal);
        // Parallel to `out`, same shape as the CNN's charCandidates — lets
        // the profile engine offer the same one-tap correction UI the CNN
        // gets. Without this, whenever the profile matcher (which is what
        // usually wins once a doctor has trained personal samples) confuses
        // two similarly-shaped letters — e.g. R read as B or A, both of
        // which share R's vertical-stroke-plus-loop opening — the only
        // recourse was deleting and retyping the whole field by hand.
        // Rather than let resolveCasePair's heightRatio guess silently be
        // the final word on a c/C-style pair, both options are always
        // offered here so the existing tap-to-correct bar (app.js) can
        // show the choice to the user instead.
        var alt = m.second;
        if (!alt && origSecond) {
          alt = (m.char === origChar) ? origSecond : origCharInfo;
        }
        charCandidates.push(alt ? [
          { char: m.char, conf: m.score },
          { char: alt.char, conf: alt.score }
        ] : [{ char: m.char, conf: m.score }]);
      }
    });
    // Same majority-survival guard as the CNN engine above, for the same
    // reason: a couple of coincidentally-plausible segments out of many
    // shouldn't produce a cherry-picked fragment from what was mostly
    // unrecognized ink. Only applies to word-shaped boxes (3+ segments).
    if (segs.length >= 3 && scores.length < segs.length / 2) {
      out = ""; scores = []; personalFlags = []; charCandidates = [];
    }
    var avg = scores.length ? scores.reduce(function (a, b) { return a + b; }, 0) / scores.length : 0;
    var source = "none";
    if (personalFlags.length) {
      var allPersonal = personalFlags.every(Boolean);
      var nonePersonal = personalFlags.every(function (p) { return !p; });
      source = allPersonal ? "personal" : (nonePersonal ? "base" : "mixed");
    }
    return Promise.resolve({ text: out, engine: "profile", conf: avg, source: source, charCandidates: charCandidates });
  }

  function preprocessForTesseract(srcCanvas) {
    // Upscale small crops + strong binarize + slight thicken → much better
    // results from the printed-text engine on sparse handwriting.
    var sw = srcCanvas.width, sh = srcCanvas.height;
    var scale = 1;
    if (Math.max(sw, sh) < 60) scale = 5;
    else if (Math.max(sw, sh) < 100) scale = 4;
    else if (Math.max(sw, sh) < 160) scale = 3;
    else if (Math.max(sw, sh) < 220) scale = 2;
    var dw = Math.max(1, Math.round(sw * scale));
    var dh = Math.max(1, Math.round(sh * scale));
    // Extra padding so Tesseract doesn't see ink touching the edge.
    var pad = Math.max(8, Math.round(Math.min(dw, dh) * 0.12));
    var out = document.createElement("canvas");
    out.width = dw + pad * 2;
    out.height = dh + pad * 2;
    var ctx = out.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(srcCanvas, 0, 0, sw, sh, pad, pad, dw, dh);
    var img = ctx.getImageData(0, 0, out.width, out.height);
    var d = img.data;
    // Hard binarize
    for (var i = 0; i < d.length; i += 4) {
      var v = (d[i] + d[i + 1] + d[i + 2]) / 3;
      var ink = v < 200 ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = ink;
      d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return out;
  }

  function recognizeWithTesseract(cropCanvas) {
    return ensureTesseract().then(function (worker) {
      if (!worker) return { text: "", engine: "tesseract", conf: 0 };
      var prepared = preprocessForTesseract(cropCanvas);
      // PSM 8 = single word; 7 = single line. Try single-word first for short glyphs.
      var whitelist = _charMode === "digits" ? "0123456789،,:;؛-"
        : _charMode === "letters" ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
        : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      // Same allowed set as `whitelist` above, expressed as a regex character
      // class, for stripping stray OCR output afterward — Tesseract's own
      // char_whitelist isn't always fully honored by the engine. Two
      // variants: `text` (PSM 8, single word) never had spaces; `t2` (PSM 7,
      // line mode) needs spaces preserved between words.
      var allowedClass = _charMode === "digits" ? "0-9،,:;؛\\-"
        : _charMode === "letters" ? "A-Za-z"
        : "A-Za-z0-9";
      var stripPattern = new RegExp("[^" + allowedClass + "]", "g");
      var stripPatternWithSpace = new RegExp("[^" + allowedClass + " ]", "g");
      var params = {
        tessedit_pageseg_mode: "10",
        tessedit_char_whitelist: whitelist
      };
      return worker.setParameters(params).catch(function () {}).then(function () {
        return worker.recognize(prepared);
      }).then(function (result) {
        var text = (result && result.data && result.data.text) || "";
        text = text.replace(/\s+/g, "").trim()
          .replace(/[|]/g, "l")  /* was: l→I which broke ALL letters */
          .replace(/[0O]/g, function (c) { return c; }) // keep as-is for now
          .replace(stripPattern, "");
        var conf = (result && result.data && typeof result.data.confidence === "number")
          ? result.data.confidence / 100 : (text ? 0.48 : 0);
        // If empty or very low conf, retry once with PSM 7 (line mode).
        if ((!text || conf < 0.35) && prepared) {
          return worker.setParameters({ tessedit_pageseg_mode: "7" }).catch(function () {}).then(function () {
            return worker.recognize(prepared);
          }).then(function (r2) {
            var t2 = ((r2 && r2.data && r2.data.text) || "").replace(/\s+/g, " ").trim()
              .replace(/[|]/g, "l").replace(stripPatternWithSpace, "");
            var c2 = (r2 && r2.data && typeof r2.data.confidence === "number")
              ? r2.data.confidence / 100 : (t2 ? 0.45 : 0);
            if (t2 && c2 >= conf) return { text: t2, engine: "tesseract", conf: c2 };
            return { text: text, engine: "tesseract", conf: conf };
          }).catch(function () {
            return { text: text, engine: "tesseract", conf: conf };
          });
        }
        return { text: text, engine: "tesseract", conf: conf };
      }).catch(function () {
        return { text: "", engine: "tesseract", conf: 0 };
      });
    });
  }

  // ─── Offline CNN engine (trained on base handwriting archive) ───
  var _cnn = null; // { W: {}, shapes: {}, classes: [] }
  var _cnnReady = null;

  function b64ToFloat32(b64, shape) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var f16 = new Uint16Array(bytes.buffer);
    var out = new Float32Array(f16.length);
    for (var j = 0; j < f16.length; j++) {
      // half-float decode
      var h = f16[j];
      var s = (h & 0x8000) >> 15;
      var e = (h & 0x7c00) >> 10;
      var f = h & 0x03ff;
      var v;
      if (e === 0) v = (f / 0x400) * Math.pow(2, -14);
      else if (e === 0x1f) v = f ? NaN : Infinity;
      else v = (1 + f / 0x400) * Math.pow(2, e - 15);
      out[j] = s ? -v : v;
    }
    return out;
  }

  function loadCnn() {
    if (_cnnReady) return _cnnReady;
    _cnnReady = fetch("/static/data/hw_cnn_weights.json", { cache: "force-cache" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !data._shapes) { _cnn = null; return null; }
        var W = {};
        Object.keys(data._shapes).forEach(function (k) {
          if (k.indexOf("num_batches") !== -1) return;
          if (typeof data[k] === "string") W[k] = b64ToFloat32(data[k], data._shapes[k]);
        });
        _cnn = { W: W, shapes: data._shapes, classes: data._classes || [] };
        console.log("[RxSuite] CNN ready:", _cnn.classes.length, "classes");
        try { toast("موتور هوش مصنوعی دست‌خط آماده", "success"); } catch (e) {}
        return _cnn;
      }).catch(function (e) {
        console.warn("[RxSuite] CNN load failed", e);
        _cnn = null;
        return null;
      });
    return _cnnReady;
  }

  function cnnConv2d(input, C, H, W, weight, bias, outC, kH, kW) {
    // input: Float32Array [C*H*W], weight: [outC*C*kH*kW], bias: [outC]
    // padding=1, stride=1 → out H,W same
    var out = new Float32Array(outC * H * W);
    var pad = 1;
    for (var oc = 0; oc < outC; oc++) {
      for (var y = 0; y < H; y++) {
        for (var x = 0; x < W; x++) {
          var sum = bias[oc];
          for (var ic = 0; ic < C; ic++) {
            for (var ky = 0; ky < kH; ky++) {
              var iy = y + ky - pad;
              if (iy < 0 || iy >= H) continue;
              for (var kx = 0; kx < kW; kx++) {
                var ix = x + kx - pad;
                if (ix < 0 || ix >= W) continue;
                var wi = ((oc * C + ic) * kH + ky) * kW + kx;
                var ii = (ic * H + iy) * W + ix;
                sum += input[ii] * weight[wi];
              }
            }
          }
          out[(oc * H + y) * W + x] = sum;
        }
      }
    }
    return out;
  }

  function cnnBatchNorm(input, C, H, W, gamma, beta, mean, variance, eps) {
    eps = eps || 1e-5;
    var out = new Float32Array(input.length);
    var HW = H * W;
    for (var c = 0; c < C; c++) {
      var inv = 1 / Math.sqrt(variance[c] + eps);
      var g = gamma[c] * inv;
      var b = beta[c] - mean[c] * g;
      var off = c * HW;
      for (var i = 0; i < HW; i++) out[off + i] = input[off + i] * g + b;
    }
    return out;
  }

  function cnnRelu(input) {
    var out = new Float32Array(input.length);
    for (var i = 0; i < input.length; i++) out[i] = input[i] > 0 ? input[i] : 0;
    return out;
  }

  function cnnMaxPool2(input, C, H, W) {
    var oH = (H / 2) | 0, oW = (W / 2) | 0;
    var out = new Float32Array(C * oH * oW);
    for (var c = 0; c < C; c++) {
      for (var y = 0; y < oH; y++) {
        for (var x = 0; x < oW; x++) {
          var m = -1e30;
          for (var dy = 0; dy < 2; dy++) {
            for (var dx = 0; dx < 2; dx++) {
              var v = input[((c * H + (y * 2 + dy)) * W) + (x * 2 + dx)];
              if (v > m) m = v;
            }
          }
          out[(c * oH + y) * oW + x] = m;
        }
      }
    }
    return out;
  }

  function cnnLinear(input, weight, bias, inF, outF) {
    var out = new Float32Array(outF);
    for (var o = 0; o < outF; o++) {
      var sum = bias[o];
      var off = o * inF;
      for (var i = 0; i < inF; i++) sum += input[i] * weight[off + i];
      out[o] = sum;
    }
    return out;
  }

  function cnnSoftmaxTopK(logits, k, classes) {
    var n = logits.length;
    var max = -1e30;
    for (var i = 0; i < n; i++) if (logits[i] > max) max = logits[i];
    var exps = new Float32Array(n);
    var sum = 0;
    for (var i = 0; i < n; i++) { exps[i] = Math.exp(logits[i] - max); sum += exps[i]; }
    var idx = [];
    for (var i = 0; i < n; i++) idx.push(i);
    idx.sort(function (a, b) { return exps[b] - exps[a]; });
    var out = [];
    for (var j = 0; j < n && out.length < k; j++) {
      // When a char-class lock is active, classes outside it are never
      // offered as a candidate at all (not just re-ranked lower).
      if (classes && !isCharAllowed(classes[idx[j]])) continue;
      out.push({ idx: idx[j], prob: exps[idx[j]] / sum });
    }
    return out;
  }

  /** Run CNN on a 40x40 Float32 grid (values 0..1). Returns top candidates. */
  function cnnPredictGrid(grid) {
    if (!_cnn || !grid || grid.length !== GRID_SIZE * GRID_SIZE) return null;
    var W = _cnn.W, S = _cnn.shapes;
    var H = GRID_SIZE, WW = GRID_SIZE;
    var x = grid;
    // conv1 1->24
    x = cnnConv2d(x, 1, H, WW, W["conv1.weight"], W["conv1.bias"], 24, 3, 3);
    x = cnnBatchNorm(x, 24, H, WW, W["bn1.weight"], W["bn1.bias"], W["bn1.running_mean"], W["bn1.running_var"]);
    x = cnnRelu(x);
    x = cnnMaxPool2(x, 24, H, WW); H = 20; WW = 20;
    // conv2 24->48
    x = cnnConv2d(x, 24, H, WW, W["conv2.weight"], W["conv2.bias"], 48, 3, 3);
    x = cnnBatchNorm(x, 48, H, WW, W["bn2.weight"], W["bn2.bias"], W["bn2.running_mean"], W["bn2.running_var"]);
    x = cnnRelu(x);
    x = cnnMaxPool2(x, 48, H, WW); H = 10; WW = 10;
    // conv3 48->96
    x = cnnConv2d(x, 48, H, WW, W["conv3.weight"], W["conv3.bias"], 96, 3, 3);
    x = cnnBatchNorm(x, 96, H, WW, W["bn3.weight"], W["bn3.bias"], W["bn3.running_mean"], W["bn3.running_var"]);
    x = cnnRelu(x);
    x = cnnMaxPool2(x, 96, H, WW); H = 5; WW = 5;
    // fc
    x = cnnLinear(x, W["fc1.weight"], W["fc1.bias"], 96 * 5 * 5, 192);
    x = cnnRelu(x);
    var logits = cnnLinear(x, W["fc2.weight"], W["fc2.bias"], 192, _cnn.classes.length);
    var top = cnnSoftmaxTopK(logits, 3, _cnn.classes);
    return top.map(function (t) {
      return { char: _cnn.classes[t.idx], conf: t.prob };
    });
  }

  function recognizeWithCnn(imgData, w, h, overall, strokes) {
    return loadCnn().then(function () {
      if (!_cnn || !overall || !imgData) return { text: "", conf: 0, engine: "cnn", charCandidates: [] };
      var canvas = imageDataToCanvas(imgData, w, h);
      var segs = segmentInkColumns(imgData, w, h, overall.minX, overall.minY, overall.maxX, overall.maxY, strokes);
      var out = "";
      var confs = [];
      // One entry per character actually appended to `out`, in the same
      // order/index — so index i here always corresponds to out[i]. This
      // lets the caller offer a per-letter correction UI for a whole word,
      // not just for a single isolated character.
      var charCandidates = [];
      segs.forEach(function (seg) {
        var box = findInkBBox(imgData, w, h, seg.x0, overall.minY, seg.x1, overall.maxY);
        if (!box) return;
        if ((box.maxX - box.minX + 1) * (box.maxY - box.minY + 1) < 40) return;
        // Soft density grid — same family of features the CNN was trained on.
        var soft = canvasToSoftGrid(canvas, box, GRID_SIZE);
        if (!soft) return;
        var top = cnnPredictGrid(soft);
        // Gate PER CHARACTER, not just on the word's eventual average: the
        // average was letting weak/meaningless segments ride along next to
        // a couple of strong ones and still clear MIN_SIMILARITY overall —
        // this is exactly how a multi-stroke scribble became a full fake
        // word. Only a segment whose OWN confidence would independently
        // clear MIN_SIMILARITY gets appended; a segment that doesn't is
        // simply left out of the word rather than guessed.
        if (top && top.length && top[0].conf >= SIMILARITY_CALIBRATION.cnn) {
          out += top[0].char;
          confs.push(top[0].conf);
          charCandidates.push(top);
        }
      });
      // Majority-survival guard: if segmentation found several ink pieces
      // (a word-shaped box) but MOST of them failed to individually clear
      // the confidence bar, that's a strong sign the input was scribble/
      // noise that only coincidentally produced a few plausible-looking
      // letters — not a real word with a couple of unclear characters.
      // Reject the whole partial word rather than typing the cherry-picked
      // fragment. Boxes with only 1-2 segments are unaffected (a single
      // letter or short abbreviation losing one guess isn't "most of them").
      if (segs.length >= 3 && confs.length < segs.length / 2) {
        out = ""; confs = []; charCandidates = [];
      }
      var avg = confs.length ? confs.reduce(function (a, b) { return a + b; }, 0) / confs.length : 0;
      return { text: out, conf: avg, engine: "cnn", charCandidates: charCandidates };
    }).catch(function () {
      return { text: "", conf: 0, engine: "cnn", charCandidates: [] };
    });
  }


  // ─── Geometry engine (stroke-based) ─────────────────────────────
  // When CNN weights / archive are missing, Tesseract alone maps almost
  // every vertical stroke to "I". This engine reads the polyline geometry
  // and rejects impossible OCR guesses, and supplies its own best guess.
  function strokeStats(strokes, overall) {
    var pts = [];
    (strokes || []).forEach(function (s) {
      // Accept polylines [{x,y}, ...] — ignore bbox objects {x0,y0,x1,y1}
      if (!s) return;
      if (!Array.isArray(s)) return;
      s.forEach(function (p) {
        if (p && typeof p.x === "number") pts.push(p);
      });
    });
    if (!pts.length && overall) {
      var obw = overall.maxX - overall.minX + 1;
      var obh = overall.maxY - overall.minY + 1;
      return {
        nStrokes: 0, aspect: obw / Math.max(1, obh), density: 0,
        corners: 0, hasHBar: false, hasLoop: false, pts: 0,
        bw: obw, bh: obh
      };
    }
    if (!pts.length) {
      return { nStrokes: 0, aspect: 1, density: 0, corners: 0, hasHBar: false, hasLoop: false, pts: 0, bw: 1, bh: 1 };
    }
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    pts.forEach(function (p) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    });
    var bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
    var aspect = bw / bh;
    // corners: large direction changes
    var corners = 0;
    (strokes || []).forEach(function (s) {
      if (!s || s.length < 3) return;
      for (var i = 1; i < s.length - 1; i++) {
        var ax = s[i].x - s[i - 1].x, ay = s[i].y - s[i - 1].y;
        var bx = s[i + 1].x - s[i].x, by = s[i + 1].y - s[i].y;
        var la = Math.hypot(ax, ay) || 1, lb = Math.hypot(bx, by) || 1;
        var dot = (ax * bx + ay * by) / (la * lb);
        if (dot < 0.25) corners++; // >~75° turn
      }
    });
    // horizontal bar: a stroke whose Δx >> Δy and y is mid-band
    var hasHBar = false;
    (strokes || []).forEach(function (s) {
      if (!s || s.length < 2) return;
      var sx = s[0].x, sy = s[0].y, ex = s[s.length - 1].x, ey = s[s.length - 1].y;
      var dx = Math.abs(ex - sx), dy = Math.abs(ey - sy);
      var midY = (minY + maxY) / 2;
      var yAvg = s.reduce(function (a, p) { return a + p.y; }, 0) / s.length;
      // Short crossbars (A, e, t) still count — threshold is lenient
      if (dx > Math.max(6, bh * 0.18) && dx > dy * 1.4 && Math.abs(yAvg - midY) < bh * 0.40) {
        hasHBar = true;
      }
    });
    // crude loop: start≈end of a stroke with decent path length
    var hasLoop = false;
    (strokes || []).forEach(function (s) {
      if (!s || s.length < 8) return;
      var sx = s[0].x, sy = s[0].y, ex = s[s.length - 1].x, ey = s[s.length - 1].y;
      var dist = Math.hypot(ex - sx, ey - sy);
      var path = 0;
      for (var i = 1; i < s.length; i++) path += Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y);
      if (dist < Math.min(bw, bh) * 0.35 && path > (bw + bh) * 0.9) hasLoop = true;
    });
    // density approx: points per area
    var density = pts.length / (bw * bh);
    return {
      nStrokes: (strokes || []).filter(function (s) { return s && s.length > 1; }).length,
      aspect: aspect,
      density: density,
      corners: corners,
      hasHBar: hasHBar,
      hasLoop: hasLoop,
      bw: bw, bh: bh,
      pts: pts.length
    };
  }

  function recognizeWithGeometry(strokes, overall) {
    var st = strokeStats(strokes, overall);
    if (!st.pts && !overall) {
      return Promise.resolve({ text: "", conf: 0, engine: "geometry" });
    }
    if (overall && !st.pts) {
      var bw = overall.maxX - overall.minX + 1;
      var bh = overall.maxY - overall.minY + 1;
      st.aspect = bw / Math.max(1, bh);
      st.bw = bw; st.bh = bh;
    }
    var guesses = []; // {ch, score}
    function add(ch, score) { if (isCharAllowed(ch)) guesses.push({ ch: ch, score: score }); }

    // Tall thin single stroke → l / 1 / I family only
    if (st.aspect < 0.32 && st.nStrokes <= 2 && st.corners <= 2) {
      add("l", 0.55);
      add("1", 0.45);
      add("I", 0.35);
    }
    // Wide round / loop → O o 0 C
    if (st.hasLoop || (st.aspect > 0.7 && st.aspect < 1.35 && st.nStrokes <= 2)) {
      if (st.hasLoop) { add("O", 0.62); add("0", 0.50); add("o", 0.45); }
      else { add("C", 0.40); add("U", 0.35); }
    }
    // A-like: needs real corners (an apex + two leg-bends), not just any
    // two strokes with a coincidental horizontal-ish segment. The old
    // `nStrokes >= 2 && hasHBar` branch was the single highest score this
    // engine hands out (0.70) and the easiest one for a chaotic multi-stroke
    // scribble to satisfy by accident — crossing lines routinely produce 2+
    // strokes with SOME near-horizontal component. Requiring corners >= 2
    // in every case means the shape actually has to bend the way a written
    // "A" does, not just span sideways somewhere.
    if (st.corners >= 2 && st.hasHBar && (st.nStrokes >= 2 || st.aspect > 0.45)) {
      add("A", 0.70);
      add("H", 0.40);
      add("t", 0.35);
    }
    // H / T with bar
    if (st.hasHBar && st.nStrokes >= 2 && st.aspect > 0.4) {
      add("H", Math.max(0.45, st.nStrokes >= 3 ? 0.55 : 0.45));
      add("T", 0.40);
      add("t", 0.42);
      add("E", 0.38);
      add("F", 0.35);
    }
    // Many corners zigzag → M W N Z
    if (st.corners >= 4) {
      if (st.aspect > 1.0) { add("M", 0.50); add("W", 0.48); }
      else { add("N", 0.42); add("Z", 0.40); add("z", 0.38); }
    }
    // S-curve-ish single stroke medium aspect
    if (st.nStrokes === 1 && st.corners >= 2 && st.aspect > 0.35 && st.aspect < 0.9) {
      add("S", 0.42); add("s", 0.40); add("5", 0.35);
    }
    // Digits squat
    if (st.aspect > 0.55 && st.aspect < 1.1 && st.nStrokes <= 2 && st.corners <= 3) {
      add("0", 0.30); add("8", 0.28); add("6", 0.26); add("9", 0.26);
    }
    // Default: if almost nothing matched, don't invent a letter
    guesses.sort(function (a, b) { return b.score - a.score; });
    // unique by char keep best
    var seen = {}, uniq = [];
    guesses.forEach(function (g) {
      if (!seen[g.ch]) { seen[g.ch] = 1; uniq.push(g); }
    });
    var top = uniq[0];
    if (!top || top.score < 0.34) {
      return Promise.resolve({ text: "", conf: 0, engine: "geometry", charCandidates: [] });
    }
    var cands = uniq.slice(0, 5).map(function (g) {
      return { char: g.ch, conf: g.score };
    });
    return Promise.resolve({
      text: top.ch,
      conf: top.score,
      engine: "geometry",
      charCandidates: [cands]
    });
  }

  /** True when OCR says I/l/1 but the ink is clearly NOT a tall thin stick. */
  function isImplausibleIFamily(text, strokes, overall) {
    if (!text) return false;
    var t = String(text).replace(/\s+/g, "");
    if (!/^[Il1|]+$/.test(t)) return false;
    // Pixel bbox is always available and is the most reliable "not a stick" test.
    if (overall) {
      var bw = overall.maxX - overall.minX + 1;
      var bh = overall.maxY - overall.minY + 1;
      if (bw / Math.max(1, bh) > 0.38) return true;
    }
    var st;
    try { st = strokeStats(strokes, overall); } catch (e) { return true; }
    if (st.hasLoop) return true;
    if (st.hasHBar) return true;
    if (st.corners >= 2) return true;
    if (st.nStrokes >= 2 && st.aspect > 0.28) return true;
    if (st.nStrokes >= 3) return true;
    if (st.aspect > 0.45) return true;
    return false;
  }


    // run parallel engines

  global.RxRecognizer = {
    GRID_SIZE: GRID_SIZE,
    ensureTesseract: ensureTesseract,
    loadProfileTemplates: loadProfileTemplates,
    loadCnn: loadCnn,
    loadBaseArchive: loadBaseArchive,
    recognizeWithCnn: recognizeWithCnn,
    recognizeWithProfile: recognizeWithProfile,
    recognizeWithTesseract: recognizeWithTesseract,
    findInkBBox: findInkBBox,
    recognizeWithGeometry: recognizeWithGeometry,

    recognizeAll: function (imgData, w, h, overall, strokesSnapshot, cropCanvas, pointStrokes) {
      var poly = (pointStrokes && pointStrokes.length) ? pointStrokes : null;

      function finalize(cnn, profile, geo, tess) {
        // HARD RULE: never accept OCR I/l/1 unless the ink is a tall thin stick.
        // Without this, Tesseract turns almost every handwritten letter into "I".
        if (tess.text && /^[Il1|]+$/.test(String(tess.text).replace(/\s+/g, ""))) {
          if (isImplausibleIFamily(tess.text, poly, overall) || (tess.conf || 0) < 0.92) {
            tess = { text: "", conf: 0, engine: "tesseract", rejected: "false-I" };
          }
        }

        var text = "", engine = "";
        var cScore = cnn.conf || 0;
        // Accept/reject against MIN_SIMILARITY must run on the profile
        // engine's RAW similarity. matchProfileGrid() already applies its
        // own PERSONAL_BOOST (1.25x) internally before this point, so
        // boosting a second time here — then comparing to the 70% floor —
        // double-counted the boost (~1.62x combined) and made the floor
        // unreachable for personal samples: almost anything the matcher
        // accepted internally cleared 70% automatically. The handwriting
        // priority boost still applies, but only to `rank`, which decides
        // the winner among candidates that already cleared MIN_SIMILARITY
        // on their own raw score — never to whether a candidate clears the
        // threshold at all.
        var pRawSim = profile.text ? toSimilarity("profile", profile.conf || 0) : 0;
        var pPriority = profile.source === "personal" ? 1.15 : 1.05; // ranking only, not threshold
        var tScore = tess.conf || 0;
        var tessIsIFamily = tess.text && /^[Il1|]+$/.test(String(tess.text).replace(/\s+/g, ""));

        // Step 1+2: every LIBRARY-BASED engine's guess → shared similarity
        // scale, drop anything under MIN_SIMILARITY (nothing below this is a
        // candidate). `rank` (sim, boosted by handwriting priority where
        // applicable) is what decides the winner in step 3; `sim` alone is
        // what has to clear MIN_SIMILARITY to be a candidate at all.
        //
        // Geometry is deliberately EXCLUDED from this list. Unlike the other
        // three engines, it never measures similarity against any trained
        // template — it assigns fixed, hand-picked confidence numbers (e.g.
        // "A" always scores exactly 0.70) whenever a crude structural rule
        // fires (has a corner, has something roughly horizontal, has a
        // loop...). Those rules are trivially satisfied by meaningless
        // scribbles — a stray loop reads as "O", two crossing lines read as
        // "A", any short vertical squiggle reads as "l" — and because the
        // hard-coded scores for exactly those three guesses sit at or above
        // SIMILARITY_CALIBRATION.geometry, they cleared MIN_SIMILARITY on
        // literally every messy stroke that happened to match the shape,
        // regardless of real closeness to a genuine letter. That is what let
        // random/meaningless drawing get "recognized" even though every
        // other engine correctly stayed silent. Geometry's judgement is
        // still used below (line ~1560s) to fix up an implausible I/l/1/|
        // guess from another engine that DID clear the bar — that is a
        // narrow correction, not an independent vote — but it can no longer
        // manufacture a letter out of nothing on its own.
        var candidates = [
          { engine: "profile", text: profile.text, sim: pRawSim, rank: pRawSim * pPriority },
          { engine: "cnn", text: cnn.text, sim: cnn.text ? toSimilarity("cnn", cScore) : 0 },
          { engine: "tesseract", text: (tess.text && !tessIsIFamily) ? tess.text : "", sim: (tess.text && !tessIsIFamily) ? toSimilarity("tesseract", tScore) : 0 }
        ].filter(function (c) { return c.text && c.sim >= MIN_SIMILARITY; });
        candidates.forEach(function (c) { if (c.rank == null) c.rank = c.sim; });

        // Step 3: nearest pattern wins — highest rank among survivors that
        // already cleared MIN_SIMILARITY on raw similarity.
        candidates.sort(function (a, b) { return b.rank - a.rank; });
        if (candidates.length) {
          text = candidates[0].text;
          engine = candidates[0].engine;
        }
        // Deliberately NO further fallback: if nothing cleared MIN_SIMILARITY
        // above, we do NOT guess-and-type a "closest" character. Meaningless/
        // unclear strokes must stay unrecognized — the caller can offer the
        // raw candidates as taps instead (see `suggested` below), but nothing
        // gets typed until a human confirms it, either by tapping a
        // suggestion or writing the letter again.

        // Cross-validation exception: two independent engines landing on the
        // exact same letter is real corroboration even if either alone was
        // borderline — this is the one deliberate exception to "highest
        // single similarity wins", not a stealth fallback. It still
        // requires each engine to individually clear a minimum similarity
        // first — otherwise two weak, unrelated guesses that happen to
        // coincide (a real way meaningless strokes became a typed letter)
        // could overrule the MIN_SIMILARITY rejection above entirely.
        if (cnn.text && profile.text && cnn.text === profile.text &&
            toSimilarity("cnn", cScore) >= 0.5 && pRawSim >= 0.5) {
          text = cnn.text; engine = "cnn";
        }
        // Single-letter crops: never keep multi-char OCR garbage
        if (text && text.length > 2 && overall) {
          var bw = overall.maxX - overall.minX + 1;
          var bh = overall.maxY - overall.minY + 1;
          if (bw / Math.max(1, bh) < 1.5) text = text.charAt(0);
        }
        // Final safety: strip residual I-family unless shape is a stick.
        //
        // Order matters: checking `geo.text` FIRST and only falling back to
        // isImplausibleIFamily() when geo had nothing to say would let
        // geometry override an already-plausible, correctly-recognized I/l/1
        // any time its crude structural rules happened to fire on some
        // unrelated feature of the stroke — and worse, it accepted geo's
        // guess at ANY score down to 0.34 (geometry's own bare "did something
        // fire" floor), nowhere near the 70% MIN_SIMILARITY every other
        // engine must clear to type anything. That is a real hole in the
        // rule "never type unless >=70% confident": a shape that legitimately
        // read as "I" at high confidence could get silently replaced by a
        // geometry guess with as little as 34% backing it.
        //
        // Fixed order: only ask geometry for a correction once we've
        // independently decided (via isImplausibleIFamily, which inspects
        // the real stroke shape) that the I/l/1 guess was implausible in the
        // first place. And even then, require geometry's own confidence to
        // clear a real floor — well above its 0.34 "a rule fired at all"
        // minimum — before trusting its replacement letter.
        if (text && /^[Il1|]+$/.test(String(text).replace(/\s+/g, ""))) {
          if (isImplausibleIFamily(text, poly, overall)) {
            var GEO_CORRECTION_FLOOR = 0.55;
            if (geo.text && !/^[Il1|]+$/.test(String(geo.text)) &&
                (geo.conf || 0) >= GEO_CORRECTION_FLOOR) {
              text = geo.text; engine = "geometry";
            } else {
              text = ""; engine = "";
            }
          }
        }
        // When nothing was confident enough to commit, still surface the
        // single best per-engine guess as a *suggestion* (never auto-typed)
        // so the write bar can offer "did you mean…" taps instead of
        // silently inserting a wrong letter.
        var suggested = null;
        if (!text) {
          suggested =
            (cnn.charCandidates && cnn.charCandidates[0]) ||
            (profile.charCandidates && profile.charCandidates[0]) ||
            (geo.charCandidates && geo.charCandidates[0]) ||
            null;
        }
        return {
          text: text || "",
          engine: engine,
          cnn: cnn,
          profile: profile,
          geometry: geo,
          tess: tess,
          suggested: suggested,
          charCandidates: (
            engine === "cnn" ? cnn.charCandidates :
            engine === "profile" ? profile.charCandidates :
            engine === "geometry" ? geo.charCandidates :
            null
          )
        };
      }

      var cnnP = recognizeWithCnn(imgData, w, h, overall, strokesSnapshot).catch(function () {
        return { text: "", conf: 0, engine: "cnn", candidates: [] };
      });
      var profileP = loadProfileTemplates().then(function () {
        return recognizeWithProfile(imgData, w, h, overall, strokesSnapshot);
      }).catch(function () {
        return { text: "", conf: 0, engine: "profile" };
      });
      var geoP = recognizeWithGeometry(poly, overall).catch(function () {
        return { text: "", conf: 0, engine: "geometry" };
      });
      var noTess = { text: "", conf: 0, engine: "tesseract" };

      // Fast path: CNN/profile/geometry are pure in-page computation and
      // resolve in a few ms. Tesseract is a full OCR pass through a web
      // worker and is by far the slowest of the four — and per the ranking
      // in finalize(), it only ever wins when the other three are already
      // unsure. Waiting for it on EVERY letter (old behavior) added visible
      // lag for a doctor writing at normal speed. So: run the fast three
      // first: if one of them is already confident enough to win outright
      // under the same ranking, return immediately without ever starting
      // Tesseract. Only fall through to the full race (with Tesseract) when
      // the fast engines are genuinely unsure.
      return Promise.all([cnnP, profileP, geoP]).then(function (fast) {
        var cnn = fast[0] || {}, profile = fast[1] || {}, geo = fast[2] || {};
        var cScore = cnn.conf || 0;
        var pScore = (profile.conf || 0) * (profile.source === "personal" ? 1.30 : 1.10);
        var fastConfident =
          (profile.text && profile.source === "personal" && pScore >= 0.30) ||
          (cnn.text && cScore >= 0.55 && cScore >= pScore);
        if (fastConfident) {
          return finalize(cnn, profile, geo, noTess);
        }
        var tessP = new Promise(function (resolve) {
          setTimeout(function () { resolve(noTess); }, 3500);
        });
        if (cropCanvas) {
          tessP = Promise.race([
            recognizeWithTesseract(cropCanvas).catch(function () { return noTess; }),
            tessP
          ]);
        }
        return tessP.then(function (tess) {
          return finalize(cnn, profile, geo, tess || noTess);
        });
      });
    },
    invalidateProfile: function () { _profileCache = null; _profileCachePromise = null; },
    /** mode: "digits" | "letters" | null (null/other = no restriction). */
    setCharMode: function (mode) { _charMode = (mode === "digits" || mode === "letters") ? mode : null; },
    getCharMode: function () { return _charMode; },
    loadProfileTemplates: loadProfileTemplates,
    preload: function () {
      ensureTesseract();
      loadProfileTemplates();
      loadCnn();
    }
  };
})(window);
