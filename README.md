# PET-SENSE v4 | 동물 언어 사람말 통역기

강아지·고양이의 **사진 한 장 · 5초 정밀 스캔(소리+표정) · 앨범(사진/영상/소리)**을 **동물행동학·긍정강화 훈련사·수의학 자료 기반 40종 룰북 + Web Audio 음향 지문**으로 읽고, 아이가 보호자에게 말하듯 **1인칭 사람말 통역(`humanTranslation`)**으로 돌려주는 모바일 웹(PWA)입니다.

- 라이브(GitHub Pages): https://jangaom80-blip.github.io/pet-sense/
- AI 프록시(Cloudflare Worker): https://pet-sense-api.aom100.workers.dev　(`2027-01-02-interpreter-v4`, schema v4)
- 저장소: https://github.com/jangaom80-blip/pet-sense

## v4 핵심 (2027-01-02)

- **더 단순한 첫 화면**: 상단 슬림 바(아이 pill `이름 · 기준선 n/3` · 보관함 📋 · 설정 ⚙) + 큰 `📷 사진 찍어 바로 통역` 하나 + 컴팩트 2칸(`🎙️ 5초 정밀 스캔` · `🎞️ 앨범에서 불러오기`) + 한 줄 상황 칩(기본 `자동`).
- **AcousticTracker**: Web Audio 실측 평균/최저/최고 피치, 회귀 기울기로 억양(`rising/falling/modulated/flat/silent`), 스펙트럼 중심, 거칠기 점수(ZCR+중심), VAD 발성 횟수, **개체 기준선 대비 피치 편차 %**.
- **SmartKeyframeCollector**: 5초 스캔 동안 라플라시안 선명도 + 움직임 변화량 + 노출 보정으로 점수화, 5개 시간 버킷별 **최고 1장만 메모리에 유지**(초안의 30장 base64 보관 메모리 문제 해결). 페이로드 상한 < 1.45MB.
- **IndexedDB 기준선·사투리 학습(`PetSenseDB`)**: 기록 저장, 평온·확인 3회 이상이면 평소 음정 기준선 활성, `✓ 정확해요` / `✎ 다른 뜻이에요`(빠른 태그·직접 입력)로 개인 사투리 규칙 학습 → 다음 요청의 `dialectContext`에 주입. 오프라인 대기열 자동 재전송.
- **보관함**: 기준선 요약 · 수의사 제출용 **7일 인쇄 리포트(`@media print`)** · 기록 목록(**누르면 그 결과를 다시 열어요**) · 소통 도구(클리커·호출멜로디·눈키스).
- **결과 시트**: 위는 단순하게(triage 배지 · 기준선 편차 · 말투 3탭 · 말풍선 · `🔊 음성으로 듣기`) → 3단 가이드 → 원탭 피드백 → 접히는 `상세 근거 보기 ↓`(교차모달 경고 · 감정 게이지 · 5부위 · 키프레임 · 음향 지문 · 전문가 근거) → `9:16 공유 카드`(v4) · `다시 찍기`.

## 폴더 구조

```text
pet-sense/
├── index.html          # 모바일 웹앱 본체 (GitHub Pages 바로 배포 가능)
├── manifest.json       # PWA 홈 화면 설치 매니페스트
├── sw.js               # 서비스 워커 (상대경로, /api/ 캐시 제외)
├── icon.svg            # 앱 아이콘
├── .gitignore
├── README.md
└── worker/
    ├── worker.js       # 40종 룰북 완전 내장 Cloudflare Worker 프록시
    └── wrangler.toml   # Wrangler CLI 배포 설정
```

## 동작 모드

| 상태 | 동작 |
|---|---|
| Worker 연결 성공 (`/api/health` → `ok: true`, `hasGeminiKey: true`) | 실전 40종 AI 사람말 통역 |
| Worker 미배포·연결 실패·한도 초과 | 앱이 멈추지 않고 **로컬 데모 통역**으로 안전 폴백 + 상태 표시줄 안내 |
| Worker 주소 미설정 | 로컬 데모 모드 |

## 입력 방법 (3가지)

1. **📷 사진 찍어 바로 통역** — `<input type="file" accept="image/*" capture="environment">`로 폰 기본 카메라 직결. `getUserMedia` 권한이 필요 없어 인앱 브라우저·웹뷰에서도 오류 없이 바로 촬영→통역됩니다.
2. **🎙️ 5초 정밀 스캔** — 카메라+마이크로 5초간 Web Audio 음향 지문과 스마트 키프레임(최고 5장)을 모아 통역. `⏹ 지금 멈추고 통역`으로 즉시 종료 가능. `getUserMedia`가 권한/웹뷰 제한으로 막히면 영어 원문 오류 대신 한국어 안내(인앱 브라우저/권한 제한 상태 → 📷 사진 촬영 버튼 · Safari에서 열기)를 띄웁니다.
3. **🎞️ 앨범에서 불러오기** — 사진 · 영상(5프레임+오디오) · 오디오 파일(16kHz WAV 변환 + 피치/발성 실측 + 파형 이미지)로 통역합니다.

