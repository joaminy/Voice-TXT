# 쓴 것들과 사용 조건

이 앱의 코드(화면, 소리 처리, 말소리 묶기, SenseVoice 앞처리 등)는 이 저장소에서 직접 만든 것입니다.
아래는 함께 넣었거나 실행 중에 받아 쓰는 다른 사람의 소프트웨어와 모델입니다.

## 저장소에 함께 넣은 것

| 무엇 | 판 | 사용 조건 | 위치 | 출처 |
|---|---|---|---|---|
| ONNX Runtime Web | 1.31.1 | MIT | `vendor/ort/` | <https://github.com/microsoft/onnxruntime> (npm `onnxruntime-web`) |
| Transformers.js | 4.3.2 | Apache-2.0 | `vendor/tf/transformers.min.js` | <https://github.com/huggingface/transformers.js> (npm `@huggingface/transformers`) |
| ONNX Runtime Web (Transformers.js에 딸린 판) | 1.31.0-dev.20260914 | MIT | `vendor/tf/ort-wasm-simd-threaded.asyncify.*` | 위와 같음 |
| Kiwi 한국어 형태소 분석기 | 0.26.0 | Apache-2.0 | `vendor/kiwi/`, `models/kiwi/` | <https://github.com/bab2min/Kiwi> (실행 파일: npm `kiwi-nlp` 0.26.0, 사전: 같은 저장소의 배포 파일 `kiwi_model_v0.26.0_base.tgz`) |
| Silero VAD 말소리 감지 모델 | 6.3 | MIT | `models/silero_vad_16k.onnx` | <https://github.com/snakers4/silero-vad> (PyPI `silero-vad`) |

사용 조건 원문: `vendor/ort/LICENSE`, `vendor/tf/LICENSE`, `vendor/kiwi/LICENSE`, `models/LICENSE-silero-vad.txt`.

25 MB를 넘는 두 파일은 내용을 바꾸지 않고 24 MB 조각으로만 나눴습니다(`tools/split.py`).

| 원래 파일 | 크기 | SHA-256 |
|---|---|---|
| `models/kiwi/cong.mdl` | 92,814,558 | `0e70b8a3b89d57a4322d5242b474010ec6e5885f0e4358d3a4dfa94f90c68da2` |
| `vendor/tf/ort-wasm-simd-threaded.asyncify.wasm` | 26,861,777 | `49871f5a4409519797e127440868a6d1923339d9185907f301a5b2a1d90af082` |

`models/sensevoice-meta.json`은 SenseVoice 모델 파일 안에 적힌 설정값(평균·분산 보정값, 언어 번호)을 꺼내 적은 것입니다.

## 실행 중에 받아 쓰는 음성인식 모델 (저장소에는 없음)

앱이 사용자의 브라우저에서 Hugging Face로부터 직접 받습니다.

| 무엇 | 받는 곳 @ 판 | 사용 조건 |
|---|---|---|
| SenseVoice Small — ONNX 8비트 양자화 | `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` @ `2365baeacb507f821a0c8120fcee3d484dba7a07` | FunASR의 모델 사용 조건을 따릅니다: <https://github.com/modelscope/FunASR#license> |
| Whisper large-v3-turbo — ONNX | `onnx-community/whisper-large-v3-turbo` @ `main` (파일 이름·크기를 확인한 판: `360ebcde2559d60bb474678be3c1de9ef347d01a`) | 원 모델(OpenAI Whisper)은 MIT. 변환본의 조건은 해당 Hugging Face 저장소를 확인하세요 |

SenseVoice는 판을 고정했고, 모델 파일(`model.int8.onnx`, 239,233,841바이트)은 받은 직후 SHA-256
`c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`과 맞는지 확인합니다.
Whisper는 Transformers.js가 받아 보관합니다. 이 라이브러리가 토크나이저 파일이 있는지 물을 때 늘 `main`을 보기 때문에, 판을 고정하면 인터넷이 없을 때 받아 둔 모델을 올리지 못합니다. 그래서 `main`을 씁니다.

모델의 사용 조건은 각 저장소가 정합니다. 이 앱을 다른 사람에게 나눠 주거나 돈을 받고 쓰려면 위 링크의 조건을 먼저 확인하세요.

## 온라인 엔진(선택)

Google Gemini API, OpenAI API는 각 회사의 약관과 요금이 적용됩니다. 키는 사용자가 직접 발급해 넣습니다.
