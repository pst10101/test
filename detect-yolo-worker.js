// YOLO11n ONNX worker: letterbox, ORT inference, person NMS off the UI thread.
"use strict";

var ORT_VERSION = "1.22.0";
var ORT_SCRIPT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VERSION + "/dist/ort.all.min.js";
var ORT_WASM = "https://cdn.jsdelivr.net/npm/onnxruntime-web@" + ORT_VERSION + "/dist/";
var PERSON = 0;
var IOU_THRESH = 0.7;
var MAX_RESULTS = 50;

var session = null;
var backend = "";
var mode = "accurate";
var INPUT = 640;
var canvas = null;
var ctx = null;
var inputData = null;
var runChain = Promise.resolve();
var sessionLock = Promise.resolve();

function withSessionLock(fn) {
  var next = sessionLock.then(fn, fn);
  sessionLock = next.catch(function () {});
  return next;
}

function runSession(feeds) {
  var next = runChain.then(function () { return session.run(feeds); });
  runChain = next.catch(function () {});
  return next;
}

function modelUrl() {
  var file = mode === "fast" ? "models/yolo11n-416.onnx" : "models/yolo11n.onnx";
  return new URL(file, self.location.href).href;
}

function ensureCanvas() {
  if (canvas && canvas.width === INPUT) return;
  if (typeof OffscreenCanvas !== "undefined") canvas = new OffscreenCanvas(INPUT, INPUT);
  else throw new Error("OffscreenCanvas unavailable");
  ctx = canvas.getContext("2d", { willReadFrequently: true });
  inputData = new Float32Array(3 * INPUT * INPUT);
}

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
  var channelsFirst = d1 < d2;
  var num = channelsFirst ? d2 : d1;
  var ch = channelsFirst ? d1 : d2;
  function at(c, i) { return channelsFirst ? data[c * num + i] : data[i * ch + c]; }
  var cands = [];
  for (var i = 0; i < num; i++) {
    var score = at(4 + PERSON, i);
    if (score < minScore) continue;
    var cx = at(0, i), cy = at(1, i), w = at(2, i), h = at(3, i);
    cands.push({ score: score, xyxy: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2] });
  }
  var kept = nms(cands);
  var people = [];
  for (var k = 0; k < kept.length; k++) {
    var b = kept[k].xyxy;
    var x1 = Math.max(0, Math.min(sw, (b[0] - geom.left) / geom.r));
    var y1 = Math.max(0, Math.min(sh, (b[1] - geom.top) / geom.r));
    var x2 = Math.max(0, Math.min(sw, (b[2] - geom.left) / geom.r));
    var y2 = Math.max(0, Math.min(sh, (b[3] - geom.top) / geom.r));
    var bw = x2 - x1, bh = y2 - y1;
    if (bw < 1 || bh < 1) continue;
    people.push({ class: "person", score: kept[k].score, bbox: [x1, y1, bw, bh] });
  }
  return people;
}

function disposeTensor(t) {
  try { if (t && typeof t.dispose === "function") t.dispose(); } catch (e) {}
}

function disposeOutputs(results) {
  if (!results) return;
  Object.keys(results).forEach(function (k) { disposeTensor(results[k]); });
}

async function releaseSession(s) {
  try { if (s && s.release) await s.release(); } catch (e) {}
}

async function warmup() {
  ensureCanvas();
  ctx.fillStyle = "rgb(114,114,114)";
  ctx.fillRect(0, 0, INPUT, INPUT);
  fillTensor();
  var tensor = new ort.Tensor("float32", inputData, [1, 3, INPUT, INPUT]);
  var results = null;
  try {
    var feeds = {};
    feeds[session.inputNames[0]] = tensor;
    results = await runSession(feeds);
  } finally {
    disposeOutputs(results);
    disposeTensor(tensor);
  }
}

async function timeWarmup() {
  await warmup();
  var t0 = performance.now();
  await warmup();
  return performance.now() - t0;
}

async function createSession(ep) {
  session = await ort.InferenceSession.create(modelUrl(), {
    executionProviders: [ep],
    graphOptimizationLevel: "all"
  });
  backend = ep === "webgpu" ? "WebGPU" : "WASM";
}

async function loadEngine(nextMode) {
  mode = nextMode === "fast" ? "fast" : "accurate";
  INPUT = mode === "fast" ? 416 : 640;
  canvas = null;
  importScripts(ORT_SCRIPT);
  ort.env.wasm.wasmPaths = ORT_WASM;
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;

  await releaseSession(session);
  session = null;

  var gpuOk = false;
  try { gpuOk = !!navigator.gpu && !!(await navigator.gpu.requestAdapter()); } catch (e) { gpuOk = false; }
  if (gpuOk) {
    try {
      await createSession("webgpu");
      var t0 = performance.now();
      await warmup();
      var gpuMs = performance.now() - t0;
      if (gpuMs > 450) {
        await releaseSession(session);
        session = null;
      }
    } catch (e) {
      await releaseSession(session);
      session = null;
    }
  }
  if (!session) {
    await createSession("wasm");
    await warmup();
  }
  return {
    engine: mode === "fast" ? "YOLO11n ONNX 416" : "YOLO11n ONNX 640",
    backend: backend,
    mode: mode,
    input: INPUT
  };
}

self.onmessage = async function (ev) {
  var msg = ev.data || {};
  try {
    if (msg.type === "load") {
      var info = await loadEngine(msg.mode);
      self.postMessage({ type: "ready", id: msg.id, info: info });
      return;
    }
    if (msg.type === "detect") {
      if (!session) throw new Error("session not ready");
      var bmp = msg.bitmap;
      var people = await withSessionLock(async function () {
        var sw = bmp.width, sh = bmp.height;
        ensureCanvas();
        var geom = letterbox(bmp, sw, sh);
        fillTensor();
        var tensor = new ort.Tensor("float32", inputData, [1, 3, INPUT, INPUT]);
        var results = null;
        try {
          var feeds = {};
          feeds[session.inputNames[0]] = tensor;
          results = await runSession(feeds);
          var found = decode(results[session.outputNames[0]], msg.scoreThreshold, geom, sw, sh);
          if (found.length > msg.maxResults) found = found.slice(0, msg.maxResults);
          return found;
        } finally {
          disposeOutputs(results);
          disposeTensor(tensor);
        }
      });
      if (bmp.close) bmp.close();
      self.postMessage({ type: "result", id: msg.id, people: people, backend: backend });
    }
  } catch (e) {
    if (msg.bitmap && msg.bitmap.close) try { msg.bitmap.close(); } catch (e2) {}
    self.postMessage({ type: "error", id: msg.id, error: String(e && e.message || e) });
  }
};
