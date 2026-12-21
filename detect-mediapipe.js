// MediaPipe person detector. Prefers a worker so the camera preview stays responsive.
(function () {
  "use strict";

  var MODE_KEY = "crowd-mp-mode";
  var worker = null;
  var pending = {};
  var nextId = 1;
  var info = { engine: "MediaPipe EfficientDet-Lite2", backend: "", mode: "accurate" };
  var loadPromise = null;
  var fallback = null;
  var loaded = false;

  function savedMode() {
    try { return localStorage.getItem(MODE_KEY) === "fast" ? "fast" : "accurate"; } catch (e) { return "accurate"; }
  }
  function saveMode(mode) {
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
  }

  function sourceSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src.videoWidth) return { w: src.videoWidth, h: src.videoHeight };
    if (src.naturalWidth) return { w: src.naturalWidth, h: src.naturalHeight };
    return { w: src.width || 0, h: src.height || 0 };
  }

  function rejectPending(err) {
    var errObj = err || new Error("worker terminated");
    Object.keys(pending).forEach(function (id) {
      pending[id].reject(errObj);
    });
    pending = {};
  }

  function stopWorker() {
    if (worker) {
      var old = worker;
      worker = null;
      old.onmessage = null;
      old.onerror = null;
      try { old.terminate(); } catch (e) {}
    }
    rejectPending(new Error("worker terminated"));
  }

  function callWorker(msg, transfer) {
    return new Promise(function (resolve, reject) {
      if (!worker) { reject(new Error("worker unavailable")); return; }
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      msg.id = id;
      try {
        worker.postMessage(msg, transfer || []);
      } catch (e) {
        delete pending[id];
        reject(e);
      }
    });
  }

  function onWorkerMessage(ev) {
    if (ev.target !== worker) return;
    var msg = ev.data || {};
    var slot = pending[msg.id];
    if (!slot) return;
    delete pending[msg.id];
    if (msg.type === "error") slot.reject(new Error(msg.error || "worker error"));
    else slot.resolve(msg);
  }

  function startWorker() {
    var w = new Worker("detect-mediapipe-worker.js");
    worker = w;
    w.onmessage = onWorkerMessage;
    w.onerror = function (e) {
      if (w !== worker) return;
      rejectPending(new Error(e.message || "worker failed"));
    };
  }

  async function loadFallback(mode) {
    // Main-thread fallback if Worker is blocked.
    if (!window.Vision) {
      await new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/vision_bundle.js";
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
      });
    }
    var fileset = await Vision.FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm");
    var model = mode === "fast"
      ? "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite"
      : "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite";
    var canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 480;
    var det = null, backend = "CPU";
    try {
      det = await Vision.ObjectDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: model, delegate: "GPU" },
        canvas: canvas,
        runningMode: "VIDEO",
        scoreThreshold: 0.2,
        maxResults: 50,
        categoryAllowlist: ["person"]
      });
      backend = "GPU";
    } catch (e) {
      det = await Vision.ObjectDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: model, delegate: "CPU" },
        runningMode: "VIDEO",
        scoreThreshold: 0.2,
        maxResults: 50,
        categoryAllowlist: ["person"]
      });
    }
    var ts = 1;
    fallback = {
      detect: function (source, minScore, maxResults) {
        var result = det.detectForVideo(source, ts++);
        var out = [];
        (result.detections || []).forEach(function (d) {
          var box = d.boundingBox;
          var cat = (d.categories || []).find(function (c) { return String(c.categoryName || "").toLowerCase() === "person"; });
          if (!box || !cat || cat.score < minScore) return;
          out.push({ class: "person", score: cat.score, bbox: [box.originX, box.originY, box.width, box.height] });
        });
        if (out.length > maxResults) out = out.slice(0, maxResults);
        return out;
      }
    };
    info = {
      engine: mode === "fast" ? "MediaPipe EfficientDet-Lite0" : "MediaPipe EfficientDet-Lite2",
      backend: backend,
      mode: mode
    };
    return info;
  }

  async function loadInternal(mode) {
    mode = mode === "fast" ? "fast" : "accurate";
    saveMode(mode);
    fallback = null;
    stopWorker();
    try {
      if (typeof Worker === "undefined") throw new Error("no worker");
      startWorker();
      var ready = await callWorker({ type: "load", mode: mode });
      info = ready.info;
      return Object.assign({ libUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/vision_bundle.js" }, info);
    } catch (e) {
      stopWorker();
      var fb = await loadFallback(mode);
      return Object.assign({ libUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/vision_bundle.js" }, fb);
    }
  }

  function load(opts) {
    var mode = (opts && opts.mode) || savedMode();
    loaded = false;
    loadPromise = loadInternal(mode).then(function (info) {
      loaded = true;
      return info;
    }).catch(function (e) {
      loadPromise = null;
      loaded = false;
      throw e;
    });
    return loadPromise;
  }

  async function detect(source, opts) {
    opts = opts || {};
    if (!loadPromise) await load();
    else await loadPromise;
    var size = sourceSize(source);
    if (!size.w || !size.h) return [];
    var minScore = opts.scoreThreshold == null ? 0.5 : Number(opts.scoreThreshold);
    var maxResults = opts.maxResults == null ? 50 : Number(opts.maxResults);
    if (fallback) return fallback.detect(source, minScore, maxResults);
    var bitmap = await createImageBitmap(source);
    var msg = await callWorker({
      type: "detect",
      bitmap: bitmap,
      scoreThreshold: minScore,
      maxResults: maxResults
    }, [bitmap]);
    return msg.people || [];
  }

  window.CrowdMediaPipe = {
    engine: "MediaPipe EfficientDet-Lite2",
    load: load,
    detect: detect,
    setMode: function (mode) { return load({ mode: mode }); },
    mode: function () { return info.mode || savedMode(); },
    backend: function () { return info.backend || ""; },
    engineName: function () { return info.engine || "MediaPipe EfficientDet-Lite2"; },
    ready: function () { return loaded; }
  };
})();
