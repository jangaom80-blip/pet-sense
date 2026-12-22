# PET-SENSE | 반려동물 멀티모달 행동·사투리 코치

강아지·고양이의 **5초 영상(5프레임) + 오디오 + Web Audio 피치 실측 + 40종 수의행동학 룰북 + 개체 전용 사투리(IndexedDB)**를 결합한 모바일 웹(PWA) 서비스입니다.

- 라이브(GitHub Pages): https://jangaom80-blip.github.io/pet-sense/
- AI 프록시(Cloudflare Worker): https://pet-sense-api.aom100.workers.dev
- 저장소: https://github.com/jangaom80-blip/pet-sense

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
| Worker 연결 성공 (`/api/health` → `ok: true`, `hasGeminiKey: true`) | 실전 40종 AI 분석 |
| Worker 미배포·연결 실패·한도 초과 | 앱이 멈추지 않고 **로컬 데모 결과**로 안전 폴백 + 상태 표시줄 안내 |
| Worker 주소 미설정 | 로컬 데모 모드 |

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
- 응답은 `RESPONSE_SCHEMA`(JSON)로 강제하고, 필수 11개 키가 빠지면 실패로 간주해 다음 모델로 넘어갑니다.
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
   `{"ok":true, "rulesCount":40, "hasGeminiKey":true, "models":{"standard":"gemini-3.5-flash-lite", ...}}`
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
| GET | `/api/health` (또는 `/`) | `{ ok, service, rulesCount, hasGeminiKey, hasKvRateLimit, models }` |
| POST | `/api/analyze` | `{ petType, mode, contextTag, sourceType, dialectContext, audioMetrics, frames[], audio }` → 11개 필수 키 JSON + `_meta.model` |
| OPTIONS | * | CORS preflight (204) |

## 로컬 미리보기

```bash
python3 -m http.server 8000
# http://localhost:8000/index.html
```

## 룰북 무결성

`worker/worker.js`의 `MASTER_RULES`는 **강아지 20종(dog_01~dog_20) + 고양이 20종(cat_01~cat_20) = 40종**이며, 각 항목은 `id, sp, pri, cat, mis, vis, ac, ctx, act` 9개 필드를 모두 가집니다.

## 주의

- 결과는 AI 행동 관찰 추정치이며 수의학적 진단이 아닙니다.
- GitHub Pages는 Public 저장소의 `main` 브랜치 `/` 경로에서 배포됩니다.
