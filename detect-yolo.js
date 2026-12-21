// YOLO11n (Ultralytics ONNX, 640) via onnxruntime-web. Person class only.
// Letterbox → NCHW /255 → decode [1,84,8400] → NMS → original-image boxes.
(function () {
  "use strict";

  var ORT_VERSION = "1.22.0";
  var ORT_SCRIPT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VERSION + "/dist/ort.all.min.js";
  var ORT_WASM = "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VERSION + "/dist/";
  var MODEL_URL = "models/yolo11n.onnx";
  var INPUT = 640;
  var PERSON = 0;       // COCO class 0
  var IOU_THRESH = 0.7; // keep overlapping people instead of collapsing them
  var MAX_RESULTS = 50;

  var session = null;
  var backend = "";
  var canvas = null;
  var ctx = null;
  var inputData = null;
  var loadPromise = null;
  var runChain = Promise.resolve();
  var warmed = false;

  function runSession(feeds) {
    var next = runChain.then(function () { return session.run(feeds); });
    runChain = next.catch(function () {});
    return next;
  }

  function loadScript(src, ms) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      var timer = setTimeout(function () { s.remove(); reject(new Error("timeout")); }, ms || 30000);
      s.src = src;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = function () { clearTimeout(timer); resolve(src); };
      s.onerror = function () { clearTimeout(timer); s.remove(); reject(new Error("load failed")); };
      document.head.appendChild(s);
    });
  }

  function sourceSize(src) {
    if (!src) return { w: 0, h: 0 };
    if (src.videoWidth) return { w: src.videoWidth, h: src.videoHeight };
    if (src.naturalWidth) return { w: src.naturalWidth, h: src.naturalHeight };
    return { w: src.width || 0, h: src.height || 0 };
  }

  function ensureCanvas() {
    if (canvas) return;
    canvas = document.createElement("canvas");
    canvas.width = INPUT;
    canvas.height = INPUT;
    ctx = canvas.getContext("2d", { willReadFrequently: true });
    inputData = new Float32Array(1 * 3 * INPUT * INPUT);
  }

  // Same geometry as Ultralytics LetterBox: scale to fit, pad with 114, round pads with ±0.1.
  function letterbox(src, sw, sh) {
    var r = Math.min(INPUT / sh, INPUT / sw);
    var nw = Math.round(sw * r);
    var nh = Math.round(sh * r);
    var dw = (INPUT - nw) / 2;
    var dh = (INPUT - nh) / 2;
    var left = Math.round(dw - 0.1);
    var top = Math.round(dh - 0.1);
    ctx.fillStyle = "rgb(114,114,114)";
    ctx.fillRect(0, 0, INPUT, INPUT);
    ctx.drawImage(src, 0, 0, sw, sh, left, top, nw, nh);
    return { r: r, left: left, top: top };
  }

  function fillTensor() {
    var img = ctx.getImageData(0, 0, INPUT, INPUT).data;
    var n = INPUT * INPUT;
    var data = inputData;
    for (var i = 0, p = 0; i < n; i++, p += 4) {
      data[i] = img[p] / 255;
      data[n + i] = img[p + 1] / 255;
      data[2 * n + i] = img[p + 2] / 255;
    }
  }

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

  function decode(output, minScore, geom, sw, sh) {
    var data = output.data;
    var dims = output.dims;
    var d1 = dims[1], d2 = dims[2];
    var channelsFirst = d1 < d2; // exported YOLO11n is [1, 84, 8400]
    var num = channelsFirst ? d2 : d1;
    var ch = channelsFirst ? d1 : d2;
    function at(c, i) {
      return channelsFirst ? data[c * num + i] : data[i * ch + c];
    }

    var cands = [];
    for (var i = 0; i < num; i++) {
      var score = at(4 + PERSON, i);
      if (score < minScore) continue;
      var cx = at(0, i), cy = at(1, i), w = at(2, i), h = at(3, i);
      cands.push({
        score: score,
        xyxy: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]
      });
    }

    var kept = nms(cands);
    var people = [];
    for (var k = 0; k < kept.length; k++) {
      var b = kept[k].xyxy;
      var x1 = (b[0] - geom.left) / geom.r;
      var y1 = (b[1] - geom.top) / geom.r;
      var x2 = (b[2] - geom.left) / geom.r;
      var y2 = (b[3] - geom.top) / geom.r;
      x1 = Math.max(0, Math.min(sw, x1));
      y1 = Math.max(0, Math.min(sh, y1));
      x2 = Math.max(0, Math.min(sw, x2));
      y2 = Math.max(0, Math.min(sh, y2));
      var bw = x2 - x1, bh = y2 - y1;
      if (bw < 1 || bh < 1) continue;
      people.push({ class: "person", score: kept[k].score, bbox: [x1, y1, bw, bh] });
    }
    return people;
  }

  async function createSession() {
    var gpuOk = false;
    try { gpuOk = !!navigator.gpu && !!(await navigator.gpu.requestAdapter()); } catch (e) { gpuOk = false; }
    if (gpuOk) {
      try {
        session = await ort.InferenceSession.create(MODEL_URL, {
          executionProviders: ["webgpu"],
          graphOptimizationLevel: "all"
        });
        backend = "WebGPU";
        return;
      } catch (e) {
        session = null;
      }
    }
    session = await ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all"
    });
    backend = "WASM";
  }

  async function createWasmSession() {
    session = await ort.InferenceSession.create(MODEL_URL, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all"
    });
    backend = "WASM";
  }

  async function warmup() {
    ensureCanvas();
    ctx.fillStyle = "rgb(114,114,114)";
    ctx.fillRect(0, 0, INPUT, INPUT);
    fillTensor();
    var tensor = new ort.Tensor("float32", inputData, [1, 3, INPUT, INPUT]);
    var feeds = {};
    feeds[session.inputNames[0]] = tensor;
    await runSession(feeds);
  }

  async function timeWarmup() {
    await warmup();
    var t0 = performance.now();
    await warmup();
    return performance.now() - t0;
  }

  async function releaseSession(s) {
    try { if (s && s.release) await s.release(); } catch (e) {}
  }

  async function loadInternal() {
    if (!window.ort) await loadScript(ORT_SCRIPT);
    if (!window.ort) throw new Error("onnxruntime-web을 초기화하지 못했어요");
    ort.env.wasm.wasmPaths = ORT_WASM;
    // GitHub Pages cannot set COOP/COEP, so threaded WASM is unavailable.
    ort.env.wasm.numThreads = 1;
    await createSession();
    var gpuMs = Infinity;
    try {
      gpuMs = await timeWarmup();
    } catch (e) {
      if (backend !== "WebGPU") throw e;
      await releaseSession(session);
      session = null;
      await createWasmSession();
      await warmup();
      gpuMs = Infinity;
    }
    // Software WebGPU can be far slower than WASM. Keep WebGPU only when it is actually faster.
    if (backend === "WebGPU") {
      var gpuSession = session;
      try {
        await createWasmSession();
        var wasmMs = await timeWarmup();
        if (wasmMs + 20 < gpuMs) {
          await releaseSession(gpuSession);
        } else {
          await releaseSession(session);
          session = gpuSession;
          backend = "WebGPU";
        }
      } catch (e) {
        await releaseSession(session);
        session = gpuSession;
        backend = "WebGPU";
      }
    }
    warmed = true;
    return {
      engine: "YOLO11n ONNX",
      backend: backend,
      libUrl: ORT_SCRIPT,
      modelUrl: MODEL_URL
    };
  }

  function load() {
    if (!loadPromise) loadPromise = loadInternal().catch(function (e) {
      loadPromise = null;
      warmed = false;
      throw e;
    });
    return loadPromise;
  }

  async function detect(source, opts) {
    opts = opts || {};
    if (!session) await load();
    var size = sourceSize(source);
    if (!size.w || !size.h) return [];
    ensureCanvas();
    var minScore = opts.scoreThreshold == null ? 0.5 : Number(opts.scoreThreshold);
    var maxResults = opts.maxResults == null ? MAX_RESULTS : Number(opts.maxResults);
    var geom = letterbox(source, size.w, size.h);
    fillTensor();
    var tensor = new ort.Tensor("float32", inputData, [1, 3, INPUT, INPUT]);
    var feeds = {};
    feeds[session.inputNames[0]] = tensor;
    var results = await runSession(feeds);
    var output = results[session.outputNames[0]];
    var people = decode(output, minScore, geom, size.w, size.h);
    if (people.length > maxResults) people = people.slice(0, maxResults);
    return people;
  }

  window.CrowdYolo = {
    engine: "YOLO11n ONNX",
    modelUrl: MODEL_URL,
    scriptUrl: ORT_SCRIPT,
    load: load,
    detect: detect,
    backend: function () { return backend; },
    ready: function () { return !!session && warmed; }
  };
})();