## 응답 필드

기존 11개 키(`status, primaryState, confidence, painAlertLevel, vocalCode, matchedPatternId, dialectApplied, dialectReason, indicators, actionGuide, disclaimer`)를 **그대로 유지(하위호환)**하고, v2에서 3개, v3에서 6개를 추가했습니다.

| 필드 | 설명 |
|---|---|
| `humanTranslation` | 반려동물이 보호자에게 직접 말하는 1인칭 한국어 통역 (예: “주인아, 지금 문 앞 소리 신경 쓰여서 잠깐 귀 세웠어! …”) |
| `emotionTag` | 한눈에 보는 감정·의도 요약 (예: `경계·확인 요청`, `반가움·놀이 요청`) |
| `expertBasis` | 동물행동학·훈련사·수의학 관점에서 왜 이렇게 통역했는지 1~2문장 근거 |

### v3 확장 필드 (`2026-12-30-interpreter-v3`)

| 필드 | 설명 |
|---|---|
| `toneVariants` | `{ cute, savage, vet }` — 귀여운 반말 / 시크한 댕냥체 / 수의사 브리핑 3가지 말투 (추가 API 호출 0회 즉시 전환) |
| `moodScores` | `{ happiness, excitement, anxiety, discomfort }` 0~100 정수 — 4대 감정 에너지 게이지 |
| `bodyParts` | 길이 5 배열 `[귀, 눈·동공, 입·수염, 꼬리, 자세]`, 각 `{ part, state, signal: good\|neutral\|caution\|alert }` (안 보이면 "직접 확인 필요") |
| `doList` | 지금 해 주면 좋은 행동 2~3개 |
| `dontList` | 절대 하면 안 되는 행동 2개 |
| `vetRedFlags` | 병원 진료를 권장하는 동반 증상 1~2개 |

모델이 v3 필드를 누락·오타로 반환해도 Worker의 `normalizeV3Fields()`가 v2 필드로부터 안전하게 채웁니다.

### v4 확장 필드 (`2027-01-02-interpreter-v4`, schemaVersion 4)

| 필드 | 설명 |
|---|---|
| `triage` | `safe` \| `caution` \| `vet` 3단 최종 판정. `painAlertLevel`·음향 지표(거칠기↑+기준선 −20%↓)·교차모달 충돌로 서버에서 **보수 상향 보정** |
| `shortLabel` | 4~14자 핵심 라벨 (예: `밥 달리는 울음`, `불편·통증 의심`) |
| `crossModalConflict` | 시각(움직임·키프레임)과 음향(피치·거칠기) 해석이 충돌할 때의 1문장 경고 (없으면 `null`) |
| `confidence` | 시각·음향 일치도, 크로스모달 모호성, 기준선 학습 성숙도로 보정된 확신도(15~96) |

**v4 요청 필드** (모두 선택, 없으면 v3 방식으로 자동 폴백): `audioMetrics`(avgPitchHz·min/max·pitchSlope·contourType·spectralCentroidHz·roughnessScore·peakRmsDb·vocalizationCount·vocalizationRatePerSec·vadActiveRatio·baselinePitchDeltaPct), `legacyMetrics`(medianPitchHz·maxDb·burstCount·avgBurstSec), `v2Meta`(selectedFromFrames·selectedKeyframes·avgSharpness·motionEnergy·petProfile{name,species,ageYears,env,breed}·baselineSummary), `dialectContext`(개체·나이·외동/다묘·기준선·학습 사투리).
Worker는 이 값들을 프롬프트에 그대로 주입하고, `normalizeAudioMetrics()` · `normalizeV4Fields()`로 누락·낙관 판정을 안전하게 보정합니다(예: 움직임 에너지 ≥35 + 거칠기 ≥58 → 단순 놀이 대신 최소 caution + 교차모달 경고).
**v3 프론트 요청(14키만 포함)도 그대로 동작**하며 응답에는 항상 v4 필드가 함께 채워집니다.

통역 근거 자료: Turid Rugaas 카밍 시그널, Feline Grimace Scale, CSU Canine Acute Pain Scale·AAHA, AVSAB·force-free 긍정강화 훈련, ISFM/AAFP 고양이 환경 가이드, 수의학 감별 원칙.

`index.html`의 `DEFAULT_WORKER_URL`은 `https://pet-sense-api.aom100.workers.dev`로 미리 연결되어 있습니다. 설정(⚙) 모달에서 주소를 바꾸면 `localStorage("ps_worker_url")` 값이 우선 적용되며, `?api=https://...` 쿼리로도 덮어쓸 수 있습니다.

## Gemini 모델 최신화 (2026-12 기준)

