# 음성 → TXT

녹음 파일을 받아 적어 텍스트(.txt) 파일로 저장하는 휴대폰·PC 앱입니다.
한국어 인식이 정확한 음성인식 AI를 씁니다.

- **Google Gemini 3.5 Transcribe** (`gemini-3.5-transcribe`) — 기본값. 무료 등급으로 시작할 수 있습니다.
- **OpenAI gpt-transcribe** (`gpt-transcribe`) — 유료(크레딧 충전).

주소: <https://joaminy.github.io/Voice-TXT/>

## 인식률을 높이는 방법(앱이 하는 일)

1. 녹음을 기기 안에서 풀어 16 kHz 한 채널로 바꾸고, 낮은 웅웅거림(70 Hz 아래)을 걸러 냅니다.
2. 말이 끊긴 쉼(조용한 상태가 가장 길게 이어지는 곳)에서 구간을 나눕니다. 낱말 중간에서 자르지 않으므로 경계에서 글자가 깨지지 않습니다.
3. 소리가 작은 구간은 조금 키우고(최대 6배), 큰 소리는 부드럽게 눌러 찢어지지 않게 합니다.
4. 소리가 없는 구간은 보내지 않습니다(엉뚱한 글이 만들어지는 것을 막음).
5. **단어 힌트**(사람 이름·전문용어·약어)를 함께 보냅니다. Gemini는 `customVocabulary`, OpenAI는 `keywords[]`로 받습니다.
6. 언어 힌트(한국어, 영어 섞임)를 보냅니다. OpenAI에는 녹음 설명과 바로 앞 구간의 끝부분도 문맥으로 보냅니다.
7. 구간마다 Ogg Opus(32 kbps, 1시간에 약 14 MB)로 압축해 보냅니다. 고급 설정에서 무손실 WAV로 바꿀 수 있습니다.

## 쓰는 법

1. 휴대폰 크롬(또는 삼성 인터넷)으로 위 주소를 열고, 메뉴에서 **홈 화면에 추가 / 앱 설치**를 고릅니다.
2. **설정 열기**에서 엔진을 고르고 API 키를 넣습니다.
   - Gemini: <https://aistudio.google.com/apikey> → Create API key
   - OpenAI: <https://platform.openai.com/api-keys> (결제·충전 필요)
3. **녹음 파일 선택**(갤럭시: 내 파일 → 내장 저장공간 → Recordings → Voice Recorder) 또는 녹음 앱에서 **공유 → 음성→TXT**.
4. **변환 시작** → 끝나면 **TXT 저장**(Android: 내 파일 → 다운로드) / 공유 / 복사.

## 비용 (2026년 12월 기준)

| 엔진 | 1분 | 1시간 |
|---|---|---|
| Gemini 3.5 Transcribe 무료 등급 | 0원 | 0원 (사용량 제한) |
| Gemini 3.5 Transcribe 유료 등급 | 약 0.005달러 | 약 0.3달러 |
| OpenAI gpt-transcribe | 0.0045달러 | 약 0.27달러 |

## 개인정보

- 녹음은 고른 음성인식 회사로만 보냅니다. 받아 적은 글과 설정(API 키 포함)은 이 기기의 브라우저 저장소에만 저장합니다.
- Gemini **무료 등급**에서는 보낸 내용이 Google 제품 개선에 쓰일 수 있습니다. 결제를 연결한 유료 등급에서는 쓰이지 않습니다.
- OpenAI는 API 데이터를 학습에 쓰지 않으며, `/v1/audio/transcriptions` 요청은 보관하지 않는다고 안내합니다.
- 화면의 보안 정책(CSP)이 Google·OpenAI 음성인식 주소 말고는 통신하지 못하게 막습니다.
- 상담·검사처럼 민감한 녹음은 당사자 동의와 기관 규정을 먼저 확인하세요.

## 파일 구성

| 파일 | 하는 일 |
|---|---|
| `index.html`, `app.css`, `app.js` | 화면과 작업 흐름(구간 나누기·보내기·다시 시도·지난 결과) |
| `audio.js` | 소리 처리: m4a/mp3/aac/wav 해독(WebCodecs), 16 kHz 변환, 쉼 찾기, Ogg Opus·WAV 담기 |
| `stt.js` | Gemini·OpenAI 연결, 오류 해석, 기다렸다 다시 보내기, 형식 거절 시 대체 방법 |
| `sw.js` | 서비스 워커(앱 파일 보관, Android 공유 받기). `tools/build.py`가 만듭니다 |
| `manifest.webmanifest`, `icons/` | 홈 화면 설치 정보와 아이콘 |
| `tools/build.py` | 파일을 고친 뒤 실행해 `sw.js`의 파일 목록·해시와 빌드 번호를 새로 만듭니다(`--icons`면 아이콘도) |

외부 라이브러리를 쓰지 않습니다.
