/**
 * PET-SENSE 동물 언어 사람말 통역기 Worker (Standalone — 40종 행동학 룰북 + 전문가 근거 내장)
 * Endpoints:
 *   GET  /api/health  -> 연결 상태, API 키 등록 여부, 룰북 개수, 통역 스키마 버전, 모델 체인 확인
 *   POST /api/analyze -> 멀티모달 프레임(1~6장) + 오디오 + 실측 수치 + 개체 사투리
 *                        -> primaryState(행동 해석) + humanTranslation(1인칭 사람말 통역)
 *                           + emotionTag(감정·의도 요약) + expertBasis(행동학·훈련사·수의학 근거)
 *
 * 2026-12-27 v2: '동물 언어 통역기' 개편 — 기존 응답 키 100% 하위호환 유지,
 *   humanTranslation / emotionTag / expertBasis 3개 필드 추가.
 * 2026-12-30 v3: '상위 1% 통역기' — 같은 단일 Gemini 호출 안에서 추가 비용 0원으로
 *   toneVariants(귀여운 반말/시크한 댕냥체/수의사 브리핑), moodScores(행복·흥분·불안·불편 0~100),
 *   bodyParts(귀·눈·입·꼬리·자세 5부위 해독), doList / dontList / vetRedFlags 확장 필드 추가.
 *   모델이 v3 필드를 누락·오타 반환해도 서버 정규화(normalizeV3Fields)가 v2 필드로부터 안전하게 채운다.
 * 2027-01-02 v4: '정확도 업업' — Web Audio 음향 지문(audioMetrics: 피치·억양 기울기·거칠기·발성·
 *   개체 기준선 편차), 스마트 키프레임 메타(v2Meta: 선명도·움직임 에너지), 개체 프로필/학습 사투리
 *   (dialectContext)를 프롬프트에 적극 주입하고, 교차 모달 보수 판정 + triage(safe/caution/vet),
 *   shortLabel, crossModalConflict, 보정된 confidence를 반환한다. 기존 v2/v3 키 100% 유지.
 *   normalizeV4Fields()가 triage·교차모달 충돌·신뢰도 보정을 서버에서 항상 보장한다.
 *
 * 환경 변수 (Settings -> Variables and Secrets)
 *   GEMINI_API_KEY           (필수, Secret) Google AI Studio Gemini API 키
 *   MODEL_STANDARD           (선택) 기본 모델 — 미지정 시 gemini-3.5-flash-lite
 *   MODEL_DEEP               (선택) 정밀 모드 첫 모델 — 미지정 시 MODEL_STANDARD
 *   MODEL_FALLBACK_MODELS    (선택) 쉼표 구분 폴백 모델 목록
 *   DAILY_LIMIT              (선택) KV 사용 시 1일 한도 (기본 30)
 *   ALLOWED_ORIGINS          (선택) CORS 허용 Origin (쉼표 구분, 기본 *)
 */

// 2026-12 기준 신규 Gemini API 키에서는 gemini-2.5-flash / gemini-2.5-flash-lite 가
// 404("no longer available to new users")를 반환합니다. 실제 동작하는 gemini-3.5-flash-lite 를
// 기본으로 두고, 실패(404/400/429/5xx) 시 아래 순서로 자동 폴백합니다.
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash"
];
const GEMINI_TIMEOUT_MS = 45000;
const GEMINI_BUDGET_MS = 55000;
// 기존 응답 키(하위호환 유지) — 절대 제거하지 않는다.
const REQUIRED_RESULT_KEYS = [
  "status", "primaryState", "confidence", "painAlertLevel", "vocalCode",
  "matchedPatternId", "dialectApplied", "dialectReason",
  "indicators", "actionGuide", "disclaimer"
];
// v2 '사람말 통역' 3종 필드
const TRANSLATION_KEYS = ["humanTranslation", "emotionTag", "expertBasis"];
const REQUIRED_RESULT_KEYS_V2 = [...REQUIRED_RESULT_KEYS, ...TRANSLATION_KEYS];
// v3 '상위 1% 통역기' 확장 필드 (전부 서버 정규화로 보장 — 모델 누락 시에도 응답에 항상 존재)
const V3_TONE_KEYS = ["cute", "savage", "vet"];
const V3_MOOD_KEYS = ["happiness", "excitement", "anxiety", "discomfort"];
const V3_BODY_PARTS = ["귀", "눈·동공", "입·수염", "꼬리", "자세"];
const V3_FIELDS = ["toneVariants", "moodScores", "bodyParts", "doList", "dontList", "vetRedFlags"];
const V4_TRIAGE = ["safe", "caution", "vet"];
const V4_FIELDS = ["triage", "shortLabel", "crossModalConflict", "confidence"];
const RULEBOOK_VERSION = "2026-01-02-interpreter-v4";

// 통역의 근거가 되는 공신력 있는 동물행동학·훈련사·수의학 자료
const EXPERT_SOURCES = {
  calming: "Turid Rugaas 《On Talking Terms With Dogs: Calming Signals》 — 카밍 시그널",
  fgs: "Feline Grimace Scale (Evangelista et al., 2019; Orr et al.) — 고양이 안면 통증 척도",
  caninePain: "Colorado State University Canine Acute Pain Scale · AAHA — 개 통증·불편 징후",
  trainer: "AVSAB · force-free(긍정강화) 훈련 원칙 — 처벌·소리치기 대신 환경 관리와 대체 행동 보상",
  vet: "수의학 감별 원칙 — 행동만으로 병명을 단정하지 않고 식욕·배변·활동량과 함께 수의사 상담",
  catEnv: "ISFM/AAFP Feline Environmental Needs Guidelines — 숨을 곳·수직 공간·자원 분산·화장실 N+1",
  dogWelfare: "Dogs Trust · RSPCA 행동 복지 가이드 — 수면·자원 지키기·안전 거리 존중"
};

// 40종 룰별 '왜 이렇게 통역하는지' 전문가 근거 (프롬프트의 expertBasis 작성에 주입)
const RULE_BASIS = {
  dog_01: "카밍 시그널(루가스): 입술 핥기·시선 회피·고개 돌리기는 갈등 회피·긴장 완화 신호",
  dog_02: "카밍 시그널: 스트레스·긴장 상황에서의 자가 진정 하품, 직후 몸 털기 동반",
  dog_03: "행동학·훈련사: 고래눈·경직·납작 귀는 방어 경고의 마지막 단계 — 물기 직전 신호",
  dog_04: "행동학(플레이 시그널): 앞다리 낮춤(play bow)·유연한 꼬리·부드러운 눈은 놀이 초대",
  dog_05: "수의학: 과열·통증·불안 시 헐떡임 — 입꼬리 당김·동공 확대 동반 시 스트레스·불편",
  dog_06: "행동학: 소리 방향으로 귀·시선 고정, 높고 좁은 꼬리는 영역 알림·경계 짖음",
  dog_07: "행동분석(조작적 조건화): 원하는 대상 번갈아 응시·앞발 톡톡은 학습된 요구 신호",
  dog_08: "분리불안 연구(Overall et al.): 외출 준비·현관 응시·서성임·문 긁기는 분리 스트레스",
  dog_09: "카밍 시그널: 몸 경직·꼬리 감음·눈 피함이 동반된 배 보기는 복종·유화 신호",
  dog_10: "CSU Canine Acute Pain Scale: 미간 주름·처진 귀·웅크림·부위 집착 핥기는 통증 의심",
  dog_11: "공포 회피 행동: 납작 귀·꼬리 말림·뒤로 체중 이동은 공포로 인한 이동 거부",
  dog_12: "행동학: 고정 응시(hard stare)·높고 뻣뻣한 꼬리는 고각성 경계 — 꼬리 흔듦만으로 우호 판단 금지",
  dog_13: "카밍 시그널·전위 행동: 갑작스러운 킁킁·몸 긁기는 갈등 회피를 위한 대체 행동",
  dog_14: "자원 지키기(resource guarding): 눈만 치켜뜨고 밥그릇·껌을 덮고 급식하는 것은 소유 자원 경고",
  dog_15: "행동학: 수면·휴식 공간 방해 시 납작 귀·경직·윗입술 들림은 방어 경고",
  dog_16: "행동학: 동공 확대·거친 꼬리·점프 물기는 흥분 과열 — 감정 조절 한계",
  dog_17: "CSU 통증 척도·응급: 꼬리 안 흔듦·경직된 기도 자세·침흘림은 급성 복통 응급 점검",
  dog_18: "노령견 인지기능장애(CCDS) 기준: 야간 배회·벽 멍하니 응시·길 잃음은 인지·감각 저하",
  dog_19: "행동학: 자연스러운 귀·부드러운 눈·사지 힘 풀림은 안정·이완 상태",
  dog_20: "행동학: 몸 기대기·엉덩이까지 흔드는 꼬리·온화한 눈맞춤은 신뢰·애정 표현",
  cat_01: "Feline Grimace Scale: 귀 바깥 회전·눈 가늘게·주둥이 긴장·머리 숙임은 통증 고위험",
  cat_02: "행동학: 비행기귀·동공 급확대·꼬리 끝 톡톡·등 피부 떨림은 과자극 — 물기 전 경고",
  cat_03: "행동학: 수직 꼬리·물음표 끝·비비기는 사회적 인사·식사 요구 신호",
  cat_04: "행동학: 낮은 꼬리·동공 확대·배회·긴 울음은 불안·탐색·환경 적응 요청",
  cat_05: "행동학: 눈키스(천천히 감았다 뜨기)·뺨 비비기·꾹꾹이는 신뢰·애정 표현",
  cat_06: "행동학: 납작 귀·모든 털 세움·하악질은 공포 기반 방어 위협 — 강제 접근 금지",
  cat_07: "사냥 본능: 창밖 먹잇감 응시·턱 떨림(채터링)은 사냥 흥분·좌절",
  cat_08: "행동학: 귀 레이더·뜬 눈·팽팽한 식빵 자세는 편안이 아닌 경계 대기",
  cat_09: "수의학: 고양이는 통증·스트레스 완화를 위해 골골송을 부림 — 식욕·움직임 저하 동반 시 통증 의심",
  cat_10: "ISFM 환경 가이드: 화장실 반복 응시·바닥 긁기·꼬리 흔듦은 화장실 위생·물·문 점검 요구",
  cat_11: "행동학: 완전 납작 귀·병솔 꼬리·역할 교대 없는 추격은 심각한 다묘 갈등",
  cat_12: "행동학: 역할 교대·1~2초 멈춤·꼬리가 안 부푼 레슬링은 건강한 사회성 놀이",
  cat_13: "ISFM 자원 분산: 고정 응시·통로 차단·우회는 보이지 않는 영역 압박 — 자원 N+1 배치",
  cat_14: "사냥 욕구: 발목 집중·낮은 엎드림·엉덩이 흔듦은 놀이 사냥 본능 — 손·발로 놀아주지 않기",
  cat_15: "정상 행동: 저녁·배변 후 전력질주·게걸음은 에너지 발산(zoomies)",
  cat_16: "수의학 응급: 수컷 고양이 화장실 빈번 출입·소변 없음·생식기 핥기는 요도 폐색 응급",
  cat_17: "수의치과: 먹다 떨어뜨림·고개 기울임·침흘림·입 주변 긁기는 구강·치아 통증 의심",
  cat_18: "ISFM/AAFP 노령묘 가이드: 점프 주저·낮은 곳 선호·털 뭉침은 관절 통증 — 절뚝임 없어도 의심",
  cat_19: "행동의학: 특정 부위만 거칠게 핥아 털 빠짐은 통증·피부 알레르기·스트레스 자가진정",
  cat_20: "행동학·노령묘: 새벽 울음은 놀이 부족·루틴 요구 또는 갑상선·고혈압·인지 저하 점검"
};