신규 Gemini API 키에서는 `gemini-2.5-flash` / `gemini-2.5-flash-lite`가 **404 ("no longer available to new users")**를 반환합니다.
그래서 Worker는 다음 순서로 모델을 호출하고, 실패(404/400/429/5xx/타임아웃)하면 자동으로 다음 모델로 폴백합니다.

```text
1. MODEL_STANDARD (기본 gemini-3.5-flash-lite)  ※ 정밀 모드는 MODEL_DEEP → MODEL_STANDARD
2. MODEL_FALLBACK_MODELS (wrangler.toml: gemini-3.1-flash-lite, gemini-flash-lite-latest, gemini-3.5-flash)
3. 내장 DEFAULT_MODELS: gemini-3.5-flash-lite → gemini-3.1-flash-lite → gemini-flash-lite-latest
   → gemini-3.5-flash → gemini-2.5-flash-lite → gemini-2.5-flash (최대 6개)
```

- API 키는 URL 쿼리(`?key=`)가 아니라 `x-goog-api-key` 헤더로만 전송하며 응답·오류 메시지에 포함하지 않습니다.
- 응답은 `RESPONSE_SCHEMA`(JSON)로 강제하고, 필수 14개 키(기존 11 + `humanTranslation`, `emotionTag`, `expertBasis`)가 빠지면 실패로 간주해 다음 모델로 넘어갑니다.
- 실제 응답의 `_meta.model`에 성공한 모델명이 기록됩니다.

## Cloudflare Worker 배포 (대시보드에서 5분)

1. Cloudflare 대시보드 → **Workers & Pages → Create → Create Worker**
2. 이름: **`pet-sense-api`** → Deploy (주소: `https://pet-sense-api.aom100.workers.dev`)
3. **Edit code** → `downloads/pet-sense-worker.js` (또는 `worker/worker.js`) 내용 전체를 붙여넣고 **Deploy**
4. **Settings → Variables and Secrets → Add**
   - Type **Secret**, 이름 **`GEMINI_API_KEY`**, 값: Google AI Studio Gemini API 키 (필수)
   - (선택, Type Text) `ALLOWED_ORIGINS` = `https://jangaom80-blip.github.io` — 미설정 시 `*` (모든 출처 허용)
   - (선택, Type Text) `MODEL_STANDARD` = `gemini-3.5-flash-lite` (미설정 시 이 값이 기본)
   - (선택, Type Text) `MODEL_DEEP` = `gemini-3.5-flash-lite`
   - (선택, Type Text) `MODEL_FALLBACK_MODELS` = `gemini-3.1-flash-lite,gemini-flash-lite-latest,gemini-3.5-flash`
   - (선택, Type Text) `DAILY_LIMIT` = `30` — 일일 한도를 쓰려면 KV 네임스페이스(`RATE_LIMIT_KV`) 바인딩 필요
5. 확인: 브라우저에서 `https://pet-sense-api.aom100.workers.dev/api/health` →
   `{"ok":true, "rulesCount":40, "hasGeminiKey":true, "interpreter":"animal-to-human", "schemaVersion":4, "rulebookVersion":"2027-01-02-interpreter-v4", "v4Keys":[...], ...}`
   ※ REST API로 재배포할 때는 `keep_bindings`로 기존 `GEMINI_API_KEY` 시크릿을 반드시 보존합니다.
6. 앱(⚙ 설정) → **⚡ Worker 연결 및 API 키 상태 테스트**로 정상 연결 확인

### Wrangler CLI로 배포하는 경우

```bash
cd worker
wrangler secret put GEMINI_API_KEY
wrangler deploy
```

## Worker API

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/health` (또는 `/`) | `{ ok, service, rulesCount, rulebookVersion, hasGeminiKey, hasKvRateLimit, interpreter, schemaVersion, resultKeys, translationKeys, v3Keys, v4Keys, expertSources, models }` |
| POST | `/api/analyze` | `{ petType, petName?, mode, contextTag, sourceType, dialectContext, audioMetrics, legacyMetrics?, v2Meta?, frames[], audio }` → 20개 필수 키 JSON + v4 `triage·shortLabel·crossModalConflict` + `_meta.{model, remainingToday, rulebookVersion, schemaVersion}` |
| OPTIONS | * | CORS preflight (204) |

## 로컬 미리보기

```bash
python3 -m http.server 8000
# http://localhost:8000/index.html
```

## 룰북 무결성

`worker/worker.js`의 `MASTER_RULES`는 **강아지 20종(dog_01~dog_20) + 고양이 20종(cat_01~cat_20) = 40종**이며, 각 항목은 `id, sp, pri, cat, mis, vis, ac, ctx, act` 9개 필드를 모두 가집니다. 각 룰의 전문가 근거는 `RULE_BASIS`(40종)에 별도로 정리되어 프롬프트의 `근거:`로 주입됩니다.

## 주의

- 결과는 AI 행동 관찰 추정치이며 수의학적 진단이 아닙니다.
- GitHub Pages는 Public 저장소의 `main` 브랜치 `/` 경로에서 배포됩니다.
