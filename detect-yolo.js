// YOLO11n person detector. Prefers a worker so the camera preview stays responsive.
(function () {
  "use strict";

  var MODE_KEY = "crowd-yolo-mode";
  var worker = null;
  var pending = {};
  var nextId = 1;
  var info = { engine: "YOLO11n ONNX 640", backend: "", mode: "accurate" };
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

  var IOU_THRESH = 0.7;

  function iou(a, b) {
    var xx1 = Math.max(a[0], b[0]);
    var yy1 = Math.max(a[1], b[1]);
    var xx2 = Math.min(a[2], b[2]);
    var yy2 = Math.min(a[3], b[3]);
    var inter = Math.max(0, xx2 - xx1) * Math.max(0, yy2 - yy1);
    var areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
    var areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
    return inter / (areaA + areaB - inter + 1e-9);
  }

  function nms(cands) {
    cands.sort(function (a, b) { return b.score - a.score; });
    var keep = [];
    for (var i = 0; i < cands.length; i++) {
      var ok = true;
      for (var j = 0; j < keep.length; j++) {
        if (iou(cands[i].xyxy, keep[j].xyxy) > IOU_THRESH) { ok = false; break; }
      }
      if (ok) keep.push(cands[i]);
    }
    return keep;
  }

  function disposeTensor(t) {
    try { if (t && typeof t.dispose === "function") t.dispose(); } catch (e) {}
  }

  function disposeOutputs(results) {
    if (!results) return;
    Object.keys(results).forEach(function (k) { disposeTensor(results[k]); });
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
    var w = new Worker("detect-yolo-worker.js");
    worker = w;
    w.onmessage = onWorkerMessage;
    w.onerror = function (e) {
      if (w !== worker) return;
      rejectPending(new Error(e.message || "worker failed"));
    };
  }

  async function loadFallback(mode) {
    if (!window.ort) {
      await new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.all.min.js";
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
      });
    }
    ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
    ort.env.wasm.numThreads = 1;
    var input = mode === "fast" ? 416 : 640;
    var model = mode === "fast" ? "models/yolo11n-416.onnx" : "models/yolo11n.onnx";
    var session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
    var canvas = document.createElement("canvas");
    canvas.width = input; canvas.height = input;
    var ctx = canvas.getContext("2d", { willReadFrequently: true });
    fallback = {
      detect: async function (source, minScore, maxResults) {
        var sw = source.videoWidth || source.naturalWidth || source.width;
        var sh = source.videoHeight || source.naturalHeight || source.height;
        var r = Math.min(input / sh, input / sw);
        var nw = Math.round(sw * r), nh = Math.round(sh * r);
        var left = Math.round((input - nw) / 2 - 0.1);
        var top = Math.round((input - nh) / 2 - 0.1);
        ctx.fillStyle = "rgb(114,114,114)";
        ctx.fillRect(0, 0, input, input);
        ctx.drawImage(source, 0, 0, sw, sh, left, top, nw, nh);
        var pix = ctx.getImageData(0, 0, input, input).data;
        var data = new Float32Array(3 * input * input);
        var n = input * input;
        for (var i = 0, p = 0; i < n; i++, p += 4) {
          data[i] = pix[p] / 255;
          data[n + i] = pix[p + 1] / 255;
          data[2 * n + i] = pix[p + 2] / 255;
        }
        var tensor = new ort.Tensor("float32", data, [1, 3, input, input]);
        var out = null;
        try {
          var feeds = {};
          feeds[session.inputNames[0]] = tensor;
          out = await session.run(feeds);
          var output = out[session.outputNames[0]];
          var raw = output.data, dims = output.dims;
          var channelsFirst = dims[1] < dims[2];
          var num = channelsFirst ? dims[2] : dims[1];
          var ch = channelsFirst ? dims[1] : dims[2];
          function at(c, i) { return channelsFirst ? raw[c * num + i] : raw[i * ch + c]; }
          var cands = [];
          for (var k = 0; k < num; k++) {
            var score = at(4, k);
            if (score < minScore) continue;
            var cx = at(0, k), cy = at(1, k), w = at(2, k), h = at(3, k);
            cands.push({ score: score, xyxy: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2] });
          }
          var kept = nms(cands);
          var people = [];
          for (var m = 0; m < kept.length; m++) {
            var b = kept[m].xyxy;
            var x1 = Math.max(0, Math.min(sw, (b[0] - left) / r));
            var y1 = Math.max(0, Math.min(sh, (b[1] - top) / r));
            var x2 = Math.max(0, Math.min(sw, (b[2] - left) / r));
            var y2 = Math.max(0, Math.min(sh, (b[3] - top) / r));
            var bw = x2 - x1, bh = y2 - y1;
            if (bw < 1 || bh < 1) continue;
            people.push({ class: "person", score: kept[m].score, bbox: [x1, y1, bw, bh] });
          }
          return people.slice(0, maxResults);
        } finally {
          disposeOutputs(out);
          disposeTensor(tensor);
        }
      }
    };
    info = { engine: mode === "fast" ? "YOLO11n ONNX 416" : "YOLO11n ONNX 640", backend: "WASM", mode: mode };
    return info;
  }

  async function loadInternal(mode) {
    mode = mode === "fast" ? "fast" : "accurate";
    saveMode(mode);
    fallback = null;
    stopWorker();
    try {
      if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") throw new Error("no worker");
      startWorker();
      var ready = await callWorker({ type: "load", mode: mode });
      info = ready.info;
      return Object.assign({ libUrl: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.all.min.js" }, info);
    } catch (e) {
      stopWorker();
      var fb = await loadFallback(mode);
      return Object.assign({ libUrl: "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.all.min.js" }, fb);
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
    if (msg.backend) info.backend = msg.backend;
    return msg.people || [];
  }

  window.CrowdYolo = {
    engine: "YOLO11n ONNX",
    load: load,
    detect: detect,
    setMode: function (mode) { return load({ mode: mode }); },
    mode: function () { return info.mode || savedMode(); },
    backend: function () { return info.backend || ""; },
    engineName: function () { return info.engine || "YOLO11n ONNX 640"; },
    ready: function () { return loaded; }
  };
})();