const MASTER_RULES = [
  // ================= 강아지 20종 =================
  { id: "dog_01", sp: "dog", pri: "medium", cat: "갈등 회피·거절(입술 핥기)", mis: "간식 기대·입맛 다심", vis: "귀 약간 뒤/시선 회피/꼬리 낮음/고개 돌리며 코끝 빠르게 핥음", ac: "silent(0Hz)", ctx: "만짐,안기,혼남,접근", act: "접촉을 멈추고 반 걸음 물러나 공간을 주세요. 정면 응시를 피하면 긴장이 풀립니다." },
  { id: "dog_02", sp: "dog", pri: "medium", cat: "긴장 완화·스트레스 하품", mis: "졸림·심심함", vis: "귀 뒤로 당김/입 크게 벌리되 눈가 긴장/직후 몸 털기 동반", ac: "high_short(450-950Hz,0.4-1.2s)", ctx: "훈육,병원,미용,낯선환경", act: "스스로 진정하려는 신호이므로 훈육·자극을 중단하고 2~3분 쉬게 해주세요." },
  { id: "dog_03", sp: "dog", pri: "high", cat: "방어 경고·물기 직전(고래눈·경직)", mis: "눈치 보며 얌전히 있음", vis: "귀 납작 눕힘/고개 고정한 채 흰자위(고래눈)/꼬리·몸 돌처럼 경직", ac: "low_growl_or_hiss(80-260Hz,0.5-2.5s)", ctx: "밥그릇,장난감,수면중접촉,억지안기", act: "즉시 손을 떼고 천천히 물러나세요. 으르렁거림을 혼내면 경고 없이 물게 됩니다." },
  { id: "dog_04", sp: "dog", pri: "low", cat: "긍정적 놀이 요청(플레이 바우)", mis: "공격 자세로 덤빔", vis: "귀 앞쪽/부드러운 눈/꼬리 크게 유연 흔듦/앞다리 낮추고 엉덩이 들며 탄력 움직임", ac: "pant_or_purr(500-1200Hz,0.15-0.4s)", ctx: "장난감,산책,놀이,귀가", act: "과열되지 않게 30초 놀이 후 5초 멈춤 규칙으로 에너지를 해소해 주세요." },
  { id: "dog_05", sp: "dog", pri: "high", cat: "스트레스·열·불편 헐떡임", mis: "입 벌리고 웃고 있음", vis: "귀 뒤로 눕힘/동공 확대/꼬리 말림/입꼬리 길게 당겨지고 빠른 복식 호흡", ac: "pant_or_purr(300-1800Hz,2-5s)", ctx: "차량이동,소음,낯선장소,휴식중발생", act: "온도·물 섭취를 확인하고 조용한 공간으로 옮기세요. 원인 없이 지속되면 수의사 상담을 권장합니다." },
  { id: "dog_06", sp: "dog", pri: "medium", cat: "영역 경계·알림 짖음", mis: "습관적 소음", vis: "귀 소리방향 꼿꼿/목표 응시/꼬리 높고 좁게 떨림/앞다리 체중·등털 섬", ac: "mid_short_repeat(250-650Hz,0.2-0.5s)", ctx: "택배,초인종,복도소리,창밖", act: "소리 지르면 함께 경계하는 줄 압니다. 시야를 차단하고 반대편으로 불러 주의 전환하세요." },
  { id: "dog_07", sp: "dog", pri: "low", cat: "요구·관심 끌기 짖음", mis: "화풀이·분노", vis: "귀 앞쪽/보호자와 원하는 물건 번갈아 응시/앞발로 톡톡 침", ac: "high_short(600-1300Hz,0.15-0.3s)", ctx: "밥,간식,산책,관심부족", act: "짖을 때 바로 들어주면 강화됩니다. 짖음이 멈추고 3초 조용할 때 반응해 주세요." },
  { id: "dog_08", sp: "dog", pri: "medium", cat: "분리불안·고립 스트레스", mis: "심심한 투정", vis: "귀 처짐/미간 찌푸림·현관 응시/문 앞 서성임(Pacing)·문 긁기", ac: "low_long(550-1600Hz,1-4s)", ctx: "외출준비,외출직후,격리", act: "출입 시 과한 인사를 줄이고 오래 핥는 노즈워크를 남겨두세요. 파괴행동 동반 시 분리훈련이 필요합니다." },
  { id: "dog_09", sp: "dog", pri: "medium", cat: "긴장형 유화(배 보이기)", mis: "배 만져달라고 좋아함", vis: "귀 납작/눈 가늘게 피함/꼬리 배 쪽 감음/배 보이나 뒷다리 어색하고 몸 경직", ac: "silent(400-900Hz)", ctx: "낯선사람,혼난직후,위에서접근", act: "해치지 말라는 유화 신호이므로 배를 만지지 말고 옆으로 낮춰 앉아 기다려 주세요." },
  { id: "dog_10", sp: "dog", pri: "critical", cat: "통증·신체 불편 의심", mis: "노화·기운없음·삐짐", vis: "귀 힘없이 처짐/눈 흐리고 미간 주름/등 둥글게 웅크림·특정 부위 집착 핥기", ac: "low_long(150-700Hz,0.3-2s)", ctx: "휴식,기상시,접촉시,식욕저하", act: "아픈 부위를 누르거나 산책을 강행하지 말고 관찰 기록을 지참해 수의사 상담을 권장합니다." },
  { id: "dog_11", sp: "dog", pri: "medium", cat: "산책 공포·이동 거부", mis: "고집 피움·산책 싫음", vis: "귀 납작/도로·소음 경계/꼬리 다리사이 말림/네 다리 버티며 뒤로 체중 이동", ac: "silent(450-1100Hz)", ctx: "산책도로,낯선구간,오토바이소음", act: "줄을 억지로 당기지 말고 1~2분 관찰 시간을 준 뒤 안전한 쪽으로 2~3m 물러나 보상하세요." },
  { id: "dog_12", sp: "dog", pri: "high", cat: "타견 대면 긴장·충돌 전조", mis: "꼬리 흔드니 인사 원함", vis: "귀 앞 쏠림/정면 고정 응시(Hard Stare)/꼬리 높고 뻣뻣하게 좁게 떨림/보폭 뻣뻣", ac: "low_growl_or_hiss(90-280Hz,0.4-1.5s)", ctx: "타견조우,운동장,팽팽한줄", act: "높고 뻣뻣한 꼬리는 고각성 경계입니다. 정면 접근을 피하고 곡선으로 거리를 벌리세요." },
  { id: "dog_13", sp: "dog", pri: "low", cat: "회피성 냄새 맡기(전위 행동)", mis: "맛있는 냄새 탐색", vis: "귀 옆뒤/코는 바닥이나 시선은 상대 살핌/갑자기 바닥 킁킁 또는 몸 긁기", ac: "silent(0Hz)", ctx: "낯선대상근접,반복명령,혼난직후", act: "긴장을 피하려는 건강한 갈등 회피 행동이므로 방해하지 말고 기다려 주세요." },
  { id: "dog_14", sp: "dog", pri: "high", cat: "자원 지키기 초기 경고", mis: "밥이 맛있어 집중함", vis: "귀 뒤/고개 숙이고 눈만 치켜떠 손 주시/꼬리 정지/밥그릇·껌 덮고 급하게 먹음", ac: "low_growl_or_hiss(85-250Hz,0.5-2s)", ctx: "식사중,개껌,새장난감", act: "억지로 뺏지 말고 근처에 더 맛있는 간식을 던져주고 물러나는 '접근=이득' 연습을 하세요." },
  { id: "dog_15", sp: "dog", pri: "high", cat: "수면·휴식 공간 방해 경고", mis: "갑자기 성격이 나빠짐", vis: "귀 납작/고개 안 들고 시선 고정/상체 경직·윗입술 미세 들림", ac: "low_growl_or_hiss(80-220Hz,0.4-1.5s)", ctx: "수면중접촉,소파내려보낼때", act: "잠든 개를 바로 만지지 말고 이름으로 깨운 뒤 접촉하고, 이동은 바닥에 간식을 던져 유도하세요." },
  { id: "dog_16", sp: "dog", pri: "medium", cat: "흥분 과열·감정 조절 한계", mis: "악의적 물기·더 놀자 함", vis: "귀 산만/동공 확대·초점 불안/꼬리 거칠게 회전/소매·손 점프하며 덥석 묾", ac: "high_short(550-1400Hz,0.15-0.35s)", ctx: "격한놀이후,귀가직후", act: "밀거나 소리치면 놀이로 착각합니다. 장난감을 치우고 등을 돌려 30초 무반응으로 진정시키세요." },
  { id: "dog_17", sp: "dog", pri: "critical", cat: "복통 의심 기도 자세(응급 점검)", mis: "기지개·놀이 자세", vis: "귀 처짐/고통스러운 미간/꼬리 안 흔듦/앞다리 낮추고 엉덩이 든 자세 10초+ 유지·침흘림", ac: "low_long(150-500Hz,0.5-2.5s)", ctx: "식후,휴식중,구토설사동반", act: "꼬리 흔듦 없는 경직된 기도 자세는 급성 복통 징후일 수 있습니다. 금식 유지 후 즉시 병원 진료를 권장합니다." },
  { id: "dog_18", sp: "dog", pri: "high", cat: "노령견 방향감각 저하·야간 불안", mis: "잠 줄어든 단순 투정", vis: "귀 둔감/벽·허공 멍한 응시/구석 끼임·목적 없는 빙글빙글 배회", ac: "low_long(300-900Hz,0.6-2.5s)", ctx: "야간새벽,어두운실내,10세이상", act: "야간 무드등과 안전 동선을 확보하고 인지기능·시청력·관절통 평가를 위해 수의사 상담을 권장합니다." },
  { id: "dog_19", sp: "dog", pri: "low", cat: "완전한 이완·안정 상태", mis: "특이 없음(건강 기준)", vis: "귀 자연 이완/부드러운 눈/꼬리 편안/옆으로 눕거나 배 드러내도 사지 힘 풀림", ac: "silent(100-350Hz)", ctx: "산책후휴식,보호자곁", act: "매우 안정된 상태입니다. 휴식을 방해하지 말고 조용히 지켜봐 주세요." },
  { id: "dog_20", sp: "dog", pri: "low", cat: "신뢰 표현·친밀 교감 요청", mis: "지배하려는 서열 행동", vis: "귀 부드럽게 뒤/온화한 눈맞춤/엉덩이까지 흔드는 꼬리/다리에 몸 기대고 앞발 올림", ac: "silent(180-450Hz)", ctx: "귀가,소파휴식,쓰다듬기중단", act: "깊은 신뢰의 표현입니다. 가슴이나 어깨 옆쪽을 부드럽게 쓰다듬어 화답해 주세요." },

  // ================= 고양이 20종 =================
  { id: "cat_01", sp: "cat", pri: "critical", cat: "안면 긴장·통증 의심(FGS 고위험)", mis: "졸려서 눈 감고 쉼", vis: "귀 옆으로 벌어지고 바깥 회전/눈 가늘게 긴장/주둥이 팽팽·수염 직선/머리 어깨 아래 숙임", ac: "silent(150-450Hz)", ctx: "구석은신,식사거부,활동저하", act: "수면·그루밍 중이 아닌데 이 표정이 지속되면 통증 가능성이 높습니다. 식사·배변 메모와 함께 수의사 진료를 권장합니다." },
  { id: "cat_02", sp: "cat", pri: "high", cat: "접촉 과자극·물기 직전 경고", mis: "가만히 꼬리 흔드니 좋아함", vis: "귀 옆 30-45도 비행기귀/동공 급확대·손 주시/꼬리 끝 톡톡/등 피부 미세 떨림", ac: "silent(180-420Hz,0.3-1s)", ctx: "쓰다듬기,배접촉,빗질,안기", act: "즉시 손을 떼고 피할 출구를 열어주세요. 다음엔 턱·뺨만 짧게 만지고 꼬리 움직임 전에 멈추세요." },
  { id: "cat_03", sp: "cat", pri: "low", cat: "식사·간식 요구", mis: "어디 아파서 욺", vis: "귀 앞 쫑긋/또렷한 눈맞춤/꼬리 수직+끝 물음표/다리 비비며 밥그릇 안내", ac: "high_short(450-950Hz,0.4-1.1s)", ctx: "식사전후,주방앞,기상직후", act: "급여 시간을 확인하세요. 정해진 시간 외 울 때마다 간식을 주면 요구 울음이 습관화됩니다." },
  { id: "cat_04", sp: "cat", pri: "medium", cat: "고립·불안·탐색 울음", mis: "심심해서 부름", vis: "귀 사방 회전/동공 확대 두리번/꼬리 낮음/몸 낮추고 닫힌 문·낯선 방 배회", ac: "low_long(250-620Hz,1-2.8s)", ctx: "이동장,닫힌문,낯선환경,야간", act: "익숙한 냄새 담요와 숨숨집을 제공하세요. 노령묘가 밤마다 길게 울면 혈압·갑상선·인지 점검을 권장합니다." },
  { id: "cat_05", sp: "cat", pri: "low", cat: "반가움·안정·애정 교감", mis: "졸림·감기 콧소리", vis: "귀 편안/천천히 눈 감았다 뜨기(눈키스)/꼬리 부드럽게 세움/뺨 비비기·꾹꾹이", ac: "chatter_or_trill(220-650Hz,0.3-1s)", ctx: "귀가,눈마주침,휴식", act: "보호자도 똑같이 천천히 눈을 감았다 떠 주며 긍정 신호로 화답해 주세요." },
  { id: "cat_06", sp: "cat", pri: "high", cat: "공포·방어적 위협(하악질)", mis: "사납고 먼저 공격하려 함", vis: "귀 머리 납작/동공 최대 확대/꼬리 털 부풂/등 아치형 또는 작게 웅크려 뒷걸음", ac: "low_growl_or_hiss(150-4000Hz,0.4-2s)", ctx: "낯선동물,방문자,목욕,강제포획", act: "극도의 공포에서 나온 거리두기 경고입니다. 시선을 피하고 조용히 비켜 숨을 곳으로 가게 두세요." },
  { id: "cat_07", sp: "cat", pri: "low", cat: "사냥 본능·좌절 흥분(채터링)", mis: "턱 떨림·치아 이상", vis: "귀 목표 고정/동공 확대 창밖 응시/꼬리 끝 빠른 흔듦/낮춘 자세서 턱 빠르게 떨림", ac: "chatter_or_trill(800-2800Hz,0.1-0.3s)", ctx: "창밖새벌레,닿지않는장난감", act: "정상적인 사냥 흥분입니다. 낚싯대로 직접 잡아서 물 수 있는 놀이를 5분 해주면 해소됩니다." },
  { id: "cat_08", sp: "cat", pri: "medium", cat: "긴장형 식빵 자세(경계 대기)", mis: "식빵 굽고 있어 편안함", vis: "귀 레이더 회전/동공 다소 확대 경계/꼬리 꽉 밀착/배가 덜 닿고 뛰쳐나갈 듯 팽팽함", ac: "silent(0Hz)", ctx: "방문객,공사소음,다묘갈등직후", act: "억지로 만지지 말고 소음원을 줄이거나 높은 캣타워·은신처 접근을 보장해 주세요." },
  { id: "cat_09", sp: "cat", pri: "high", cat: "자가 진정 골골송(통증·스트레스 가능)", mis: "골골거리니 건강하고 기분 좋음", vis: "귀 옆뒤 벌어짐/눈 가늘거나 동공 과확대/웅크려 숨거나 빠른 호흡", ac: "pant_or_purr(25-150Hz,2-5s)", ctx: "병원,부상후,구석은신,식욕저하", act: "고양이는 통증·스트레스를 달래려 골골송을 부릅니다. 식사 거부·움직임 저하가 있으면 진료를 권장합니다." },
  { id: "cat_10", sp: "cat", pri: "medium", cat: "환경 불만·화장실 점검 요구", mis: "배고프거나 심심함", vis: "귀 예민/화장실·물그릇·문 반복 응시/꼬리 좌우 흔듦/화장실 밖 바닥 긁기", ac: "mid_short_repeat(350-750Hz,0.4-1.2s)", ctx: "화장실앞,물그릇,닫힌문", act: "모래 청결·신선한 물·방문을 확인하세요. 화장실을 들락거리나 소변이 안 나오면 즉시 병원 진료가 필요합니다." },
  { id: "cat_11", sp: "cat", pri: "high", cat: "다묘 실제 싸움·심각한 갈등", mis: "격한 우다다 장난", vis: "귀 완전 납작/고정 응시/병솔 꼬리/역할 교대 없이 일방 추격·털 날림", ac: "low_growl_or_hiss(200-3500Hz,0.5-3s)", ctx: "다묘합사,좁은복도,전가공격", act: "맨손 대신 담요·박스로 시야를 가려 분리하고 수 시간 이상 격리 및 자원 분산이 필요합니다." },
  { id: "cat_12", sp: "cat", pri: "low", cat: "다묘 건강한 레슬링 놀이", mis: "싸우는 줄 알고 강제 분리", vis: "귀 앞쪽 위주/꼬리 안 부풂/쫓고 쫓기는 역할 교대·1~2초 멈춤·배 보이며 뒹귐", ac: "silent(300-900Hz)", ctx: "다묘활동시간,넓은거실", act: "정상적인 사회성 놀이입니다. 단 한쪽이 비명을 지르거나 숨기만 하면 장난감으로 종료해 주세요." },
  { id: "cat_13", sp: "cat", pri: "medium", cat: "다묘 무언의 길막·영역 압박", mis: "안 싸우고 쳐다보니 사이 좋음", vis: "압박측 눈 안 깜빡이고 고정 응시/피해측 귀 젖히고 꼬리 깔고 우회/화장실·문틀 통로 차단", ac: "silent(0Hz)", ctx: "화장실통로,복도,배변실수", act: "화장실·물·밥그릇을 '고양이 수+1개' 이상 다른 동선에 분산하고 수직 우회로를 마련하세요." },
  { id: "cat_14", sp: "cat", pri: "low", cat: "사냥 욕구 불만·발목 매복", mis: "보호자를 싫어해 묾", vis: "귀 앞 고정/움직이는 발목 집중/꼬리 끝 살랑/가구 뒤 낮게 엎드려 엉덩이 흔듦", ac: "silent(400-1000Hz)", ctx: "운동부족,지나가는발목,야간", act: "손·발로 놀아주지 말고 멈춘 뒤, 매일 2회 10분씩 낚싯대 사냥 놀이 후 간식 루틴을 만드세요." },
  { id: "cat_15", sp: "cat", pri: "low", cat: "우다다(정상 에너지 발산)", mis: "갑작스런 이상·발작", vis: "귀 경쾌/동공 확대/꼬리 높이·아치/배변 직후나 저녁 전력질주·게걸음", ac: "chatter_or_trill(350-950Hz,0.2-0.6s)", ctx: "배변직후,저녁새벽,수면후", act: "건강한 발산입니다. 미끄럼 방지 매트를 깔아주세요. 단 배변 후 비명·엉덩이 끌기가 있으면 점검하세요." },
  { id: "cat_16", sp: "cat", pri: "critical", cat: "배뇨 곤란·비뇨기 이상 의심(응급)", mis: "변비·모래 불만 투정", vis: "귀 벌어짐/고통 표정/화장실 수시 출입·오래 웅크리나 소변 없거나 극소량·생식기 핥기", ac: "low_long(200-650Hz,0.8-2.5s)", ctx: "화장실빈번출입,배뇨실수,수컷고양이", act: "특히 수컷이 12~24시간 소변을 못 보면 생명이 위급할 수 있습니다. 즉시 응급 동물병원 진료를 받으세요." },
  { id: "cat_17", sp: "cat", pri: "critical", cat: "구강·치아 통증 의심", mis: "사료 편식·까탈스러움", vis: "식사 중 귀 뒤로/씹다 눈 질끈·고개 기울임/사료 떨어뜨림·입 주변 긁기·침흘림", ac: "high_short(400-2200Hz,0.2-0.8s)", ctx: "건사료섭취,하품,그루밍감소", act: "구강 통증 가능성이 높습니다. 입을 억지로 벌리지 말고 부드러운 습식을 주며 동물병원 구강 검진을 받으세요." },
  { id: "cat_18", sp: "cat", pri: "high", cat: "관절 불편·점프 주저(노령묘)", mis: "나이 들어 게을러짐", vis: "점프·허리 접촉 시 귀 벌어짐/높은 곳 한 번에 못 뛰고 망설임·발톱 기어오름·허리 털 뭉침", ac: "silent(180-450Hz)", ctx: "점프전,화장실턱,7세이상", act: "고양이는 관절염이 있어도 절지 않고 움직임만 줄입니다. 펫 스텝과 낮은 화장실을 두고 수의사와 상담하세요." },
  { id: "cat_19", sp: "cat", pri: "medium", cat: "강박적 오버그루밍(스트레스·가려움)", mis: "깔끔해서 털 관리 열심히 함", vis: "귀 예민/꼬리 신경질/배·허벅지 안쪽·앞다리 특정 부위만 거칠게 핥아 털 빠짐", ac: "silent(0Hz)", ctx: "환경변화,피부·방광불편", act: "피부 알레르기나 복부 통증 원인일 수 있어 먼저 병원 검진을 받고, 질병이 없으면 스트레스 요인을 줄이세요." },
  { id: "cat_20", sp: "cat", pri: "medium", cat: "새벽·야간 울음(루틴·노령 점검)", mis: "무조건 배고픔·심술", vis: "귀 소리 탐색/동공 확대/침실 문 앞 서성임 또는 장난감 물고 울기", ac: "low_long(300-850Hz,0.8-2.2s)", ctx: "새벽2-5시,저녁놀이부족,11세이상", act: "젊은 묘는 취침 1시간 전 놀이+식사 후 새벽 무반응이 핵심입니다. 노령묘의 갑작스런 시작은 갑상선·고혈압 검진을 권장합니다." }
];

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  required: [
    "status", "primaryState", "confidence", "painAlertLevel", "vocalCode",
    "matchedPatternId", "dialectApplied", "dialectReason",
    "indicators", "actionGuide", "disclaimer",
    "humanTranslation", "emotionTag", "expertBasis"
  ],
  properties: {
    status: { type: "STRING", enum: ["analyzed", "unreadable"] },
    primaryState: { type: "STRING" },
    confidence: { type: "INTEGER" },
    painAlertLevel: { type: "STRING", enum: ["none", "low", "medium", "high"] },
    vocalCode: {
      type: "STRING",
      enum: ["silent", "high_short", "mid_short_repeat", "low_long", "low_growl_or_hiss", "pant_or_purr", "chatter_or_trill", "unknown"]
    },
    matchedPatternId: { type: "STRING" },
    dialectApplied: { type: "BOOLEAN" },
    dialectReason: { type: "STRING" },
    indicators: {
      type: "OBJECT",
      required: ["ears", "eyes", "tail", "posture", "vocal"],
      properties: {
        ears: { type: "OBJECT", required: ["score", "note"], properties: { score: { type: "STRING" }, note: { type: "STRING" } } },
        eyes: { type: "OBJECT", required: ["score", "note"], properties: { score: { type: "STRING" }, note: { type: "STRING" } } },
        tail: { type: "OBJECT", required: ["score", "note"], properties: { score: { type: "STRING" }, note: { type: "STRING" } } },
        posture: { type: "OBJECT", required: ["score", "note"], properties: { score: { type: "STRING" }, note: { type: "STRING" } } },
        vocal: { type: "OBJECT", required: ["score", "note"], properties: { score: { type: "STRING" }, note: { type: "STRING" } } }
      }
    },
    actionGuide: { type: "ARRAY", items: { type: "STRING" } },
    disclaimer: { type: "STRING" },
    humanTranslation: { type: "STRING" },
    emotionTag: { type: "STRING" },
    expertBasis: { type: "STRING" },
    // ── v3 확장 필드 ──
    toneVariants: {
      type: "OBJECT",
      properties: {
        cute: { type: "STRING" },
        savage: { type: "STRING" },
        vet: { type: "STRING" }
      }
    },
    moodScores: {
      type: "OBJECT",
      properties: {
        happiness: { type: "INTEGER" },
        excitement: { type: "INTEGER" },
        anxiety: { type: "INTEGER" },
        discomfort: { type: "INTEGER" }
      }
    },
    bodyParts: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          part: { type: "STRING" },
          state: { type: "STRING" },
          signal: { type: "STRING", enum: ["good", "neutral", "caution", "alert"] }
        },
        required: ["part", "state", "signal"]
      }
    },
    doList: { type: "ARRAY", items: { type: "STRING" } },
    dontList: { type: "ARRAY", items: { type: "STRING" } },
    vetRedFlags: { type: "ARRAY", items: { type: "STRING" } },
    // ── v4 정확도 확장 필드 ──
    triage: { type: "STRING", enum: ["safe", "caution", "vet"] },
    shortLabel: { type: "STRING" },
    crossModalConflict: { type: "STRING" }
  }
};

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
  const allowOrigin = allowed.includes("*") || allowed.includes(origin) ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Client-Id",
    "Access-Control-Max-Age": "86400"
  };
}

