// MediaPipe person detector worker. Keeps GPU/CPU inference off the UI thread.
"use strict";

var TASKS_VERSION = "1.5.0";
var WASM_BASE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@" + TASKS_VERSION + "/wasm";
var MODELS = {
  accurate: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite",
  fast: "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite"
};
var CACHE_NAME = "crowd-mp-models-v1";

var detector = null;
var backend = "";
var mode = "accurate";
var lastTs = 0;
var gpuCanvas = null;
var modelBuffer = null;

function nextTimestamp() {
  var t = performance.now();
  if (t <= lastTs) t = lastTs + 1;
  lastTs = t;
  return t;
}

function makeGpuCanvas() {
  if (typeof OffscreenCanvas !== "undefined") {
    gpuCanvas = new OffscreenCanvas(640, 480);
    return gpuCanvas;
  }
  return null;
}

async function cachedModel(url) {
  try {
    var cache = await caches.open(CACHE_NAME);
    var hit = await cache.match(url);
    if (!hit) {
      var res = await fetch(url, { cache: "force-cache" });
      if (!res.ok) throw new Error("model http " + res.status);
      await cache.put(url, res.clone());
      hit = res;
    }
    return new Uint8Array(await hit.arrayBuffer());
  } catch (e) {
    var res2 = await fetch(url, { cache: "force-cache" });
    if (!res2.ok) throw new Error("model http " + res2.status);
    return new Uint8Array(await res2.arrayBuffer());
  }
}

async function createDetector(fileset, delegate, buffer) {
  var options = {
    baseOptions: { modelAssetBuffer: buffer, delegate: delegate },
    runningMode: "VIDEO",
    scoreThreshold: 0.2,
    maxResults: 50,
    categoryAllowlist: ["person"]
  };
  if (delegate === "GPU") {
    var canvas = makeGpuCanvas();
    if (canvas) options.canvas = canvas;
  }
  return Vision.ObjectDetector.createFromOptions(fileset, options);
}

function timeDetect(det, frame) {
  det.detectForVideo(frame, nextTimestamp());
  var t0 = performance.now();
  det.detectForVideo(frame, nextTimestamp());
  return performance.now() - t0;
}

async function closeDet(det) {
  try { if (det && det.close) det.close(); } catch (e) {}
}

async function loadEngine(nextMode) {
  mode = nextMode === "fast" ? "fast" : "accurate";
  importScripts("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@" + TASKS_VERSION + "/vision_bundle.js");
  var fileset = await Vision.FilesetResolver.forVisionTasks(WASM_BASE);
  modelBuffer = await cachedModel(MODELS[mode]);
  var probe = gpuCanvas || makeGpuCanvas() || { width: 64, height: 64 };

  var gpuDet = null, cpuDet = null, gpuMs = Infinity, cpuMs = Infinity;
  try {
    gpuDet = await createDetector(fileset, "GPU", modelBuffer);
    gpuMs = timeDetect(gpuDet, probe);
  } catch (e) {
    await closeDet(gpuDet);
    gpuDet = null;
  }
  try {
    cpuDet = await createDetector(fileset, "CPU", modelBuffer);
    cpuMs = timeDetect(cpuDet, probe);
  } catch (e) {
    await closeDet(cpuDet);
    cpuDet = null;
  }
  if (!gpuDet && !cpuDet) throw new Error("MediaPipe detector failed");

  // Keep the current accurate GPU path unless CPU is clearly faster on this device.
  if (gpuDet && (!cpuDet || gpuMs <= cpuMs * 1.15)) {
    await closeDet(cpuDet);
    detector = gpuDet;
    backend = "GPU";
  } else {
    await closeDet(gpuDet);
    detector = cpuDet;
    backend = "CPU";
  }
  return {
    engine: mode === "fast" ? "MediaPipe EfficientDet-Lite0" : "MediaPipe EfficientDet-Lite2",
    backend: backend,
    mode: mode,
    gpuMs: isFinite(gpuMs) ? Math.round(gpuMs) : null,
    cpuMs: isFinite(cpuMs) ? Math.round(cpuMs) : null
  };
}

function toPeople(result, minScore, maxResults) {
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
    if (!person || person.score < minScore) continue;
    out.push({ class: "person", score: person.score, bbox: [box.originX, box.originY, box.width, box.height] });
  }
  if (out.length > maxResults) {
    out.sort(function (a, b) { return b.score - a.score; });
    out = out.slice(0, maxResults);
  }
  return out;
}

self.onmessage = async function (ev) {
  var msg = ev.data || {};
  try {
    if (msg.type === "load") {
      await closeDet(detector);
      detector = null;
      var info = await loadEngine(msg.mode);
      self.postMessage({ type: "ready", id: msg.id, info: info });
      return;
    }
    if (msg.type === "detect") {
      if (!detector) throw new Error("detector not ready");
      var t0 = performance.now();
      var result = detector.detectForVideo(msg.bitmap, nextTimestamp());
      var people = toPeople(result, msg.scoreThreshold, msg.maxResults);
      if (msg.bitmap && msg.bitmap.close) msg.bitmap.close();
      self.postMessage({ type: "result", id: msg.id, people: people, ms: performance.now() - t0 });
    }
  } catch (e) {
    if (msg.bitmap && msg.bitmap.close) try { msg.bitmap.close(); } catch (e2) {}
    self.postMessage({ type: "error", id: msg.id, error: String(e && e.message || e) });
  }
};
