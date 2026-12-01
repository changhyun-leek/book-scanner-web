# 함께 들어 있는 오픈소스

고치지 않은 원본 그대로 넣었다. 판을 올릴 때는 npm에서 같은 파일을 받아 바꾼다.

| 폴더 | 패키지 | 판 | 라이선스 | 원본 |
|---|---|---|---|---|
| scanic/ | scanic (dist) | 1.8.0 | MIT, (c) 2025 marquaye | https://github.com/marquaye/scanic |
| scanic-ml/ | scanic-ml (dist) — DocCornerNet 모서리 모델과 최소 ONNX Runtime | 0.2.0 | MIT | https://www.npmjs.com/package/scanic-ml |
| jspdf/ | jsPDF (jspdf.umd.min.js) | 4.2.1 | MIT, (c) James Hall, yWorks GmbH | https://github.com/parallax/jsPDF |
| tesseract/ | tesseract.js (dist: tesseract.esm.min.js, worker.min.js) | 7.0.0 | Apache-2.0 | https://github.com/naptha/tesseract.js |
| tesseract/ | tesseract.js-core (tesseract-core-simd-lstm.wasm.js, tesseract-core-lstm.wasm.js) — Tesseract OCR 엔진을 WebAssembly로 빌드한 것 | 6.1.2 | Apache-2.0 | https://github.com/naptha/tesseract.js-core |
| tesseract/lang/ | @tesseract.js-data/kor, eng (4.0.0_best_int traineddata.gz, tessdata_best를 정수화한 것) | 1.0.0 | Apache-2.0 | https://github.com/tesseract-ocr/tessdata_best |

tesseract/의 파일은 처음 「글자 읽기」를 쓸 때만 내려받는다(앱 설치 때 받는 목록 SHELL에는 없다). 받은 모델은 tesseract.js가 IndexedDB에 저장해 다음부터는 오프라인에서도 쓴다.