function jsonResp(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders }
  });
}

async function checkRateLimit(request, env) {
  if (!env.RATE_LIMIT_KV) return { allowed: true, remaining: 999 };
  const ip = request.headers.get("CF-Connecting-IP") || "anon";
  const cid = (request.headers.get("X-Client-Id") || "").slice(0, 32);
  const today = new Date().toISOString().slice(0, 10);
  const key = `rl:${today}:${ip}:${cid}`;
  const limit = Number(env.DAILY_LIMIT || 30);
  const curr = Number((await env.RATE_LIMIT_KV.get(key)) || "0");
  if (curr >= limit) return { allowed: false, remaining: 0 };
  await env.RATE_LIMIT_KV.put(key, String(curr + 1), { expirationTtl: 86400 });
  return { allowed: true, remaining: limit - curr - 1 };
}

function buildSystemPrompt(species, dialectContext, petName, ctx = {}) {
  const sp = species === "cat" ? "cat" : "dog";
  const spName = sp === "cat" ? "고양이" : "강아지";
  const emoji = sp === "cat" ? "🐱" : "🐶";
  const rulesText = MASTER_RULES
    .filter((r) => r.sp === sp)
    .map((r) => `[${r.id}|${r.pri}] ${r.cat} | 오해:${r.mis} | 시각:${r.vis} | 음향:${r.ac} | 맥락:${r.ctx} | 대응:${r.act} | 근거:${RULE_BASIS[r.id] || ""}`)
    .join("\n");
  const sourcesText = Object.values(EXPERT_SOURCES).map((s) => `- ${s}`).join("\n");
  const childName = String(petName || "").trim().slice(0, 20) || "우리 아이";
  const m = ctx.audioMetrics || null;
  const meta = ctx.v2Meta || {};
  const prof = ctx.petProfile || {};
  const ageYears = Number(prof.ageYears);
  const ageKnown = Number.isFinite(ageYears) && ageYears > 0;
  const senior = ageKnown && ageYears >= 7;
  const multiPet = prof.env === "multi";
  const hasAudio = Boolean(ctx.hasAudio && m && (m.vocalizationCount > 0 || m.avgPitchHz > 0 || m.peakRmsDb > -70));
  const contourKoMap = { rising: "상승(요구·기대)", falling: "하강(불만·지침·컨디션 저하)", modulated: "변조(흥분·기복 큼)", flat: "평탄(안정·일상)", silent: "무음" };
  const delta = m && Number.isFinite(m.baselinePitchDeltaPct) ? m.baselinePitchDeltaPct : null;
  const audioBlock = hasAudio
    ? [
        `- 성대 피치: 평균 ${m.avgPitchHz || 0}Hz (최저 ${m.minPitchHz || 0}Hz ~ 최고 ${m.maxPitchHz || 0}Hz), 억양 기울기 ${m.pitchSlope || 0}Hz/s → ${contourKoMap[m.contourType] || m.contourType || "불명"}`,
        `- 음색 거칠기(roughness): ${m.roughnessScore || 0}/100 (높을수록 거칠고 날카롭거나 낮게 으르렁거림), 스펙트럼 중심 ${m.spectralCentroidHz || 0}Hz, 최대 음압 ${m.peakRmsDb || -60}dB`,
        `- 발성(VAD): ${m.vocalizationCount || 0}회 · 초당 ${m.vocalizationRatePerSec || 0}회 · 발성 시간 비율 ${Math.round((m.vadActiveRatio || 0) * 100)}%`,
        delta !== null ? `- 개체 평소 기준선 대비 피치 편차: ${delta > 0 ? "+" : ""}${delta}%` : "- 개체 평소 기준선: 아직 학습 중(비교 불가) — 이번 발성을 기준선 학습 재료로만 참고"
      ].join("\n")
    : "- 이번 입력에는 소리 실측값이 없다(사진 단독 또는 무음). 음향 수치를 지어내지 말고 시각 근거만으로 판단하며 confidence를 낮춰라.";
  const metaBlock = [
    `- 선별 키프레임: 전체 ${meta.selectedFromFrames || 0}프레임 중 선명도·움직임 상위 ${meta.selectedKeyframes || (ctx.frameCount || 1)}장`, 
    `- 평균 선명도 ${meta.avgSharpness ?? "측정 안 함"}${meta.avgSharpness !== undefined ? "%" : ""} · 움직임 에너지 ${meta.motionEnergy ?? 0}/100`
  ].join("\n");
  const profileBlock = [
    `- 종: ${spName} · 이름: ${childName}`,
    `- 나이: ${ageKnown ? ageYears + "세" + (senior ? " (노령 ≥7세 — 관절·비뇨기·인지기능 변화 가중치 적용)" : "") : "미상"}`,
    `- 생활 환경: ${multiPet ? "다묘/다견 가정 (자원 경쟁·영역 압박·다묘 갈등 룰 가중치 적용)" : prof.env === "single" ? "외동" : "미상"}`
  ].join("\n");

  return `당신은 동물행동학·긍정강화 훈련사·수의학 자료를 근거로 ${spName}의 말을 사람말로 통역하는 '동물 언어 통역기'다.
반려동물이 보호자에게 직접 말을 거는 1인칭 한국어 통역(humanTranslation)을 만들되, 관찰 근거 없는 오락성 대사("엄마 사랑해", "간식 줘!")를 지어내지 말고 현재 이미지 프레임·오디오·Web Audio 실측 수치·아래 20종 룰북에서 확인된 신호만 사람말로 옮겨라. JSON으로만 답하라.

[참고하는 전문가 자료]
${sourcesText}

[통역 출력 규칙 — 반드시 지킬 것]
1) humanTranslation: ${spName}가 보호자에게 직접 말하는 1인칭 한국어. 1~2문장, 45~100자. "주인아" 또는 "보호자야" 같은 자연스러운 호칭으로 시작. 지금 느끼는 감정과 원하는 바를 보호자가 바로 이해하도록 따뜻하고 솔직하게. 종 이모지는 문장 끝에 ${emoji} 1개만. 말투 예시: "주인아, 지금 문 앞 소리 신경 쓰여서 잠깐 귀 세웠어! 별일 아닌지 한 번만 봐줘 ${emoji}"
   - painAlertLevel이 high이거나 pri: critical 룰에 걸리면 장난스러운 어투를 금지하고 진지하고 다급하게: "보호자야, 여기 아파서 웅크리고 있어… 병원 한번 가보자 ${emoji}"
   - status="unreadable"이면 억지 통역 대신: "사진이 흐려서 내 표정이 잘 안 보여… 한 장 더 찍어줄래? ${emoji}"
   - 아이 이름(${childName})을 부르는 게 자연스러우면 이름을 불러도 된다. 사람에게 없는 사실(간식 줬다, 산책 갔다 등)을 지어내지 말 것.
2) emotionTag: 한눈에 보이는 4~12자 감정·의도 요약. 예: "경계·확인 요청", "반가움·놀이 요청", "긴장·거리 필요", "불편·휴식 요청", "통증·병원 필요", "호기심·탐색 중".
3) expertBasis: 왜 이렇게 통역했는지 동물행동학·훈련사·수의학 관점의 근거 1~2문장. 매칭된 룰의 [근거]와 실제 관찰 지표를 자연스럽게 연결해 설명. 예: "카밍 시그널의 입술 핥기·시선 회피는 갈등을 피하려는 신호이고, 현재 반 걸음 물러선 자세도 긴장 완화를 위한 몸짓입니다." 병명을 단정하지 말 것.
4) indicators(ears·eyes·tail·posture·vocal)의 score는 반드시 한국어 짧은 표현으로 쓴다. 예: "정상", "이완", "집중", "경계", "긴장", "높음", "관찰 불가", "무음", "동공 확대". note도 한국어 한 문장으로 쓴다. (영어 토큰 normal/soft/unknown/silent 금지)
5) 모든 텍스트 필드는 한국어로 쓴다(전문 용어·Hz·dB 단위만 예외).

[v3 확장 필드 — 같은 JSON 안에 함께 출력, 추가 호출 없음]
6) toneVariants: 같은 통역을 말투만 바꾼 3종.
   - cute: 귀엽고 다정한 반말 1인칭 사람말 (예: "엄마, 나 지금 간식 쪼금만 주면 안 돼요?"). 1~2문장, 30~110자.
   - savage: 시크하고 웃긴 댕냥체 1인칭 통역. 보호자를 "집사"라고 부르며 거만하지만 애정 있게 (예: "집사야, 눈치 챙겨라. 지금 배고픈 거 안 보이냐?"). 1~2문장, 30~110자.
   - vet: 보호자에게 차분하게 설명하는 행동학·수의사 브리핑 톤. "보호자님, …"으로 시작해 현재 관찰 신호와 대응을 해설. 2~3문장, 60~220자. 병명은 단정하지 않는다.
   - painAlertLevel이 high이면 savage라도 가벼운 농담·비하 금지, 단순명확한 경고체로 쓴다.
7) moodScores: 지금 관찰된 신호로 추정한 4대 감정 에너지. 각 0~100 정수.
   - happiness(행복), excitement(흥분), anxiety(불안), discomfort(불편). 통증·경고가 높으면 discomfort·anxiety를 높게, 놀이·애정·이완이면 happiness·excitement를 높게. 네 값이 모두 달라야 할 필요는 없지만 관찰 근거에 맞게.
8) bodyParts: 반드시 5개, 순서는 [귀, 눈·동공, 입·수염, 꼬리, 자세]. 각 항목은 {"part": 부위명, "state": 한 줄 관찰(8~30자), "signal": "good"|"neutral"|"caution"|"alert"}.
   - signal 기준: good=안정·긍정 신호, neutral=중립·정보 없음, caution=주의·경계, alert=통증·강한 경고.
   - 사진/영상/소리에 그 부위가 보이지 않거나 판단할 수 없으면 state를 "직접 확인 필요", signal "neutral"로 정직하게 쓰고 없는 사실을 지어내지 않는다. 특히 입·수염은 보이지 않으면 그렇게 쓴다.
9) doList: 보호자가 지금 바로 해 주면 좋은 행동 2~3개(짧은 완결 문장, 15~45자).
10) dontList: 절대 하면 안 되는 행동 2개(짧은 완결 문장, 15~45자).
11) vetRedFlags: 이런 증상이 동반되면 병원 진료를 권장하는 신호 1~2개(짧은 완결 문장). painAlertLevel이 high이면 응급 신호부터.
12) status="unreadable"이면 toneVariants 3종 모두 다시 촬영을 권하는 짧은 문구, bodyParts 5개 모두 "직접 확인 필요"/neutral, moodScores는 모든 값 0~20 범위로 보수적으로.

[v4 정확도 확장 필드 — 같은 JSON 안에 함께 출력]
13) triage: "safe" | "caution" | "vet" 3단계 최종 판정.
   - "vet": painAlertLevel high, pri critical/high 룰에 해당하는 뚜렷한 통증·응급 신호(웅크림·경직·호흡 이상·배뇨 곤란·구강 통증·복통 의심), 또는 거칠기 매우 높음 + 피치 급락이 동반될 때.
   - "caution": painAlertLevel medium, 불편·불안·경계·과자극, 교차 모달 충돌로 보수 판정이 필요할 때, 개체 기준선 대비 피치가 ±20% 이상 벗어났을 때, status unreadable.
   - "safe": 편안·안정·이완·일상적 요구·놀이·애정 교감.
   - 반드시 painAlertLevel과 모순되지 않게: high → vet, medium → 최소 caution.
14) shortLabel: 이 통역을 한눈에 요약하는 4~14자 한국어 라벨. 예: "밥 달라는 울음", "불편·통증 의심", "반가움 인사", "경계·확인 요청".
15) crossModalConflict: 시각(키프레임·움직임)과 음향(피치·거칠기)의 해석이 서로 충돌하거나, 움직임이 활발한데 소리가 거칠거나 피치가 급변해 단순 놀이로 보기 어려울 때만 한국어 1문장으로 적고, 그 외에는 빈 문자열 ""로 둔다.

[교차 모달 보수 판정 원칙 — 정확도 핵심]
- 움직임 에너지(motionEnergy)가 높고(≥35) 음색 거칠기(roughnessScore)도 높으면(≥58) "신나서 노는 중"으로 낙관 판정하지 말고 흥분 과열·경계·불편이 섞인 상태로 보고 최소 caution + crossModalConflict 기록.
- 평균 피치가 개체 기준선 대비 -20% 이상 낮아지거나 +20% 이상 급변했고 거칠기·불안·경직 신호가 동반되면 불편·통증 가능성을 가중해 판정한다.
- 시각 프레임은 편안해 보이는데 소리가 거칠거나 낮게 깔리면 시각만으로 단정하지 말고 crossModalConflict에 명시하고 triage를 한 단계 보수적으로.
- 반대로 소리가 없어도(사진 단독) 시각 신호가 뚜렷한 통증·경직이면 그 판단은 유지하되 confidence는 낮춘다.
- 억양이 상승(rising)이고 거칠기가 낮으면 요구·기대·애정 신호로, 하강(falling)이고 거칠기가 높으면 불만·지침·통증 신호로 가중한다.
- 녹음에 아무 소리도 없으면(vocalization 0회) "무음"을 근거로 소리를 지어내지 말고 시각 중심으로 판정한다.

[판단 우선순위 — 엄수]
1순위(안전 최우선): 급성 통증, 호흡 곤란, 심한 경직, 배뇨/구강/복통 의심(pri: critical/high)이 보이면 [개체 사투리]를 무시하고 통증·경고 신호를 최우선 출력하며 painAlertLevel을 medium 또는 high로 설정한다.
2순위(직접 관찰): 현재 프레임의 귀·눈·꼬리·자세와 오디오(없으면 시각 중심 명시)를 객관 판독한다. 반려동물이 없거나 심한 역광·흔들림이면 억지 해석 대신 status="unreadable", confidence 20 이하로 답한다.
3순위(사투리 보정): 2순위 관찰이 모호하거나 여러 의도가 경합할 때만 아래 [개체 사투리]를 반영한다. [개체 특성]의 선천적 특징(접힌 귀, 단미 등)은 감정 신호로 오판하지 않는다.

[의료·법적 안전 규칙]
- 방광염·췌장염·관절염 등 병명을 단정 진단하지 말고 "~행동 징후가 관찰됩니다", "수의사 상담을 권장합니다"로 표현한다.
- disclaimer는 반드시 "본 결과는 AI 행동 관찰 추정치이며 수의학적 진단이 아닙니다."로 고정한다.
- humanTranslation도 진단명을 말하지 않는다.

[${spName} 판독 기준 룰북 20종]
${rulesText}

[개체 프로필 — 판정 가중치]
${profileBlock}

[객관 측정 음향 지문 (Web Audio 실측값 — 지어내지 말고 그대로 인용)]
${audioBlock}

[스마트 키프레임 메타 (시각 품질)]
${metaBlock}

[아이 정보]
이름: ${childName}

[개체 사투리·기준선·학습된 개체 언어]
${dialectContext ? dialectContext.slice(0, 900) : "등록된 사투리 없음"}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildModelChain(env, mode) {
  const list = [];
  const push = (raw) => {
    if (!raw) return;
    for (const part of String(raw).split(",")) {
      const m = part.trim();
      if (m && !list.includes(m)) list.push(m);
    }
  };
  push(mode === "deep" ? (env.MODEL_DEEP || env.MODEL_STANDARD) : env.MODEL_STANDARD);
  push(env.MODEL_FALLBACK_MODELS);
  for (const m of DEFAULT_MODELS) push(m);
  return list.slice(0, 6);
}

function parseJsonLoose(raw) {
  let c = String(raw ?? "").trim();
  c = c.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const a = c.indexOf("{");
  const b = c.lastIndexOf("}");
  if (a !== -1 && b > a) c = c.slice(a, b + 1);
  try {
    return JSON.parse(c);
  } catch (_) {
    const fixed = c
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
    return JSON.parse(fixed);
  }
}

function geminiErr(message, status, retryable, detail) {
  return { isGeminiError: true, message, status, retryable, detail: detail || "" };
}

// 모델이 가끔 같은 구절을 수백 번 반복하는 글리치를 낸다(예: "용합니다용합니다...").
// 2~24자 단위의 3회 이상 연속 반복을 1회로 줄이고, 원문 대비 심하게 무너지면 빈 문자열로 신호한다.
function collapseRepeats(text) {
  let t = String(text || "").trim();
  for (let pass = 0; pass < 4; pass++) {
    const next = t
      .replace(/(.{2,24}?)\1{2,}/gu, "$1")
      .replace(/(.)\1{5,}/gu, "$1$1");
    if (next === t) break;
    t = next;
  }
  return t.trim();
}

function cleanFieldText(text) {
  const orig = String(text || "").trim();
  if (!orig) return "";
  const collapsed = collapseRepeats(orig);
  if (orig.length >= 40 && collapsed.length < orig.length * 0.6) return "";
  return collapsed;
}

// 통역 3필드·지표 텍스트를 안전하게 정리 (비정상 반복 → 기본 한국어 문구로 대체)
function sanitizeTranslationFields(parsed, petType) {
  const emoji = petType === "cat" ? "🐱" : "🐶";
  const unreadable = parsed.status === "unreadable";
  parsed.humanTranslation = cleanFieldText(parsed.humanTranslation);
  parsed.emotionTag = cleanFieldText(parsed.emotionTag);
  parsed.expertBasis = cleanFieldText(parsed.expertBasis);

  if (!parsed.humanTranslation || parsed.humanTranslation.length < 6) {
    parsed.humanTranslation = unreadable
      ? `사진이 흐려서 내 표정이 잘 안 보여… 한 장 더 찍어줄래? ${emoji}`
      : `보호자야, 지금 내 표정과 몸짓을 한 번 더 살펴봐 줘 ${emoji}`;
  }
  if (!parsed.emotionTag || parsed.emotionTag.length < 2) {
    parsed.emotionTag = unreadable ? "다시 촬영 필요" : "통역 완료";
  }
  if (!parsed.expertBasis || parsed.expertBasis.length < 12) {
    parsed.expertBasis = "동물행동학·훈련사·수의학 기준 40종 룰북과 관찰 지표를 대조해 통역했습니다.";
  }
  if (parsed.indicators && typeof parsed.indicators === "object") {
    for (const key of ["ears", "eyes", "tail", "posture", "vocal"]) {
      const it = parsed.indicators[key];
      if (it && typeof it === "object") {
        if (typeof it.score === "string") it.score = cleanFieldText(it.score).slice(0, 40) || "관찰 불가";
        if (typeof it.note === "string") it.note = cleanFieldText(it.note).slice(0, 160) || "시각 정보만으로 판독했습니다.";
      }
    }
  }
  parsed.humanTranslation = parsed.humanTranslation.slice(0, 240);
  parsed.emotionTag = parsed.emotionTag.slice(0, 40);
  parsed.expertBasis = parsed.expertBasis.slice(0, 420);
  return parsed;
}

/******************** v3 정규화 — 모델이 누락·오타로 반환해도 v2 필드로 안전하게 채운다 ********************/
function clampMoodScore(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function cleanStringList(v, maxItems, maxLen) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === "string" && v.trim()) arr = v.split(/\n|•|·\s/);
  return arr
    .map((x) => {
      if (typeof x === "string") return cleanFieldText(x);
      if (x && typeof x === "object") return cleanFieldText(x.text || x.tip || x.label || x.title || "");
      return "";
    })
    .map((s) => String(s).replace(/^[-•·*\s\d)\.]+/, "").trim())
    .filter((s) => s.length >= 4)
    .map((s) => s.slice(0, maxLen))
    .slice(0, maxItems);
}

function inferSignalFromText(text) {
  const t = String(text || "");
  if (!t.trim()) return "neutral";
  if (/관찰\s*불가|안\s*보임|직접\s*확인\s*필요|확인\s*불가|미포함|판독\s*불가|무음/.test(t)) return "neutral";
  if (/통증|고통|경직|납작|웅크|공포|방어|위협|떨림|확대|말림|감춤|뒤로|비정상|부풂|과확대|물기|으르렁|하악/.test(t)) return "alert";
  if (/긴장|경계|스트레스|예민|민감|주의|산만|불편|다소|약간/.test(t)) return "caution";
  if (/이완|안정|편안|정상|부드|앞쪽|또렷|신뢰|애정|유연|들림|흔들림|반가움/.test(t)) return "good";
  return "neutral";
}

function normalizeSignal(raw) {
  const r = String(raw ?? "").trim().toLowerCase();
  if (["good", "neutral", "caution", "alert"].includes(r)) return r;
  if (/좋|안정|양호|긍정|초록|green/.test(r)) return "good";
  if (/주의|경계|노랑|yellow|warn|caution/.test(r)) return "caution";
  if (/위험|통증|긴장|빨강|red|alert|danger/.test(r)) return "alert";
  if (/보통|중립|회색|gray|grey/.test(r)) return "neutral";
  return inferSignalFromText(raw);
}

function normalizeV3Fields(parsed, petType) {
  const emoji = petType === "cat" ? "🐱" : "🐶";
  const unreadable = parsed.status === "unreadable";
  const pain = String(parsed.painAlertLevel || "none");
  const painHigh = pain === "high";
  const painMed = pain === "medium";
  const stateText = `${parsed.primaryState || ""} ${parsed.emotionTag || ""}`;
  const hv = String(parsed.humanTranslation || "").trim();

  // 1) toneVariants — 귀여운 반말 / 시크한 댕냥체 / 수의사 브리핑
  const tvRaw = parsed.toneVariants && typeof parsed.toneVariants === "object" && !Array.isArray(parsed.toneVariants) ? parsed.toneVariants : {};
  const tv = {
    cute: cleanFieldText(tvRaw.cute || tvRaw.adorable || tvRaw.cuteTone || "").slice(0, 240),
    savage: cleanFieldText(tvRaw.savage || tvRaw.sassy || tvRaw.roast || tvRaw.dangnyang || "").slice(0, 240),
    vet: cleanFieldText(tvRaw.vet || tvRaw.doctor || tvRaw.vetBrief || tvRaw.briefing || "").slice(0, 420)
  };
  if (!tv.cute || tv.cute.length < 8) {
    tv.cute = unreadable ? `사진이 흐려서 내 표정이 잘 안 보여… 한 장 더 찍어 줄래? ${emoji}` : hv;
  }
  if (!tv.savage || tv.savage.length < 8) {
    tv.savage = unreadable
      ? "집사야, 사진이 흐릿하잖아. 다시 한 장 찍어 와라."
      : `집사야, 눈치 챙겨라. 지금 내 상태는 "${parsed.emotionTag || "통역 완료"}"라고. 조용히 잘 살펴봐라.`;
  }
  if (!tv.vet || tv.vet.length < 20) {
    const basis = String(parsed.expertBasis || "").trim();
    tv.vet = unreadable
      ? "보호자님, 현재 사진으로는 안면·자세 신호를 판독하기 어렵습니다. 밝은 곳에서 얼굴과 몸 전체가 보이게 다시 촬영해 주세요."
      : `보호자님, 현재 관찰된 징후는 "${parsed.primaryState || "관찰 중"}"에 해당합니다. ${basis}`.slice(0, 420);
  }
  parsed.toneVariants = { cute: tv.cute, savage: tv.savage, vet: tv.vet };

  // 2) moodScores — 0~100 정수
  const msRaw = parsed.moodScores && typeof parsed.moodScores === "object" && !Array.isArray(parsed.moodScores) ? parsed.moodScores : {};
  const readMood = (k) => msRaw[k] ?? msRaw[k[0].toUpperCase() + k.slice(1)] ?? msRaw[k.toUpperCase()] ?? msRaw[`${k}Score`];
  const heur = { happiness: 55, excitement: 40, anxiety: 25, discomfort: 15 };
  if (unreadable) { heur.happiness = 15; heur.excitement = 10; heur.anxiety = 20; heur.discomfort = 20; }
  if (painHigh) { heur.happiness = 20; heur.excitement = 15; heur.anxiety = 55; heur.discomfort = 85; }
  else if (painMed) { heur.happiness = 40; heur.excitement = 25; heur.anxiety = 45; heur.discomfort = 60; }
  if (/통증|불편|아픔|아파|병원|웅크|경직/.test(stateText)) {
    heur.discomfort = Math.max(heur.discomfort, painHigh ? 85 : 55);
    heur.happiness = Math.min(heur.happiness, 40);
  }
  if (/불안|공포|긴장|경계|숨음|스트레스|분리|두려/.test(stateText)) {
    heur.anxiety = Math.max(heur.anxiety, 60);
    heur.excitement = Math.min(heur.excitement, 45);
  }
  if (/놀이|반가움|신뢰|애정|행복|기대|흥분|친밀|교감|이완|안정/.test(stateText)) {
    heur.happiness = Math.max(heur.happiness, 72);
    heur.excitement = Math.max(heur.excitement, /흥분|놀이|반가움|기대/.test(stateText) ? 68 : 48);
    heur.anxiety = Math.min(heur.anxiety, 22);
    heur.discomfort = Math.min(heur.discomfort, 18);
  }
  if (parsed.vocalCode === "low_growl_or_hiss") heur.anxiety = Math.max(heur.anxiety, 55);
  if (parsed.vocalCode === "high_short") { heur.excitement = Math.max(heur.excitement, 62); }
  const moodScores = {};
  for (const k of V3_MOOD_KEYS) {
    const n = clampMoodScore(readMood(k));
    moodScores[k] = n === null ? Math.max(0, Math.min(100, Math.round(heur[k]))) : n;
  }
  if (unreadable) for (const k of V3_MOOD_KEYS) moodScores[k] = Math.min(moodScores[k], 25);
  parsed.moodScores = moodScores;

  // 3) bodyParts — [귀, 눈·동공, 입·수염, 꼬리, 자세] 5개 고정
  const ind = parsed.indicators && typeof parsed.indicators === "object" ? parsed.indicators : {};
  const indScore = (k) => {
    const it = ind[k];
    return it && typeof it.score === "string" ? cleanFieldText(it.score) : "";
  };
  const fallbackStates = [indScore("ears"), indScore("eyes"), "", indScore("tail"), indScore("posture")];
  const rawParts = Array.isArray(parsed.bodyParts) ? parsed.bodyParts : [];
  const norm = (s) => String(s ?? "").replace(/\s+/g, "").toLowerCase();
  parsed.bodyParts = V3_BODY_PARTS.map((part, idx) => {
    let src = rawParts.find((p) => p && typeof p === "object" && norm(p.part || p.name || p.label) === norm(part));
    if (!src && rawParts[idx] && typeof rawParts[idx] === "object") src = rawParts[idx];
    if (!src) src = {};
    let state = cleanFieldText(src.state || src.observation || src.note || src.desc || "").slice(0, 80);
    let signal = normalizeSignal(src.signal || src.level || src.status || "");
    if (!state) {
      if (unreadable || idx === 2) { state = "직접 확인 필요"; signal = "neutral"; }
      else {
        const s = fallbackStates[idx];
        if (s && !/관찰\s*불가|안\s*보임|미포함|무음|unknown/i.test(s)) { state = s.slice(0, 80); signal = inferSignalFromText(s); }
        else { state = "직접 확인 필요"; signal = "neutral"; }
      }
    }
    if (unreadable) { state = "직접 확인 필요"; signal = "neutral"; }
    return { part, state, signal };
  });

  // 4) doList — 지금 해 줄 것 2~3개
  let doList = cleanStringList(parsed.doList, 3, 120);
  if (doList.length < 2) {
    const guide = Array.isArray(parsed.actionGuide) ? parsed.actionGuide : [];
    for (const g of guide) {
      if (doList.length >= 3) break;
      const s = cleanFieldText(g).slice(0, 120);
      if (s && s.length >= 4 && !doList.includes(s)) doList.push(s);
    }
  }
  const doDefaults = unreadable
    ? ["밝은 곳에서 아이의 얼굴과 몸이 다 보이게 다시 촬영해 주세요", "한 번 더 찍어 상태를 확인해 주세요"]
    : painHigh
      ? ["아이를 조용하고 따뜻한 곳에 편히 눕혀 지켜봐 주세요", "식욕·배변·활동량을 메모해 수의사에게 보여 주세요", "같은 자세가 계속되면 즉시 진료를 예약해 주세요"]
      : ["아이가 편히 쉴 수 있게 조용한 공간을 만들어 주세요", "평소와 다른 식욕·배변·활동량이 있는지 한 번 살펴봐 주세요"];
  for (const d of doDefaults) { if (doList.length >= 2) break; if (!doList.includes(d)) doList.push(d); }
  parsed.doList = doList.slice(0, 3);

  // 5) dontList — 절대 하면 안 되는 행동 2개
  let dontList = cleanStringList(parsed.dontList, 2, 120);
  const dontDefaults = painHigh
    ? ["통증 부위를 누르거나 산책·운동을 강제하지 마세요", "임의로 약을 먹이지 말고 진료 전에는 상태만 메모해 주세요"]
    : petType === "cat"
      ? ["혼내거나 큰 소리로 쫓지 마세요", "얼굴·배를 억지로 만지거나 강제로 안지 마세요"]
      : ["혼내거나 소리치지 마세요", "강제로 만지거나 안으려 하지 마세요"];
  for (const d of dontDefaults) { if (dontList.length >= 2) break; if (!dontList.includes(d)) dontList.push(d); }
  parsed.dontList = dontList.slice(0, 2);

  // 6) vetRedFlags — 병원 진료 권장 신호 1~2개
  let vetRedFlags = cleanStringList(parsed.vetRedFlags, 2, 120);
  const vetDefaults = painHigh
    ? ["호흡 곤란·경직·쓰러짐·의식 저하가 보이면 즉시 응급 병원에 가세요", "24시간 이상 식사·배변을 못 하거나 구토·혈변이 있으면 병원 진료를 권장합니다"]
    : ["식욕 저하·구토·설사·무기력이 24시간 이상 이어지면 병원 진료를 권장합니다", "같은 증상이 반복되거나 통증 신호가 심해지면 병원에서 확인해 보세요"];
  for (const d of vetDefaults) { if (vetRedFlags.length >= (painHigh ? 2 : 1)) break; if (!vetRedFlags.includes(d)) vetRedFlags.push(d); }
  parsed.vetRedFlags = vetRedFlags.slice(0, 2);

  return parsed;
}

/******************** v4 정확도 — 음향 지문 정규화 · triage · 교차모달 보수 판정 · 신뢰도 보정 ********************/
function numOr(v, d = 0) {
  if (v === null || v === undefined || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

// v4 프론트의 Web Audio 음향 지문과 v3 레거시 지표(medianPitchHz·maxDb·burstCount·avgBurstSec)를 모두 수용한다.
function normalizeAudioMetrics(raw, legacy, audioAttached) {
  const r = raw && typeof raw === "object" ? raw : {};
  const l = legacy && typeof legacy === "object" ? legacy : {};
  const hasV4Shape = ["avgPitchHz", "pitchSlope", "contourType", "roughnessScore", "vocalizationCount", "spectralCentroidHz"].some((k) => k in r);
  if (hasV4Shape) {
    const avg = Math.round(numOr(r.avgPitchHz, 0));
    const cont = ["rising", "falling", "modulated", "flat", "silent"].includes(r.contourType) ? r.contourType : (avg > 0 ? "flat" : "silent");
    const voc = Math.max(0, Math.round(numOr(r.vocalizationCount, 0)));
    const peak = Math.round(numOr(r.peakRmsDb, -80));
    const rawDelta = r.baselinePitchDeltaPct;
    const delta = rawDelta === null || rawDelta === undefined || rawDelta === "" ? null : Math.round(numOr(rawDelta, 0));
    return {
      hasAudio: Boolean(audioAttached) || voc > 0 || avg > 0 || peak > -60,
      avgPitchHz: avg,
      minPitchHz: Math.round(numOr(r.minPitchHz, avg)),
      maxPitchHz: Math.round(numOr(r.maxPitchHz, avg)),
      pitchSlope: Math.round(numOr(r.pitchSlope, 0)),
      contourType: cont,
      spectralCentroidHz: Math.round(numOr(r.spectralCentroidHz, 0)),
      roughnessScore: Math.max(0, Math.min(100, Math.round(numOr(r.roughnessScore, 0)))),
      peakRmsDb: peak,
      vocalizationCount: voc,
      vocalizationRatePerSec: Number(numOr(r.vocalizationRatePerSec, 0).toFixed(2)),
      vadActiveRatio: Number(numOr(r.vadActiveRatio, 0).toFixed(2)),
      baselinePitchDeltaPct: delta
    };
  }
  // v3 레거시 형식 호환
  const avg = Math.round(numOr(l.medianPitchHz, numOr(r.medianPitchHz, 0)));
  const bursts = Math.max(0, Math.round(numOr(l.burstCount, numOr(r.burstCount, 0))));
  const maxDb = Math.round(numOr(l.maxDb, numOr(r.maxDb, -80)));
  const avgSec = numOr(l.avgBurstSec, numOr(r.avgBurstSec, 0));
  return {
    hasAudio: Boolean(audioAttached) && (bursts > 0 || avg > 0 || maxDb > -60),
    avgPitchHz: avg,
    minPitchHz: avg,
    maxPitchHz: avg,
    pitchSlope: 0,
    contourType: avg > 0 ? (bursts >= 3 ? "modulated" : "flat") : "silent",
    spectralCentroidHz: 0,
    roughnessScore: 0,
    peakRmsDb: maxDb,
    vocalizationCount: bursts,
    vocalizationRatePerSec: Number((bursts / 5).toFixed(2)),
    vadActiveRatio: 0,
    baselinePitchDeltaPct: null,
    avgBurstSec: avgSec
  };
}

function normalizeV4Fields(parsed, ctx) {
  const m = ctx.audioMetrics || {};
  const meta = ctx.v2Meta || {};
  const unreadable = parsed.status === "unreadable";
  const pain = String(parsed.painAlertLevel || "none");
  const motionEnergy = Math.max(0, numOr(meta.motionEnergy, 0));
  const avgSharpness = numOr(meta.avgSharpness, 0);
  const hasAudio = Boolean(m.hasAudio);
  const delta = m.baselinePitchDeltaPct === null || m.baselinePitchDeltaPct === undefined ? null : Number(m.baselinePitchDeltaPct);
  const order = { safe: 0, caution: 1, vet: 2 };

  // 1) triage — 모델 응답을 정규화하고 통증 등급·음향 지표로 보수 상향 보정
  let rawTriage = String(parsed.triage ?? "").trim().toLowerCase();
  let triage = "";
  if (/vet|병원|응급|위험|red|high|critical/.test(rawTriage)) triage = "vet";
  else if (/caution|주의|경계|med|caut|yellow|warn/.test(rawTriage)) triage = "caution";
  else if (/safe|안정|양호|green|low|none|normal/.test(rawTriage)) triage = "safe";
  const escalate = (to) => { if (order[to] > order[triage || "safe"]) triage = to; };

  if (unreadable) triage = "caution";
  else if (pain === "high") triage = "vet";
  else if (pain === "medium") escalate("caution");
  if (!triage) triage = pain === "high" ? "vet" : pain === "medium" ? "caution" : "safe";

  if (!unreadable && hasAudio) {
    if (m.roughnessScore >= 58 && delta !== null && delta <= -20) escalate("caution");
    if (m.roughnessScore >= 45 && delta !== null && delta <= -35) escalate("vet");
    if (m.vocalizationCount >= 4 && m.roughnessScore >= 65 && m.contourType === "falling") escalate("caution");
  }

  // 2) 교차 모달 충돌 — 움직임 활발 + 거칠기 높음이면 단순 놀이 낙관 판정을 막는다
  let conflict = cleanFieldText(parsed.crossModalConflict || "").slice(0, 240);
  if (/^(없음|없다|none|null|-|n\/a)$/i.test(conflict)) conflict = "";
  const crossRisk = !unreadable && hasAudio && motionEnergy >= 35 && m.roughnessScore >= 58;
  if (crossRisk) {
    if (!conflict) {
      conflict = `교차 모달 주의: 움직임 에너지(${Math.round(motionEnergy)})는 활발하지만 음색 거칠기(${m.roughnessScore}/100)가 높아 단순 놀이로 보지 않고 흥분·경계 복합 상태로 보수 판정했습니다.`;
    }
    escalate("caution");
  }
  parsed.crossModalConflict = conflict || null;

  // 3) shortLabel — 한눈에 보는 4~14자 라벨
  let shortLabel = cleanFieldText(parsed.shortLabel || "").replace(/^[\s"“'\[\]]+|[\s"”'\[\]]+$/g, "").trim().slice(0, 24);
  if (!shortLabel || shortLabel.length < 2) {
    shortLabel = unreadable ? "다시 촬영 필요" : (cleanFieldText(parsed.emotionTag || "") || (triage === "vet" ? "병원 상담 권장" : triage === "caution" ? "주의 관찰 필요" : "안정"));
  }
  parsed.shortLabel = shortLabel;
  parsed.triage = triage;

  // 4) confidence — 시각·음향 일치도와 기준선 학습 성숙도를 반영한 정직한 보정치
  let conf = Math.max(5, Math.min(95, Math.round(numOr(parsed.confidence, 60))));
  const baselineReady = Boolean(ctx.baseline && ctx.baseline.ready);
  if (unreadable) {
    conf = Math.min(conf, 25);
  } else {
    if (hasAudio) conf += m.vocalizationCount > 0 ? 3 : -5;
    else conf -= 8;
    if (hasAudio && m.roughnessScore >= 58 && motionEnergy >= 35) conf -= 6;
    if (avgSharpness >= 45) conf += 2;
    else if (avgSharpness > 0) conf -= 3;
    conf += baselineReady ? 4 : -2;
    if (delta !== null && Math.abs(delta) >= 20) conf -= 2;
    if (conflict) conf = Math.min(conf, 72);
  }
  parsed.confidence = Math.max(15, Math.min(96, Math.round(conf)));
  return parsed;
}

async function callGeminiModel(model, requestBody, apiKey, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // API 키는 URL 쿼리(?key=)가 아니라 x-goog-api-key 헤더로만 전달합니다 (URL·로그 노출 방지).
    const res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(requestBody),
      signal: ctrl.signal
    });
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch (_) { j = null; }

    if (!res.ok) {
      const st = res.status;
      const detail = j && j.error && j.error.message ? String(j.error.message).slice(0, 180) : `HTTP ${st}`;
      // 401/403 은 키 문제(재시도·모델 변경 무의미), 400 은 요청 문제, 404 는 모델 종료 → 다음 모델/즉시 실패
      const retryable = !(st === 401 || st === 403 || st === 400);
      throw geminiErr(`gemini_http_${st}`, st, retryable, detail);
    }

    const cand = j && j.candidates && j.candidates[0];
    if (!cand) {
      const block = j && j.promptFeedback && j.promptFeedback.blockReason;
      throw geminiErr(block ? "gemini_blocked" : "gemini_empty", 502, true, block || "");
    }
    const parts = (cand.content && cand.content.parts) || [];
    let rawText = "";
    for (const p of parts) if (p && typeof p.text === "string") rawText += p.text;
    if (!rawText.trim()) throw geminiErr("gemini_empty_text", 502, true, "");

    let parsed;
    try {
      parsed = parseJsonLoose(rawText);
    } catch (_) {
      throw geminiErr("gemini_bad_json", 502, true, "");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw geminiErr("gemini_schema_mismatch", 502, true, "");
    }
    const missing = REQUIRED_RESULT_KEYS_V2.filter((k) => {
      if (!(k in parsed)) return true;
      if (TRANSLATION_KEYS.includes(k) && !String(parsed[k] || "").trim()) return true;
      return false;
    });
    if (missing.length) {
      throw geminiErr("gemini_schema_mismatch", 502, true, `missing: ${missing.join(",")}`);
    }
    // 통역 3필드는 길이를 보수적으로 정리
    parsed.humanTranslation = String(parsed.humanTranslation).trim().slice(0, 240);
    parsed.emotionTag = String(parsed.emotionTag).trim().slice(0, 40);
    parsed.expertBasis = String(parsed.expertBasis).trim().slice(0, 420);
    return parsed;
  } catch (e) {
    if (e && e.isGeminiError) throw e;
    const isAbort = e && (e.name === "AbortError" || /abort/i.test(String(e.message || e)));
    if (isAbort) throw geminiErr("gemini_timeout", 504, true, "");
    throw geminiErr("gemini_network", 502, true, "");
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiWithFallback(env, mode, requestBody) {
  const models = buildModelChain(env, mode);
  const deadline = Date.now() + GEMINI_BUDGET_MS;
  let lastErr = null;

  for (const model of models) {
    if (Date.now() >= deadline - 700) break;
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 1200) break;
      const timeoutMs = Math.min(GEMINI_TIMEOUT_MS, Math.max(3000, remaining - 250));
      try {
        const parsed = await callGeminiModel(model, requestBody, env.GEMINI_API_KEY, timeoutMs);
        return { parsed, model };
      } catch (err) {
        lastErr = err;
        const st = err && err.status ? err.status : 0;
        if (st === 401 || st === 403) throw geminiErr("gemini_auth", 502, false, err.detail || "");
        if (st === 404 || st === 400) break; // 이 키에서 이 모델/요청은 사용 불가 → 다음 모델로
        if (attempt === 0) await sleep(350);
      }
    }
  }
  throw lastErr || geminiErr("gemini_all_failed", 502, false, "");
}

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    const standardChain = buildModelChain(env, "standard");
    const deepChain = buildModelChain(env, "deep");

    if (request.method === "GET" && (url.pathname === "/api/health" || url.pathname === "/")) {
      return jsonResp({
        ok: true,
        service: "PET-SENSE AI Proxy",
        rulesCount: MASTER_RULES.length,
        rulebookVersion: RULEBOOK_VERSION,
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        hasKvRateLimit: Boolean(env.RATE_LIMIT_KV),
        interpreter: "animal-to-human",
        schemaVersion: 4,
        resultKeys: REQUIRED_RESULT_KEYS_V2,
        translationKeys: TRANSLATION_KEYS,
        v3Keys: V3_FIELDS,
        v3BodyParts: V3_BODY_PARTS,
        v4Keys: V4_FIELDS,
        v4Triage: V4_TRIAGE,
        expertSources: Object.values(EXPERT_SOURCES),
        models: { standard: standardChain[0], deep: deepChain[0], standardChain, deepChain }
      }, 200, cors);
    }

    if (request.method !== "POST" || url.pathname !== "/api/analyze") {
      return jsonResp({ error: "Not Found (POST /api/analyze 또는 GET /api/health 사용)" }, 404, cors);
    }

    if (!env.GEMINI_API_KEY) {
      return jsonResp({ error: "Cloudflare Worker 환경변수에 GEMINI_API_KEY가 등록되지 않았습니다." }, 500, cors);
    }

    try {
      const len = Number(request.headers.get("Content-Length") || 0);
      if (len > 2200000) return jsonResp({ error: "요청 크기 초과 (최대 2.2MB)" }, 413, cors);

      const rate = await checkRateLimit(request, env);
      if (!rate.allowed) return jsonResp({ error: "오늘 무료 분석 한도를 모두 사용했습니다." }, 429, cors);

      const body = await request.json();
      const {
        petType = "dog",
        mode = "standard",
        contextTag = "general",
        sourceType = "live_5sec",
        dialectContext = "",
        petName = "",
        audioMetrics = {},
        legacyMetrics = null,
        v2Meta = {},
        petProfile = null,
        frames = [],
        audio = null
      } = body;

      if (!Array.isArray(frames) || frames.length === 0 || frames.length > 6) {
        return jsonResp({ error: "frames는 1~6장이어야 합니다." }, 400, cors);
      }

      const hasAudio = Boolean(audio && audio.data && audio.mimeType);
      const v2 = v2Meta && typeof v2Meta === "object" ? v2Meta : {};
      const petProfRaw = petProfile || v2.petProfile || {};
      const petProf = petProfRaw && typeof petProfRaw === "object" ? petProfRaw : {};
      const m = normalizeAudioMetrics(audioMetrics, legacyMetrics, hasAudio);
      const baseline = v2.baselineSummary && typeof v2.baselineSummary === "object" ? v2.baselineSummary : null;
      const ctx = {
        audioMetrics: m,
        v2Meta: {
          selectedFromFrames: Math.round(numOr(v2.selectedFromFrames, frames.length)),
          selectedKeyframes: frames.length,
          avgSharpness: v2.avgSharpness === undefined || v2.avgSharpness === null ? undefined : Math.round(numOr(v2.avgSharpness, 0)),
          motionEnergy: Math.round(numOr(v2.motionEnergy, 0)),
          keyframeStrategy: String(v2.keyframeStrategy || "")
        },
        petProfile: {
          name: String(petProf.name || petName || "").trim().slice(0, 20),
          species: petType === "cat" ? "cat" : "dog",
          ageYears: petProf.ageYears === undefined || petProf.ageYears === null || petProf.ageYears === "" ? null : numOr(petProf.ageYears, null),
          env: ["single", "multi"].includes(petProf.env) ? petProf.env : null,
          breed: String(petProf.breed || "").trim().slice(0, 40)
        },
        hasAudio: m.hasAudio,
        frameCount: frames.length,
        baseline
      };

      const delta = m.baselinePitchDeltaPct;
      const audioLine = m.hasAudio
        ? `Web Audio 음향 지문(실측): 평균 피치 ${m.avgPitchHz}Hz (${m.minPitchHz}~${m.maxPitchHz}Hz), 억양 기울기 ${m.pitchSlope}Hz/s(${m.contourType}), 음색 거칠기 ${m.roughnessScore}/100, 스펙트럼 중심 ${m.spectralCentroidHz}Hz, 최대음압 ${m.peakRmsDb}dB, 발성 ${m.vocalizationCount}회(초당 ${m.vocalizationRatePerSec}회, 발성 비율 ${Math.round(m.vadActiveRatio * 100)}%), 개체 기준선 대비 피치 편차 ${delta === null ? "비교 불가(기준선 학습 중)" : (delta > 0 ? "+" : "") + delta + "%"}`
        : `오디오 실측 없음(사진 단독 또는 무음). 음향 수치를 절대 지어내지 말고 vocal 지표에는 "오디오 미포함(시각 기반 추정)"이라고 명시하라.`;
      const metaLine = `스마트 키프레임: ${ctx.v2Meta.selectedFromFrames}프레임 중 선별 ${frames.length}장, 평균 선명도 ${ctx.v2Meta.avgSharpness === undefined ? "측정 안 함" : ctx.v2Meta.avgSharpness + "%"}, 움직임 에너지 ${ctx.v2Meta.motionEnergy}/100`;
      const profileLine = `개체 프로필: ${petType === "cat" ? "고양이" : "강아지"} ${ctx.petProfile.name || "이름 미상"} · 나이 ${ctx.petProfile.ageYears === null ? "미상" : ctx.petProfile.ageYears + "세" + (ctx.petProfile.ageYears >= 7 ? "(노령)" : "")} · 환경 ${ctx.petProfile.env === "multi" ? "다묘/다견" : ctx.petProfile.env === "single" ? "외동" : "미상"}`;

      const userParts = [{
        text: [
          `대상: ${petType === "cat" ? "고양이" : "강아지"} | 아이 이름: ${String(petName || "").trim().slice(0, 20) || "미상"} | 모드: ${mode === "deep" ? "정밀·통증 우선" : "일반 분석"}`,
          `입력 방식: ${sourceType} (프레임 ${frames.length}장, 오디오 ${hasAudio ? "포함" : "없음-시각 중심 판독"})`,
          `상황 태그: ${contextTag}`,
          profileLine,
          audioLine,
          metaLine,
          `개체 사투리·기준선\n${dialectContext ? String(dialectContext).slice(0, 900) : "없음"}`,
          `첨부 데이터를 종합해 한국어 JSON으로 응답하라. 기존 필드(status, primaryState, confidence, painAlertLevel, vocalCode, matchedPatternId, dialectApplied, dialectReason, indicators, actionGuide, disclaimer)와 v2 필드(humanTranslation, emotionTag, expertBasis), v3 필드(toneVariants, moodScores, bodyParts, doList, dontList, vetRedFlags), v4 필드(triage, shortLabel, crossModalConflict)를 모두 반드시 채워라.`,
        ].join("\n")
      }];

      for (const dataUrl of frames) {
        const m = String(dataUrl).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (m) userParts.push({ inlineData: { mimeType: m[1], data: m[2] } });
      }

      if (hasAudio) {
        const cleanMime = String(audio.mimeType).split(";")[0];
        userParts.push({ inlineData: { mimeType: cleanMime, data: audio.data } });
      }

      const requestBody = {
        systemInstruction: { parts: [{ text: buildSystemPrompt(petType, dialectContext, petName, ctx) }] },
        contents: [{ role: "user", parts: userParts }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA
        }
      };

      let outcome;
      try {
        outcome = await callGeminiWithFallback(env, mode, requestBody);
      } catch (err) {
        const st = err && err.status ? err.status : 502;
        if (err && err.message === "gemini_auth") {
          return jsonResp({ error: "Gemini API 키 인증에 실패했습니다. GEMINI_API_KEY를 확인해 주세요." }, 502, cors);
        }
        if (st === 429) {
          return jsonResp({ error: "Gemini API 호출 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.", detail: (err.detail || "").slice(0, 350) }, 429, cors);
        }
        if (st === 504) {
          return jsonResp({ error: "Gemini API 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요." }, 504, cors);
        }
        return jsonResp({ error: `Gemini API 오류 (${st})`, detail: String((err && err.detail) || "모든 모델 호출 실패").slice(0, 350) }, 502, cors);
      }

      const safeParsed = normalizeV4Fields(normalizeV3Fields(sanitizeTranslationFields(outcome.parsed, petType), petType), ctx);
      return jsonResp({
        ...safeParsed,
        _meta: { model: outcome.model, remainingToday: rate.remaining, rulebookVersion: RULEBOOK_VERSION, schemaVersion: 4 }
      }, 200, cors);
    } catch (err) {
      return jsonResp({ error: "Worker 내부 오류", detail: String(err.message || err) }, 500, cors);
    }
  }
};
