// MediaPipe Tasks Vision Object Detector (EfficientDet-Lite2) → person boxes.
// Pages keep the old { class, score, bbox:[x,y,w,h] } shape used by drawing/counting.
(function () {
  "use strict";

  var TASKS_VERSION = "1.5.0";
  var SCRIPT_URLS = [
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@" + TASKS_VERSION + "/vision_bundle.js",
    "https://unpkg.com/@mediapipe/tasks-vision@" + TASKS_VERSION + "/vision_bundle.js"
  ];
  var WASM_BASES = [
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@" + TASKS_VERSION + "/wasm",
    "https://unpkg.com/@mediapipe/tasks-vision@" + TASKS_VERSION + "/wasm"
  ];
  // Official Google storage. float16 is the accuracy/speed tradeoff that still runs on the GPU delegate.
  var MODEL_URL = "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite";
  var MAX_RESULTS = 50;

  var detector = null;
  var backend = "";
  var lastTs = 0;
  var gpuCanvas = null;
  var loadPromise = null;

  function loadScript(src, ms) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      var timer = setTimeout(function () { s.remove(); reject(new Error("timeout")); }, ms || 20000);
      s.src = src;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = function () { clearTimeout(timer); resolve(src); };
      s.onerror = function () { clearTimeout(timer); s.remove(); reject(new Error("load failed")); };
      document.head.appendChild(s);
    });
  }

  function loadFirst(urls) {
    var i = 0;
    var failed = [];
    function next() {
      if (i >= urls.length) {
        var err = new Error("모든 주소에서 불러오지 못했어요");
        err.failed = failed;
        return Promise.reject(err);
      }
      var u = urls[i++];
      return loadScript(u).catch(function () {
        try { failed.push(new URL(u).host); } catch (e) { failed.push(u); }
        return next();
      });
    }
    return next();
  }

  function nextTimestamp() {
    var t = performance.now();
    if (t <= lastTs) t = lastTs + 1;
    lastTs = t;
    return t;
  }

  function sourceSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src.videoWidth) return { w: src.videoWidth, h: src.videoHeight };
    if (src.naturalWidth) return { w: src.naturalWidth, h: src.naturalHeight };
    return { w: src.width || 0, h: src.height || 0 };
  }

  function toPeople(result, minScore) {
    var out = [];
    var dets = (result && result.detections) || [];
    for (var i = 0; i < dets.length; i++) {
      var d = dets[i];
      var box = d.boundingBox;
      if (!box) continue;
      var cats = d.categories || [];
      var person = null;
      for (var j = 0; j < cats.length; j++) {
        var name = String(cats[j].categoryName || cats[j].displayName || "").toLowerCase();
        if (name === "person") { person = cats[j]; break; }
      }
      if (!person) continue;
      if (person.score < minScore) continue;
      out.push({
        class: "person",
        score: person.score,
        bbox: [box.originX, box.originY, box.width, box.height]
      });
    }
    return out;
  }

  function makeGpuCanvas() {
    if (gpuCanvas) return gpuCanvas;
    gpuCanvas = document.createElement("canvas");
    gpuCanvas.width = 16;
    gpuCanvas.height = 16;
    gpuCanvas.setAttribute("aria-hidden", "true");
    gpuCanvas.style.cssText = "position:fixed;left:-9999px;top:0;width:16px;height:16px;opacity:0;pointer-events:none";
    document.body.appendChild(gpuCanvas);
    return gpuCanvas;
  }

  async function createDetector(fileset, delegate) {
    var options = {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: delegate },
      runningMode: "VIDEO",
      // Keep the internal cutoff a bit low; pages still apply their own slider/config threshold.
      scoreThreshold: 0.2,
      maxResults: MAX_RESULTS,
      categoryAllowlist: ["person"]
    };
    if (delegate === "GPU") options.canvas = makeGpuCanvas();
    return window.Vision.ObjectDetector.createFromOptions(fileset, options);
  }

  async function warmup(det) {
    var c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    var ctx = c.getContext("2d");
    ctx.fillStyle = "#777";
    ctx.fillRect(0, 0, 64, 64);
    det.detectForVideo(c, nextTimestamp());
  }

  async function loadInternal() {
    var lib = await loadFirst(SCRIPT_URLS);
    var visionGlobal = window.Vision;
    if (!visionGlobal || !visionGlobal.FilesetResolver || !visionGlobal.ObjectDetector) {
      throw new Error("MediaPipe 라이브러리를 초기화하지 못했어요");
    }

    var fileset = null;
    var wasmFailed = [];
    for (var i = 0; i < WASM_BASES.length; i++) {
      try {
        fileset = await visionGlobal.FilesetResolver.forVisionTasks(WASM_BASES[i]);
        break;
      } catch (e) {
        try { wasmFailed.push(new URL(WASM_BASES[i]).host); } catch (e2) { wasmFailed.push(WASM_BASES[i]); }
      }
    }
    if (!fileset) {
      var wasmErr = new Error("MediaPipe WASM을 받을 수 없어요");
      wasmErr.failed = wasmFailed;
      throw wasmErr;
    }

    var usedDelegate = "CPU";
    try {
      detector = await createDetector(fileset, "GPU");
      await warmup(detector);
      usedDelegate = "GPU";
    } catch (gpuErr) {
      try { if (detector && detector.close) detector.close(); } catch (e) {}
      detector = await createDetector(fileset, "CPU");
      await warmup(detector);
      usedDelegate = "CPU";
    }
    backend = usedDelegate;
    return {
      engine: "MediaPipe EfficientDet-Lite2",
      backend: backend,
      libUrl: lib,
      modelUrl: MODEL_URL
    };
  }

  function load() {
    if (!loadPromise) loadPromise = loadInternal().catch(function (e) {
      loadPromise = null;
      throw e;
    });
    return loadPromise;
  }

  async function detect(source, opts) {
    opts = opts || {};
    if (!detector) await load();
    var size = sourceSize(source);
    if (!size.w || !size.h) return [];
    var minScore = opts.scoreThreshold == null ? 0.5 : Number(opts.scoreThreshold);
    var maxResults = opts.maxResults == null ? MAX_RESULTS : Number(opts.maxResults);
    var result = detector.detectForVideo(source, nextTimestamp());
    var people = toPeople(result, minScore);
    if (people.length > maxResults) {
      people.sort(function (a, b) { return b.score - a.score; });
      people = people.slice(0, maxResults);
    }
    return people;
  }

  window.CrowdMediaPipe = {
    engine: "MediaPipe EfficientDet-Lite2",
    modelUrl: MODEL_URL,
    scriptUrls: SCRIPT_URLS,
    wasmBases: WASM_BASES,
    load: load,
    detect: detect,
    backend: function () { return backend; },
    ready: function () { return !!detector; }
  };
})();
