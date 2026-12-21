# models

`yolo11n.onnx` is the default accurate Ultralytics YOLO11n detector (640 input). `yolo11n-416.onnx` is the faster 416-input export used by the on-page 빠름 toggle.

Both were exported in this repository from the official `yolo11n.pt` weights:

- weights: https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n.pt
- export: Ultralytics 8.4.251, `format=onnx`, `imgsz=640`, `opset=12`, `simplify=True`, `nms=False`
- input: `images` float32 `[1, 3, 640, 640]`
- output: `output0` float32 `[1, 84, 8400]` (4 box values + 80 COCO class scores; person is class 0)

The browser pages `check-yolo.html` and `counter-yolo.html` load this file from GitHub Pages and run letterbox preprocessing plus NMS themselves.
