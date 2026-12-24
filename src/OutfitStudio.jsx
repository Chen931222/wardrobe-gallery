// [本 fork 新增] 上游 tandpfun/wardrobe 沒有此檔,整份由本 fork 撰寫。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fullWidth } from "./fullWidth.js";
import { useIndexIndicator } from "./useIndexIndicator.js";
import { ArrowCounterClockwise, ArrowsClockwise, CalendarCheck, Export, FloppyDisk, ImageSquare, Lock, LockOpen, MagnifyingGlass, Microphone, Sparkle, Trash, X } from "@phosphor-icons/react";
import { CitySelect, WeatherCredit } from "./CitySelect.jsx";
import { CUT_WORDS } from "./garmentCut.js";
import { adjustIntent, fetchWeather, findItemForSwap, parseRequest, rainOnlySlots, randomOutfit, readWearLog, recommendOutfit, weatherFor, recordWear, unrecordWear } from "./recommend.js";
import { syncCode } from "./sync.js";
import { track } from "./analytics.js";
import { downloadBackupZip, importBackupFile } from "./backup.js";
import { LookCard } from "./LookCard.jsx";
import { PART_ORDER, PARTS } from "./parts.js";
import { isObject } from "./cleanFields.js";
import { noteDislike, noteRecommendation, noteWear, readTaste, recoStats, unnoteWear } from "./taste.js";
import { useFullImages } from "./useFullImage.js";
import { DOLL, DOLL_SHAPES, DEFAULT_FIT, FIT_VERSION, MEASURED_SLOTS, SLOT_STYLE, anchorOf, cachedShape, effectiveFit, placeGarment, shapeFromImage } from "./dollLayout.js";

// 搭配工作室:把去背衣物疊在人形上組穿搭。
//
// 互動模型(2026-07-20 改版):
//   點衣服 → 出現選取框(角落圓點拉了縮放、頂上圓點拉了旋轉、框內拖曳移動)。
//   點空白處取消選取。選取判定用「像素 alpha 命中測試」——滑鼠點的那個點若在最上層
//   衣物的透明區,會穿透去選中下面那件,所以被外套壓住的上衣也點得到露出來的部分。
//   調整中的那件會暫時提到最上層、其他件變半透明,解決「外套擋住上衣沒辦法調」。
//
// 微調(位移/縮放/旋轉)以「衣物 id」為鍵存 localStorage,同一件衣服在任何穿搭都記得。
const LOOKS_KEY = "open-wardrobe-looks-v1";
const FIT_KEY = "open-wardrobe-fit-v1";
const WEARING_KEY = "open-wardrobe-wearing-v1";   // 身上這套(槽位→id),刷新後還原
const HISTORY_MAX = 5;                             // 復原最多退幾步
// 0.2–3.2:舊版的微調換算成新底框後,縮放可能落在 0.24–3.0(驗收實算),範圍太窄第一次縮放會跳一下
const SCALE_MIN = 0.2, SCALE_MAX = 3.2;

// 槽位、每件衣服畫在哪、多大:src/dollLayout.js(2026-10-18 改成先量身形再用同一把尺擺;搭配頁、歡迎畫面、分享圖共用)。
// 這裡照舊匯出 SLOT_STYLE,給還在用的地方。
export { SLOT_STYLE };

/* 襯衫在衣櫃裡還是「上衣」(部位 upperbody),推薦引擎也照舊把它當上衣挑;只有搭配頁的人台另外給它一格。
   所以人台上「哪件放哪格」一律問 slotOf,不再直接用 item.part:
     - 品名有「襯衫」的上衣 → 襯衫格(「襯衫式外套」建檔在外套,不受影響)
     - 其他 → 照部位
   推薦、隨機、帶進來的那套是照部位排的(引擎只知道 upperbody),套上人台前用 toStudio 換一次。 */
const isShirt = (item) => item?.part === "upperbody" && /襯衫/.test(item.name || "");
export const slotOf = (item) => (isShirt(item) ? "shirt" : item?.part);
export function toStudio(outfit) {
  const next = {};
  for (const item of Object.values(outfit || {})) if (item) next[slotOf(item)] = item;
  return next;
}
/* 衣架分頁(2026-10-08 本人選「併成 6 格」):13 個分類在手機上折成三行,其中一半只有 1–2 件(眼鏡、皮帶、其他配件…)。
   鞋子襪子併成「鞋襪」、包和小配件併成「配件」,格子裡用小標題分。每個槽位都要在某一格裡,不然那類衣服在衣架上找不到 */
const RACK_TABS = [
  { id: "upperbody", label: "上衣", slots: ["upperbody"] },
  { id: "shirt", label: "襯衫", slots: ["shirt"] },
  { id: "wholebody_up", label: "外套", slots: ["wholebody_up"] },
  { id: "lowerbody", label: "下身", slots: ["lowerbody"] },
  { id: "dress", label: "洋裝", slots: ["dress"] },   // 2026-12-23;沒有洋裝的衣櫃不會多這一格(空的分頁不列)
  { id: "feet", label: "鞋襪", slots: ["shoes", "socks"] },
  { id: "accessories", label: "配件", slots: ["bag", "eyewear", "wrist", "belt", "necklace", "ring", "accessories_up", "carry"] },
];

/* 洋裝一件抵上衣＋下身(2026-12-23):穿上洋裝就脫掉上衣、襯衫、下身;穿上其中一件就脫掉洋裝。
   人台、推薦指定的那件(照部位排)都用這支放 */
const MILD_DAY = { temp: 25, feelsLike: 25, desc: "", rainProb: 0, tMax: 27, tMin: 22 };   // 換單品時抓不到天氣就當這樣
const BODY_SLOTS = ["upperbody", "shirt", "lowerbody"];
export function putOn(outfit, slot, item) {
  const next = { ...outfit, [slot]: item };
  if (!item) return next;
  if (slot === "dress") for (const key of BODY_SLOTS) next[key] = null;
  else if (BODY_SLOTS.includes(slot)) next.dress = null;
  return next;
}

/* 給推薦引擎的鎖:引擎沒有襯衫格。只鎖了襯衫(身上沒有別的上衣)就當成鎖住上衣;上衣、襯衫都鎖了,引擎只管上衣,襯衫事後放回去 */
function toEngineLocks(locked) {
  const next = { ...locked };
  if (next.shirt) {
    if (!next.upperbody) next.upperbody = next.shirt;
    delete next.shirt;
  }
  return next;
}

// 衣架的分類、理由裡的名稱:跟衣櫃同一份(src/parts.js),順序也一樣
const SLOT_LABEL = Object.fromEntries(PART_ORDER.flatMap((part) => (part === "upperbody" ? [[part, PARTS[part].label], ["shirt", "襯衫"]] : [[part, PARTS[part].label]])));

/* 收藏和微調可能從備份、同步、別台舊版進來,JSON 合法但形狀不對(2026-10-26 破壞測試:[{}]、itemIds 是數字、
   scale 塞 1e308),只檢查是不是陣列/物件的話,到畫面上才炸成整頁白。壞的那筆當沒有,其他照用 */
function readLooks() {
  try {
    const value = JSON.parse(localStorage.getItem(LOOKS_KEY) || "[]");
    if (!Array.isArray(value)) return [];
    return value
      .filter((look) => isObject(look) && Array.isArray(look.itemIds))
      .map((look) => ({ ...look, id: String(look.id ?? ""), itemIds: look.itemIds.filter((id) => typeof id === "string") }))
      .filter((look) => look.itemIds.length);
  } catch {
    return [];
  }
}

// 微調:不是有限數字的那欄拿掉(用預設),數字夾在不會算出天文數字的範圍(1e308 會讓畫布大到 getImageData 丟錯)。
// 範圍放寬到遠超過畫面拉得到的:縮放存的是照當時底框換算過的值,可能超過 SCALE_MAX;層次每往前一層 +0.5,會一直往上加(驗收實測 20.5)
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const clampTo = (value, min, max) => Math.min(max, Math.max(min, value));
function cleanFit(fit) {
  if (!isObject(fit)) return null;
  const out = { ...fit };
  for (const key of ["dx", "dy"]) if (key in out) { if (finite(out[key])) out[key] = clampTo(out[key], -400, 400); else delete out[key]; }
  if ("scale" in out) { if (finite(out.scale) && out.scale > 0) out.scale = Math.min(out.scale, 50); else delete out.scale; }
  if ("rot" in out) { if (finite(out.rot)) out.rot = ((out.rot % 360) + 540) % 360 - 180; else delete out.rot; }
  if ("z" in out && out.z !== null && !(finite(out.z) && Math.abs(out.z) <= 10000)) delete out.z;
  if ("at" in out && !(isObject(out.at) && finite(out.at.cx) && finite(out.at.cy) && finite(out.at.w)
    && Math.abs(out.at.cx) <= DOLL.w * 5 && Math.abs(out.at.cy) <= DOLL.h * 5 && out.at.w > 0 && out.at.w <= DOLL.w * 5)) delete out.at;
  return out;
}

function readFits() {
  try {
    const value = JSON.parse(localStorage.getItem(FIT_KEY) || "{}");
    if (!isObject(value)) return {};
    return Object.fromEntries(Object.entries(value).map(([id, fit]) => [id, cleanFit(fit)]).filter(([, fit]) => fit));
  } catch {
    return {};
  }
}

// 斷點要影響「畫什麼」時用(純樣式的照舊放 CSS)。寫法同 LandingRing 的 phone。
export function useMedia(query) {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}

const clampScale = (value) => Math.min(SCALE_MAX, Math.max(SCALE_MIN, value));
const deg = (rad) => (rad * 180) / Math.PI;

// 人台輪廓:形狀在 src/dollLayout.js(DOLL_SHAPES),分享圖、歡迎畫面、Node 工具畫同一組
export function Silhouette() {
  return (
    <svg className="studio-doll" viewBox={`0 0 ${DOLL.w} ${DOLL.h}`} xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <g fill="var(--doll)">
        {DOLL_SHAPES.map((d) => <path key={d.slice(0, 12)} d={d} />)}
      </g>
    </svg>
  );
}

/* 「身上這套」每個衣櫃各存一份。訪客的「我的衣櫃」和「示範衣櫃」以前共用一個鍵,
   在一邊換衣服就把另一邊那套蓋掉,切回去人台是空的(審查報告 known limit)。站主只有一個衣櫃,沿用原本的鍵。 */
const wearingKey = (closet) => (!closet || closet === "all" ? WEARING_KEY : `${WEARING_KEY}-${closet}`);

function readWearing(closet) {
  try {
    // 分開之前存的那份還在舊鍵裡:這個衣櫃還沒有自己的,就先拿舊的(還原時只會穿回這個衣櫃裡有的衣服)
    const raw = localStorage.getItem(wearingKey(closet)) ?? localStorage.getItem(WEARING_KEY);
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeWearing(closet, outfit) {
  try {
    const worn = Object.entries(outfit || {}).filter(([, item]) => item);
    const ids = Object.fromEntries(worn.map(([slot, item]) => [slot, item.id]));
    localStorage.setItem(wearingKey(closet), JSON.stringify(ids));
    localStorage.removeItem(`${wearingKey(closet)}-borrowed`);   // 2026-10-25～26 記的「哪幾件是借示範衣櫃的」:不再借了,順手清掉
  } catch { /* 私密模式等存不了就算了 */ }
}

/** 帶一套進搭配頁之前先記成「身上這套」:進去之後手動重新整理,也穿得回來。 */
export function rememberWearing(outfit, closet = "all") {
  writeWearing(closet, outfit);
}

// 示範衣櫃人台上面那句例句:場合加一個「不要」,一句話看得出整套重挑、外套拿掉
const TRY_EXAMPLE = "上課,不要外套";
const TRY_SEEN_KEY = "pairthis-try-seen";

/** 指令要的東西怎麼說:「黑色」＋「開襟」＋「外套」;都沒講就用那一格的名稱 */
function askedLabel(spec, fallback) {
  const descriptors = (spec.descriptors || []).map((group) => group[0]).filter((word) => !(spec.category || "").includes(word));
  // 講了長短、厚薄就一起講回來:只有厚外套時說「櫃裡沒有薄外套」,不是「沒有外套」
  const cut = spec.cut ? CUT_WORDS[spec.cut.cut] : "", base = spec.category || fallback;
  const kind = !cut || base.includes(cut) || descriptors.some((word) => word.includes(cut)) ? base : !spec.category || cut.includes(base) ? cut : `${cut}${base}`;
  return `${spec.color?.word ? `${spec.color.word}色` : ""}${descriptors.join("")}${kind}`.replace(/t(?=恤)|(?<=[帽學])t/g, "T");   // 比對時轉過小寫,講回來要是帽T
}

/**
 * @param onOpenItem 在衣架上點兩下一件衣服時叫,帶 id;App 拿去打開單品頁看資訊
 * @param closet "all"(站主)、"mine"、"demo":「身上這套」各衣櫃分開記
 * @param initialDaily 入口今日推薦帶進來的天氣和理由,進來就看得到為什麼是這套(審查 F25)
 */
/* 衣架(2026-10-08 本人選「靠近加放大」＋「分頁標出身上有穿」):分頁改成跟衣櫃目錄同一套(文字、件數、書籤底線),
   身上有穿的那類旁邊一個小點;縮圖放大、下面寫品名(上衣 45 件,好幾件灰 T 只看圖分不出來)。 */
export function OutfitStudio({ items, initialOutfit = null, initialDaily = null, onOpenItem = null, closet = "all", itemMatches = null }) {
  const [wearing, setWearing] = useState(() => toStudio(initialOutfit));   // 帶一套進來時一開始就穿著,寫回時才不會先寫出空的
  const wearingRef = useRef(wearing);   // 非同步的推薦(等天氣、語音)要讀「現在」身上的,見 runRecommend
  wearingRef.current = wearing;
  const [looks, setLooks] = useState(readLooks);
  // 一開始就停在有衣服的第一格(不然先畫一格「這一類還沒有單品」再跳,2026-10-25 驗收);之後衣服變了由下面的 effect 補
  const [stripType, setStripType] = useState(() => (RACK_TABS.find((tab) => items.some((item) => tab.slots.includes(slotOf(item)))) || RACK_TABS[0]).id);
  // 衣架搜尋(2026-10-08 本人:「右邊一樣加入搜尋的地方」):跟衣櫃頁同一套比對(App 傳進來的 itemMatches),
  // 範圍是整個衣架、不限目前停的分頁;點分頁就清掉,回到逛分類
  const [rackQuery, setRackQuery] = useState("");
  const rackSearching = Boolean(itemMatches) && rackQuery.trim().length > 0;
  const chooseStrip = (slot) => { setStripType(slot); setRackQuery(""); };
  // 人台到按鈕這一段跟著畫面走(桌機)。
  // 2026-10-20 改:舊版這段比畫面高時用負的 top 捲到按鈕露出來才停,往下捲去挑衣服時人台頂端有 190–350px 在畫面外
  // (900 高的螢幕:人台 570、下面的東西 530,理由展開再多 135)。現在 ① 理由搬到右欄(見 dailyExplain)
  // ② 人台大小照「人台以外實際還有多高」算(CSS 的 --studio-rest,舊版寫死 330px,實際要 400 多)
  // ③ top 最低 12px:真的塞不下(很矮的螢幕)寧可最下面的按鈕先被切,人台頂端不出畫面
  const stickyRef = useRef(null);
  useEffect(() => {
    const el = stickyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const place = () => {
      const stage = el.querySelector(".studio-stage");
      if (stage && el.offsetHeight) el.closest(".studio")?.style.setProperty("--studio-rest", `${Math.ceil(el.offsetHeight - stage.offsetHeight + 24 + 16)}px`);
      el.style.top = `${Math.max(12, Math.min(24, window.innerHeight - el.offsetHeight - 16))}px`;
    };
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    place();
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
  }, []);
  const [occasion, setOccasion] = useState("");           // 「說個場合」輸入框
  const [locks, setLocks] = useState({});                 // 槽位→true:重挑時那格不動
  const [past, setPast] = useState([]);                   // 復原用:最近幾套 wearing
  const itemCountRef = useRef(items.length);              // 衣服件數:變多了才清掉「沒辦法推薦」
  const lastIntentRef = useRef(null);                     // 上一次整套推薦的場合,給「再正式一點」「再推薦一套」接著用
  const dirtyRef = useRef(false);                         // 使用者真的動過穿搭才寫 localStorage,免得還原前先被空狀態蓋掉
  const pushHistory = (current) => setPast((stack) => [current, ...stack].slice(0, HISTORY_MAX));
  const [card, setCard] = useState(null);                 // Look 卡面板:{ outfit, caption } | null
  // 版面:≤860 單欄(衣架在人台下面,提示要說「下面」);≤640 手機,主要兩顆鈕改成貼底的列
  const stacked = useMedia("(max-width: 860px)");
  const phone = useMedia("(max-width: 640px)");
  const [typing, setTyping] = useState(false);            // 指令框聚焦中:手機把貼底列收起來,免得 iOS 鍵盤彈出時蓋住
  // 示範衣櫃人台上面那句「試試」:說過一句話(點它、點例句、自己打、用說的)就收起來,這次瀏覽不再出現
  const [tried, setTried] = useState(() => { try { return sessionStorage.getItem(TRY_SEEN_KEY) === "1"; } catch { return false; } });
  const markTried = () => { setTried(true); try { sessionStorage.setItem(TRY_SEEN_KEY, "1"); } catch { /* 下次再出現一次而已 */ } };
  // 剛進來的 0.4 秒人台不接點擊:入口連點兩下「看看穿搭示範」,第二下會點到人台上的 ✕,把背包脫掉(驗收抓到)
  const [settling, setSettling] = useState(true);
  useEffect(() => { const timer = setTimeout(() => setSettling(false), 400); return () => clearTimeout(timer); }, []);
  // 失焦後晚一點才把貼底列放回來:點「照這句挑」時輸入框先失焦,列要是立刻冒出來會蓋住剛要點的按鈕,那一下就被吃掉
  const untuckRef = useRef(null);
  const focusOccasion = () => { clearTimeout(untuckRef.current); setTyping(true); };
  const blurOccasion = () => { clearTimeout(untuckRef.current); untuckRef.current = setTimeout(() => setTyping(false), 250); };
  useEffect(() => () => clearTimeout(untuckRef.current), []);


  // 固定的關閉函式:LookCard 的聚焦 effect 依賴它,每次 render 給新的,同步一重讀焦點就被搶回關閉鈕
  const closeCard = useCallback(() => setCard(null), []);

  // 開 Look 卡:把身上這套(或收藏的某套)連同日期/天氣/場合做成 caption,交給 LookCard 合成
  const openCard = (outfitMap, meta = {}) => {
    const names = Object.values(outfitMap).filter(Boolean).map((item) => item.name).filter(Boolean);
    if (!names.length) return;
    const now = new Date();
    const date = `${now.getFullYear()}.${String(now.getMonth() + 1).padStart(2, "0")}.${String(now.getDate()).padStart(2, "0")}`;
    const weather = meta.weather;
    setCard({
      outfit: { ...outfitMap },
      caption: {
        title: meta.title || meta.understood || "今日穿搭",
        date,
        subtitle: weather ? `${weather.city || "台中"} ${weather.temp}° · ${weather.desc} · 降雨 ${weather.rainProb}%` : "",
        items: names.join(" · "),
      },
    });
  };
  const [fits, setFits] = useState(readFits);
  const [adjusting, setAdjusting] = useState(null);       // 選取中的槽位
  const [natSizes, setNatSizes] = useState({});            // itemId → {w,h} 圖片原始尺寸
  const [, setShapeTick] = useState(0);                    // 量完一件的身形就重畫(身形存在 dollLayout 的快取裡)
  const fitBaseRef = useRef(null);                         // 寫微調時拿「這件現在的微調」當底(舊版的換算成新版),每次 render 更新
  const lastShapeRef = useRef(new Map());                  // 「格子|衣服 id」→ 上次量到的身形:縮圖換成原圖時沿用,不用先藏起來再出現
  const [broken, setBroken] = useState(() => new Set());   // 載入失敗的圖:不等量身形,照舊版槽位顯示(至少看得到壞圖和 ✕)
  const stageRef = useRef(null);
  const dragRef = useRef(null);                            // { mode, itemId, ... }
  const alphaCache = useRef(new Map());                    // itemId → ctx(長邊最多 256px) 供命中測試、✕ 找空位

  // 脫掉的那件不留像素快取
  useEffect(() => {
    const worn = new Set(Object.values(wearing).filter(Boolean).map((item) => item.id));
    for (const id of alphaCache.current.keys()) if (!worn.has(id)) alphaCache.current.delete(id);
  }, [wearing]);

  // 入口頁按「穿這套」帶進來的推薦穿搭,直接套上人形
  useEffect(() => {
    if (initialOutfit) { dirtyRef.current = true; setWearing(toStudio(initialOutfit)); setAdjusting(null); setDaily(initialDaily); }
  }, [initialOutfit]);   // eslint-disable-line react-hooks/exhaustive-deps -- 理由跟著那一套走,只在換一套帶進來時換

  // 記住身上這套:進頁面先從 localStorage 還原(入口頁帶進來的優先),之後只要使用者動過就存。
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || !items.length) return;
    restoredRef.current = true;
    if (initialOutfit) return;
    const next = {};
    for (const [slot, id] of Object.entries(readWearing(closet))) {
      const item = items.find((existing) => existing.id === id);
      if (item) next[slotOf(item)] = item;
    }
    if (Object.keys(next).length) setWearing(next);
  }, [items, initialOutfit, closet]);
  useEffect(() => {
    if (dirtyRef.current) writeWearing(closet, wearing);
  }, [wearing, closet]);

  const fitOf = useCallback((item) => (item && fits[item.id]) || DEFAULT_FIT, [fits]);
  /* 層次(2026-10-09 本人:「上下疊穿的問題」)。槽位的層次是固定的(外套蓋上衣、上衣蓋褲子),但模特兒穿著拍的商品照
     會帶到手、袖口、上半身,固定的順序怎麼排都會穿幫;上衣要紮進褲子也是反過來。所以每件可以自己往前、往後一層,
     記在這件的微調裡(fit.z,跟位置大小一樣以衣服 id 為鍵)。沒調過就照槽位 */
  const layerOf = useCallback((slot, item) => {
    const z = fitOf(item).z;
    return typeof z === "number" ? z : SLOT_STYLE[slot].z;
  }, [fitOf]);

  // 收藏、微調寫入時一律拿 localStorage 的現值當底(read-modify-write),不拿 state:同步剛寫進來、還沒重讀,
  // 或同一台開了兩個分頁時,state 可能比 localStorage 舊,直接寫回去會把別台的收藏、微調蓋掉,
  // 下一次合併就被當成「這台刪了」。寫完通知同步(5 秒後推)。
  const writeFit = useCallback((itemId, patch) => {
    const current = readFits();
    // 舊版存的微調是以舊槽位為底的:先換算成新版(畫面上的位置大小不變)再改,寫回去一律是新版(v: 2)
    const resolved = fitBaseRef.current?.(itemId, current[itemId]);
    if (!resolved) return;   // 不在人台上的衣服沒有底框可以對,不寫
    const { fit: base, at } = resolved;
    // at:寫入當下的底框,之後底框變了(圖量到了、換裝置)照它補回來,位置大小不跑
    const merged = { ...DEFAULT_FIT, ...base, ...(typeof patch === "function" ? patch(base) : patch), v: FIT_VERSION, at };
    const next = { ...current, [itemId]: merged };
    if (merged.dx === 0 && merged.dy === 0 && merged.scale === 1 && merged.rot === 0 && merged.z == null) delete next[itemId];
    try { localStorage.setItem(FIT_KEY, JSON.stringify(next)); } catch { /* 存不了就只在這次畫面上生效 */ }
    setFits(next);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
  }, []);

  // 衣架分頁的書籤底線:跟衣櫃目錄同一支(useIndexIndicator)
  const rackNavRef = useRef(null);
  const rackLineRef = useRef(null);

  const wardrobeByType = useMemo(() => {
    const groups = Object.create(null);   // 沒有原型:分類寫成 constructor 這種字也不會撞到 Object 的方法(破壞測試)
    for (const slot of Object.keys(SLOT_STYLE)) groups[slot] = [];
    for (const item of items) groups[slotOf(item)]?.push(item);
    for (const slot of Object.keys(groups)) groups[slot].sort((a, b) => Number(Boolean(b.wishlist)) - Number(Boolean(a.wishlist)));
    return groups;
  }, [items]);

  const wornItems = Object.values(wearing).filter(Boolean);
  // 衣架現在要列的:搜尋中 = 整個衣架裡對得上的(照分頁順序排),否則 = 這一類
  const activeTab = RACK_TABS.find((tab) => tab.id === stripType) || RACK_TABS[0];
  const tabCount = (tab) => tab.slots.reduce((sum, slot) => sum + (wardrobeByType[slot]?.length || 0), 0);
  // 停在的那格沒有衣服就換到第一個有衣服的(2026-10-25 新訪客實測:只加了一件裙子,衣架停在「上衣 0／這一類還沒有單品」)。
  // 空的分頁不會出現在分頁列,所以不會蓋掉使用者自己點的選擇
  useEffect(() => {
    if (tabCount(activeTab)) return;
    const first = RACK_TABS.find((tab) => tabCount(tab));
    if (first) setStripType(first.id);
  }, [wardrobeByType]);   // eslint-disable-line react-hooks/exhaustive-deps
  // 一段 = 一個槽位;一格裡超過一類有衣服(配件、鞋襪)才加小標題。搜尋時整個衣架一段、不分
  const rackSections = rackSearching
    ? [{ slot: null, items: RACK_TABS.flatMap((tab) => tab.slots).flatMap((slot) => (wardrobeByType[slot] || []).filter((item) => itemMatches(item, rackQuery))) }]
    : (() => {
      const filled = activeTab.slots.filter((slot) => wardrobeByType[slot]?.length);
      return filled.map((slot) => ({ slot: filled.length > 1 ? slot : null, items: wardrobeByType[slot] }));
    })();
  const rackItems = rackSections.flatMap((section) => section.items);
  // 分頁換了、件數變了、身上穿的變了(小點會讓分頁變寬)都要重量
  const rackTabsKey = RACK_TABS.map((tab) => `${tab.id}:${tabCount(tab)}:${tab.slots.some((slot) => wearing[slot]) ? 1 : 0}`).join("|");
  useIndexIndicator(rackNavRef, rackLineRef, [stripType, rackTabsKey]);
  const fullImage = useFullImages(wornItems);   // 人台上的用原圖(自己加的衣服清單裡是縮圖)

  /* ---------- 幾何:一件衣服在人台上的框(px) ---------- */
  // 身形量好了就照 src/dollLayout.js 的同一把尺擺(肩線對肩、腰線對腰、鞋底踩地);量不到照舊版槽位 contain。
  // 選取框、命中測試、✕ 都以這個框為準;縮放旋轉以框的中心為軸。框通常跟圖同比例,長褲太長時只壓高度(圖跟著拉伸,object-fit: fill)。
  // 這張圖量過就用;還沒量(縮圖剛換成原圖)先沿用這件上次量到的,不用先藏起來
  const shapeKnown = (slot, item) => {
    const shape = cachedShape(slot, fullImage(item));
    if (shape !== undefined) { lastShapeRef.current.set(`${slot}|${item.id}`, shape); return true; }
    return lastShapeRef.current.has(`${slot}|${item.id}`);
  };
  const shapeOf = (slot, item) => {
    const shape = cachedShape(slot, fullImage(item));
    return shape !== undefined ? shape : (lastShapeRef.current.get(`${slot}|${item.id}`) ?? null);
  };
  const placementOf = (slot, item) => placeGarment(slot, shapeOf(slot, item), natSizes[item.id], fits[item.id]);
  fitBaseRef.current = (itemId, raw) => {
    const entry = Object.entries(wearing).find(([, worn]) => worn?.id === itemId);
    if (!entry) return null;
    const [slot, item] = entry;
    const shape = shapeOf(slot, item), nat = natSizes[itemId];
    return { fit: effectiveFit(slot, raw, shape, nat), at: anchorOf(slot, shape, nat) };
  };
  const contentGeometry = (slot, item) => {
    const stage = stageRef.current;
    // 圖載入失敗的拿不到原始尺寸:照舊版槽位的框(placeGarment 量不到時就是這個框),✕ 和點選才找得到它。
    // 舊版直接回 null,壞圖穿在身上卻沒有 ✕、也點不到,脫不掉(2026-10-20 實測)
    if (!stage || (!natSizes[item.id] && !broken.has(fullImage(item)))) return null;
    const rect = stage.getBoundingClientRect();
    const p = placementOf(slot, item);
    const kx = rect.width / DOLL.w, ky = rect.height / DOLL.h;
    return {
      rect,
      cx: p.cx * kx, cy: p.cy * ky,
      cw: p.w * kx, ch: p.h * ky,
      scale: p.scale, rot: p.rot,
      boxW: p.w * kx,
      placement: p,
    };
  };

  /* ---------- 像素命中測試:點到哪一件? ---------- */
  const alphaAt = (item, nx, ny) => {
    // nx/ny 為 0~1 的內容座標;查原圖 alpha,快取 canvas 免得每次重畫
    let ctx = alphaCache.current.get(item.id);
    if (ctx === undefined) {
      ctx = null;
      const img = stageRef.current?.querySelector(`img[data-item="${item.id}"]`);
      // 還沒載入完先當不透明、不快取:✕ 的位置在畫面一出來就會問,這時快取成 null 會一直讀不到(2026-10-19)
      if (!img || !img.complete || !img.naturalWidth) return 255;
      try {
        // 縮到長邊 256px 就夠判斷有沒有衣服:原圖大小(約 1400×1300)每件 7MB,穿過的全留著,
        // 隨機 25 套多吃 120MB,手機 Safari 會爆(2026-10-19 驗收)
        const k = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
        const c = canvas.getContext("2d", { willReadFrequently: true });
        c.drawImage(img, 0, 0, canvas.width, canvas.height);
        c.getImageData(0, 0, 1, 1);      // 先讀一次,若跨域污染會在這裡丟例外
        ctx = c;
      } catch { ctx = null; }
      alphaCache.current.set(item.id, ctx);
    }
    if (!ctx) return 255;                  // 讀不到就當不透明,退化成矩形判定
    const x = Math.round(nx * (ctx.canvas.width - 1));
    const y = Math.round(ny * (ctx.canvas.height - 1));
    if (x < 0 || y < 0 || x >= ctx.canvas.width || y >= ctx.canvas.height) return 0;
    return ctx.getImageData(x, y, 1, 1).data[3];
  };

  const hitTest = (clientX, clientY) => {
    const entries = Object.entries(wearing)
      .filter(([, item]) => item)
      .sort((a, b) => layerOf(b[0], b[1]) - layerOf(a[0], a[1]));   // 由上層往下找(含自己調過的層次)
    for (const [slot, item] of entries) {
      const g = contentGeometry(slot, item);
      if (!g) continue;
      const px = clientX - g.rect.left, py = clientY - g.rect.top;
      // 逆旋轉(以內容中心為軸),再逆縮放,映回內容座標
      const rad = (-(g.rot) * Math.PI) / 180;
      const dx0 = px - g.cx, dy0 = py - g.cy;
      const rx = dx0 * Math.cos(rad) - dy0 * Math.sin(rad);
      const ry = dx0 * Math.sin(rad) + dy0 * Math.cos(rad);
      const nx = rx / (g.cw * g.scale) + 0.5;
      const ny = ry / (g.ch * g.scale) + 0.5;
      if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
      if (alphaAt(item, nx, ny) > 12) return slot;
    }
    return null;
  };

  /* ---------- 舞台指標事件:選取 / 移動 / 縮放 / 旋轉 ---------- */
  const beginDrag = (event, mode, slot) => {
    const item = wearing[slot];
    const g = contentGeometry(slot, item);
    if (!g) return;
    const { fit, base } = g.placement;
    dragRef.current = {
      mode, slot, itemId: item.id,
      startX: event.clientX, startY: event.clientY,
      base: { ...fit },
      // 底框(沒拖過時)的中心,人台的 %:拖曳時把中心限制在框內
      baseCenter: { x: ((base.x + base.w / 2) / DOLL.w) * 100, y: ((base.y + base.h / 2) / DOLL.h) * 100 },
      center: { x: g.rect.left + g.cx, y: g.rect.top + g.cy },
      rect: g.rect,
    };
    stageRef.current?.setPointerCapture(event.pointerId);
  };

  const onStagePointerDown = (event) => {
    if (event.target.dataset?.handle) {
      // 手把:縮放或旋轉
      if (!adjusting || !wearing[adjusting]) return;
      beginDrag(event, event.target.dataset.handle === "rotate" ? "rotate" : "scale", adjusting);
      event.preventDefault();
      return;
    }
    const hit = hitTest(event.clientX, event.clientY);
    if (hit) {
      setAdjusting(hit);
      beginDrag(event, "move", hit);
      event.preventDefault();
    } else {
      setAdjusting(null);
    }
  };

  const onStagePointerMove = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.mode === "move") {
      // 衣服只能在框裡拖(2026-10-09 本人):中心留在框內 4%–96%,不會拖到框外、蓋到下面的按鈕
      const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
      const dx = drag.base.dx + ((event.clientX - drag.startX) / drag.rect.width) * 100;
      const dy = drag.base.dy + ((event.clientY - drag.startY) / drag.rect.height) * 100;
      writeFit(drag.itemId, {
        dx: clamp(dx, 4 - drag.baseCenter.x, 96 - drag.baseCenter.x),
        dy: clamp(dy, 4 - drag.baseCenter.y, 96 - drag.baseCenter.y),
      });
    } else if (drag.mode === "scale") {
      const d0 = Math.hypot(drag.startX - drag.center.x, drag.startY - drag.center.y) || 1;
      const d1 = Math.hypot(event.clientX - drag.center.x, event.clientY - drag.center.y);
      writeFit(drag.itemId, { scale: clampScale(drag.base.scale * (d1 / d0)) });
    } else if (drag.mode === "rotate") {
      const a0 = Math.atan2(drag.startY - drag.center.y, drag.startX - drag.center.x);
      const a1 = Math.atan2(event.clientY - drag.center.y, event.clientX - drag.center.x);
      let rot = (drag.base.rot || 0) + deg(a1 - a0);
      // 貼齊:接近 0/90/180/270 度時吸附,方便轉回正
      const snap = [0, 90, 180, -90, -180].find((s) => Math.abs(rot - s) < 4);
      if (snap !== undefined) rot = snap;
      writeFit(drag.itemId, { rot });
    }
  };

  const endDrag = (event) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try { stageRef.current?.releasePointerCapture(event.pointerId); } catch { /* 已釋放 */ }
  };

  const onStageWheel = (event) => {
    const item = adjusting && wearing[adjusting];
    if (!item) return;
    event.preventDefault();
    writeFit(item.id, (base) => ({ scale: clampScale(base.scale + (event.deltaY < 0 ? 0.05 : -0.05)) }));
  };
  // React 的 onWheel 一律是 passive:preventDefault 擋不住,調整時滾一下衣服縮放、整頁也跟著捲,console 還會報錯
  // (2026-10-20 實測:滾 3 下頁面捲了 360px)。改掛原生、非 passive 的監聽;沒在調整時不擋,滾輪照常捲頁面
  const wheelRef = useRef(onStageWheel);
  wheelRef.current = onStageWheel;
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;
    const onWheel = (event) => wheelRef.current(event);
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, []);

  const resetFit = (item) => {
    if (!item) return;
    const next = readFits();
    delete next[item.id];
    try { localStorage.setItem(FIT_KEY, JSON.stringify(next)); } catch { /* 同上 */ }
    setFits(next);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
  };

  /* ---------- 穿脫 / 隨機 / 收藏 ---------- */
  // 衣架:點一下穿上(或脫掉),點兩下看這件的資訊。第二下先把第一下的穿脫和那筆復原紀錄收回,再打開單品頁,
  // 所以點兩下不會改到身上這套。手機和滑鼠都用同一套計時(iOS 不會穩定送 dblclick)。
  const lastTapRef = useRef({ id: null, at: 0, before: null });
  const tapRackItem = (item) => {
    const now = Date.now();
    const last = lastTapRef.current;
    if (onOpenItem && last.id === item.id && now - last.at < 350) {
      lastTapRef.current = { id: null, at: 0, before: null };
      setWearing(last.before);
      setPast((stack) => stack.slice(1));
      onOpenItem(item.id);
      return;
    }
    lastTapRef.current = { id: item.id, at: now, before: wearing };
    toggleWear(item);
  };

  const toggleWear = (item) => {
    pushHistory(wearing); dirtyRef.current = true;
    setWearing((current) => {
      const slot = slotOf(item);
      const removing = current[slot]?.id === item.id;
      if (removing && adjusting === slot) setAdjusting(null);
      return putOn(current, slot, removing ? null : item);
    });
  };

  // 隨機一套:有天氣(推薦過一次、或背景抓到了)就避開跟今天差太多的;還沒抓到不等,完全隨機(審查 F27)。
  // 只用這個衣櫃的衣服(2026-10-26 本人:「我的衣櫃」只用自己的,不跟示範衣櫃借;衣服不夠一套就只穿得到有的那幾件)
  const randomize = () => {
    const next = toStudio(randomOutfit(items, weatherRef.current));
    setAdjusting(null);
    pushHistory(wearing); dirtyRef.current = true;
    setWearing(next);
    setDaily(null);
  };

  // 換單品(「換成黑色襯衫」):只在這個衣櫃裡找
  const findSwap = (spec, wearLog, excludeId = null) => findItemForSwap(items, spec, wearLog, excludeId);

  /* ---------- 今日推薦(天氣 + 規則引擎)與穿著紀錄 ---------- */
  const [daily, setDaily] = useState(() => (initialOutfit ? initialDaily : null));   // { weather, reasons } | { error }
  const [dailyBusy, setDailyBusy] = useState(false);
  // 「已記錄」直接看穿著紀錄:身上每一件今天都記過才算。舊版是一個布林,只有今日推薦和「換成…」會清,
  // 用隨機、衣架、復原、收藏、脫掉換了衣服,按鈕還卡在「已記錄」而且按不下去,真正穿出門的那套記不進去
  // (2026-10-02 F14)。看紀錄而不是記在元件裡:重新整理、另一台記過、換頁再回來都對;隔天自然又能按。
  const [wornDates, setWornDates] = useState(readWearLog);

  // 衣櫃重讀過(別台刪掉、隱藏、改了名稱或分類):身上這套和復原紀錄逐件換成新的物件;
  // 不見了或分類改了的拿掉,免得人台穿著已經刪掉的衣服,還被寫進收藏和穿著紀錄。沒變就不動 state。
  useEffect(() => {
    // 衣服變多了(剛新增一件),舊的「還沒有下身」可能已經不成立,不要一直掛著(審查 F18)。
    // 只看件數變多:同步重讀衣櫃也會換一份新的 items,那時「抓不到天氣」這種錯還要留著給人看
    // 加完第一件那句「還差下身 1 件」(App firstLook,daily.first)也一樣:補了一件就不一定還差(2026-10-26 驗收)
    if (items.length > itemCountRef.current) setDaily((current) => (current?.error || current?.first ? null : current));
    itemCountRef.current = items.length;
    const byId = new Map(items.map((item) => [item.id, item]));
    const remap = (outfit) => {
      let changed = false;
      const next = {};
      for (const [slot, item] of Object.entries(outfit || {})) {
        if (!item) continue;
        const fresh = byId.get(item.id);
        if (!fresh || slotOf(fresh) !== slot) { changed = true; continue; }
        if (fresh !== item) changed = true;
        next[slot] = fresh;
      }
      return changed ? next : outfit;
    };
    setWearing((current) => remap(current));
    // Look 卡只在卡上的衣服不見了、分類改了或換了圖才換(別的衣服改名、同步重讀衣櫃不算),不然每次同步都重新合成、閃一下;
    // 換了就連卡片上的品名一起重寫,下載的圖不會列出圖裡沒有的衣服。卡上的都沒了就關掉,不顯示「合成失敗」。
    setCard((current) => {
      if (!current) return current;
      let changed = false;
      const outfit = {};
      for (const [slot, piece] of Object.entries(current.outfit || {})) {
        if (!piece) continue;
        const fresh = byId.get(piece.id);
        if (!fresh || slotOf(fresh) !== slot) { changed = true; continue; }
        if (fresh.image !== piece.image) changed = true;
        outfit[slot] = fresh.image !== piece.image ? fresh : piece;
      }
      if (!changed) return current;
      const names = Object.values(outfit).map((piece) => piece.name).filter(Boolean);
      if (!names.length) return null;
      return { ...current, outfit, caption: { ...current.caption, items: names.join(" · ") } };
    });
    setPast((stack) => {
      const next = stack.map(remap);
      return next.every((outfit, index) => outfit === stack[index]) ? stack : next;
    });
  }, [items]);
  // 身上那格沒了:鎖和選取也跟著放掉
  useEffect(() => {
    setLocks((current) => {
      const kept = Object.fromEntries(Object.entries(current).filter(([slot]) => wearing[slot]));
      return Object.keys(kept).length === Object.keys(current).length ? current : kept;
    });
    setAdjusting((slot) => (slot && !wearing[slot] ? null : slot));
  }, [wearing]);

  // 別台的收藏、微調、穿著紀錄同步進來時,從 localStorage 重讀。舊版靠整頁重新整理,會把正在打的指令、
  // 剛推薦的理由、人台上這套一起清掉,為了擋又疊了好幾層「忙碌時延後」,每層都帶出新的時序問題(2026-10-02)。
  useEffect(() => {
    const keep = (fresh) => (current) => (JSON.stringify(current) === JSON.stringify(fresh) ? current : fresh);
    const onSynced = (event) => {
      if (!event.detail?.keysChanged) return;
      setLooks(keep(readLooks()));
      setFits(keep(readFits()));
      setWornDates(keep(readWearLog()));
    };
    window.addEventListener("wardrobe-synced", onSynced);
    return () => window.removeEventListener("wardrobe-synced", onSynced);
  }, []);
  const today = new Date().toLocaleDateString("sv");
  const recorded = wornItems.length > 0 && wornItems.every((item) => wornDates[item.id] === today);
  const weatherRef = useRef(null);               // 快取,同一次瀏覽不重抓
  // 背景先抓一次天氣:「隨機一套」要用,但不擋畫面;抓不到就算了,隨機照舊
  useEffect(() => {
    let alive = true;
    if (!weatherRef.current && initialDaily?.weather) weatherRef.current = initialDaily.weather;
    if (!weatherRef.current) fetchWeather().then((weather) => { if (alive && !weatherRef.current) weatherRef.current = weather; }).catch(() => {});
    return () => { alive = false; };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // 今日推薦、「照場合挑」、「再正式一點」、「上衣留著其他重挑」全走這一條;差別只在帶進來的參數:
  //   intent      場合意圖(null=純看天氣);會記成 lastIntent 給下一句「再…一點」「再推薦一套」接著用
  //   pin         「面試要穿襯衫」:整套挑完再把指定那格釘成指定單品
  //   unknownRaw  沒學過的詞:不死路,照天氣挑一套並老實說
  //   useLocks    鎖住的槽位:把身上那件當固定,引擎圍著它配
  //   notes       要一起講給使用者聽的話(例如「已經最正式了」)
  const shownRef = useRef([]);   // 最近三次推薦各自的單品 id
  const lastRainOnlyRef = useRef(false);   // 上一次推薦是不是「只說下雨、身上這套留著」
  //   rainOnly    只說「下雨」:身上這套留著,只換怕雨的(rainOnlySlots 決定放開哪幾格)
  const runRecommend = async (intent = null, pin = null, unknownRaw = null, useLocks = locks, notes = [], rainOnly = false) => {
    setDailyBusy(true);
    try {
      if (!weatherRef.current) weatherRef.current = await fetchWeather();
      // 等天氣、語音辨識的這段時間可能自己換過衣服:用現在身上的,不用按下去那一刻的(保留身上這套時特別看得出來)
      const wearing = wearingRef.current;
      const weather = weatherFor(weatherRef.current, intent);   // 打「明天」或晚上:看下一個白天
      const wearLog = readWearLog();
      const lockedStudio = {};
      for (const slot of Object.keys(useLocks)) if (wearing[slot]) lockedStudio[slot] = wearing[slot];
      const userLocked = Object.keys(lockedStudio);
      // 只說「下雨」:放開的格子以外全鎖住,身上沒穿的格子鎖成空的,引擎才不會順手加一條項鍊、一件敞開的球衣
      const rain = rainOnly ? rainOnlySlots(intent, wearing, weather, items) : null;
      const rainSlots = rain?.release || null;
      if (rainSlots) for (const [slot, item] of Object.entries(wearing)) if (item && !rainSlots.includes(slot)) lockedStudio[slot] = item;
      const locked = toEngineLocks(lockedStudio);
      if (rainSlots) {
        for (const part of ["wholebody_up", "shoes", "socks", "bag", "eyewear", "wrist", "belt", "necklace", "ring", "accessories_up"]) {
          if (!locked[part] && !rainSlots.includes(part)) locked[part] = null;
        }
      }
      // 最近三次推薦出現過的往後排:「再推薦一套」才不會換來換去還是那幾件
      const avoid = new Map();
      for (const ids of shownRef.current) for (const id of ids) avoid.set(id, (avoid.get(id) || 0) + 1);
      // 只用這個衣櫃的衣服配;不夠一套時引擎回「還差上衣 1 件就能配」(2026-10-26 起不再跟示範衣櫃借)
      const result = recommendOutfit(items, weather, wearLog, intent, locked, avoid, readTaste());
      if (result.error) { setDaily({ error: result.error }); return; }
      // 襪子跟著鞋留著;怕雨的鞋換成拖鞋時才脫
      if (rainSlots && result.outfit.socks && result.outfit.shoes?.tags?.includes("slides") && result.outfit.shoes.id !== wearing.shoes?.id) {
        result.reasons.push(`換成拖鞋,「${result.outfit.socks.name}」先脫掉`);
        delete result.outfit.socks;
      }
      const after = toStudio(result.outfit);
      if (lockedStudio.shirt && lockedStudio.upperbody) after.shirt = lockedStudio.shirt;
      // 沒東西要換(再按一次「下雨」、身上本來就不怕雨):不記成一次推薦、不多存一步復原
      const unchanged = Boolean(rainSlots) && [...new Set([...Object.keys(wearing), ...Object.keys(after)])]
        .every((slot) => slot === "carry" || wearing[slot]?.id === after[slot]?.id);
      if (!unchanged) {
        noteRecommendation(result.outfit, result.recalled);
        shownRef.current = [Object.values(result.outfit).filter(Boolean).map((item) => item.id), ...shownRef.current].slice(0, 3);
      }
      track("用過推薦", { 來源: intent ? "指令" : "今日推薦" });   // 漏斗(2026-10-21)
      // 眼鏡、手錶、配件現在引擎也會挑(2026-10-06);這次沒挑到的那格,身上有就留著,別每次推薦都被脫掉。
      // 但這句話講了不要的那格(「不要戴眼鏡」)就不放回去
      const dropped = new Set((intent?.exclude || []).filter((ex) => ex.whole).map((ex) => ex.slot));
      for (const slot of ["eyewear", "wrist", "belt", "necklace", "ring", "accessories_up", "carry"]) if (wearing[slot] && !result.outfit[slot] && !dropped.has(slot)) result.outfit[slot] = wearing[slot];
      if (notes.length) result.reasons.unshift(...notes);
      // 「不要短褲」碰到鎖住的短褲:引擎放掉那個鎖(result.unlocked),就不能再寫「鎖住沒動」
      const released = new Set(result.unlocked || []);
      const lockedLabels = userLocked
        .filter((slot) => !dropped.has(slot) && !released.has(slot) && !(slot === "shirt" && released.has("upperbody")))
        .map((slot) => SLOT_LABEL[slot]);
      if (lockedLabels.length) result.reasons.push(`鎖住沒動:${lockedLabels.join("、")}`);
      if (rainSlots) {
        // 鞋和包怕雨被換掉,引擎自己會講(「帆布、真皮的鞋先收著」);上衣、褲子、外套怕雨(針織、真皮、燈芯絨)要另外講
        for (const slot of ["upperbody", "shirt", "lowerbody", "dress", "wholebody_up"]) {
          const before = wearing[slot];
          if (!before || !rainSlots.includes(slot) || after[slot]?.id === before.id) continue;
          // 怕雨的襯衫換成 T 恤會換到上衣格(反過來也是):那一格本來空著的話,算是換成它
          const swapIn = after[slot] || (slot === "shirt" && !wearing.upperbody ? after.upperbody : slot === "upperbody" && !wearing.shirt ? after.shirt : null);
          result.reasons.push(swapIn ? `「${before.name}」怕雨,換成「${swapIn.name}」` : `「${before.name}」怕雨,先脫掉`);
        }
        for (const slot of rain.stuck) {
          if (!userLocked.includes(slot)) result.reasons.push(`「${wearing[slot].name}」怕雨,不過櫃裡沒有不怕雨的${SLOT_LABEL[slot]},先穿著`);
        }
        const keptSlots = ["upperbody", "shirt", "wholebody_up", "lowerbody", "dress", "shoes", "bag"]
          .filter((slot) => wearing[slot] && !rainSlots.includes(slot) && !rain.stuck.includes(slot) && !userLocked.includes(slot));
        // 自己加的衣服沒標怕不怕雨(rainOk 沒有或 null),引擎當成不怕:不能說成「沒有怕雨的」,要講去哪裡標(單品頁「怕雨嗎」,2026-11-03 起)
        const unmarked = keptSlots.some((slot) => wearing[slot].rainOk == null);
        if (keptSlots.length && !unchanged) result.reasons.push(`其他幾件留著沒換:${keptSlots.map((slot) => SLOT_LABEL[slot]).join("、")}`);
        else if (unchanged) {
          result.reasons.push(unmarked ? "沒認出怕雨的,留著沒換;自己加的衣服還分不出怕不怕雨,到衣櫃點開那件、在「怕雨嗎」標了才會換" : rain.stuck.length ? "其他幾件不怕雨,留著沒換" : "身上這套沒有怕雨的,留著沒換");
        }
      }
      if (unknownRaw) {
        result.reasons.push(`「${unknownRaw}」我還沒學過,這套是純照天氣挑的;想更準可以說場合(約會、上班、看球賽)、色系(全黑、大地色)或「換成白色襯衫」`);
      }
      if (pin) {
        const found = findSwap(pin, wearLog);
        if (found) {
          result.outfit = Object.fromEntries(Object.entries(putOn(result.outfit, found.item.part, found.item)).filter(([, item]) => item));   // 放進它自己的格子(見上面換單品)
          const asked = askedLabel(pin, SLOT_LABEL[pin.slot]);
          result.reasons.push(found.exact
            ? `照你指定換上「${found.item.name}」`
            : `你指定的${asked}櫃裡沒有,先用最接近的「${found.item.name}」`);
        }
      }
      lastIntentRef.current = intent;
      lastRainOnlyRef.current = Boolean(rainSlots);
      setAdjusting(null);
      if (!unchanged) { pushHistory(wearing); dirtyRef.current = true; }
      // 引擎照部位排 → 換成人台的格子;上衣、襯衫都鎖著的話,引擎只管上衣,鎖住的襯衫放回去
      const studioOutfit = toStudio(result.outfit);
      if (lockedStudio.shirt && lockedStudio.upperbody) studioOutfit.shirt = lockedStudio.shirt;
      setWearing(studioOutfit);
      setDaily({
        weather, reasons: result.reasons, details: result.details || [],
        understood: unknownRaw ? `沒學過「${unknownRaw}」,先照天氣挑` : (intent?.understood || null),
        sticky: Boolean(intent?.understood),   // 這個場合會被「再推薦一套」沿用,所以給一個 ✕ 可以清掉
      });
    } catch (cause) {
      console.warn("weather failed", cause);
      if (intent?.raw) setOccasion(intent.raw);   // 沒配成:那句話放回框裡,不用重打
      setDaily({ error: "抓不到天氣資料,檢查一下網路再試" });
    } finally {
      setDailyBusy(false);
    }
  };

  const recommendToday = () => runRecommend(null);
  const recommendAgain = () => runRecommend(lastIntentRef.current);   // 「再推薦一套」要記得上次的場合,不能弄丟
  // 換城市:天氣快取作廢;畫面上正顯示「照天氣配的」那套,就照新城市的天氣重配(不然天氣和衣服對不上)
  const cityChangeRef = useRef(null);
  // 剛剛只說「下雨」(身上這套留著,lastRainOnlyRef):換城市也只照新天氣補外套、換怕雨的,不整套重抽;「再推薦一套」照舊整套換
  cityChangeRef.current = () => {
    weatherRef.current = null;
    if (daily?.weather && !dailyBusy) runRecommend(lastIntentRef.current, null, null, locks, [], lastRainOnlyRef.current);
  };
  useEffect(() => {
    const onCity = () => cityChangeRef.current();
    window.addEventListener("wardrobe-city-change", onCity);
    return () => window.removeEventListener("wardrobe-city-change", onCity);
  }, []);
  // 說過「面試」之後想回到純看天氣:點場合標籤的 ✕。身上這套和鎖住的都不動,只是下一套不再沿用(審查 F26)
  const clearIntent = () => {
    lastIntentRef.current = null;
    setDaily((current) => current && { ...current, understood: "場合清掉了,下一套照天氣挑", sticky: false });
  };
  const clearIntentButton = (
    <button type="button" className="studio-intent-clear" onClick={clearIntent} aria-label="清掉這個場合,下一套照天氣挑" title="清掉這個場合,下一套照天氣挑">
      <X size={12} weight="bold" aria-hidden="true" />
    </button>
  );

  const undo = () => {
    if (!past.length) { setDaily({ understood: "復原", reasons: ["沒有上一步了"] }); return; }
    const [previous, ...rest] = past;
    setPast(rest);
    dirtyRef.current = true;
    setAdjusting(null);
    setWearing(previous);
    setDaily({ understood: "復原", reasons: [`回到上一套(還可以再退 ${rest.length} 步)`] });
  };

  const toggleLock = (slot) => {
    setLocks((current) => {
      const next = { ...current };
      if (next[slot]) delete next[slot]; else next[slot] = true;
      return next;
    });
  };

  // 換掉一格、其他不動:把其他幾格當成鎖住,讓推薦引擎在這一格挑最搭的(看配色、風格、天氣、場合),身上原本那件排除
  const swapToMatch = async (slot) => {
    setDailyBusy(true);
    try {
      if (!weatherRef.current) weatherRef.current = await fetchWeather().catch(() => null);
      const weather = weatherRef.current || MILD_DAY;
      const lockedStudio = {};
      for (const key of ["upperbody", "shirt", "lowerbody", "dress", "wholebody_up", "shoes", "socks", "bag"]) if (key !== slot && wearing[key]) lockedStudio[key] = wearing[key];
      // 換上衣時身上的襯衫不算鎖(引擎會把它當上衣、整件不換);換襯衫時身上的上衣也一樣
      if (slot === "upperbody" || slot === "shirt") { delete lockedStudio.upperbody; delete lockedStudio.shirt; }
      if (slot === "dress") for (const key of BODY_SLOTS) delete lockedStudio[key];   // 穿著上衣＋褲子時說「換一件洋裝」:那兩件會被換掉,不算鎖
      const engineSlot = slot === "shirt" ? "upperbody" : slot;
      const avoid = new Map(wearing[slot] ? [[wearing[slot].id, 99]] : []);
      // 換洋裝:只在洋裝裡挑,不要引擎改配成上衣＋褲子
      const pool = slot === "dress" ? items.filter((item) => item.part !== "upperbody" && item.part !== "lowerbody") : items;
      const result = recommendOutfit(pool, weather, readWearLog(), lastIntentRef.current, toEngineLocks(lockedStudio), avoid, readTaste());
      const next = result.outfit?.[engineSlot];
      const label = SLOT_LABEL[slot];
      if (!next || next.id === wearing[slot]?.id) { setDaily({ understood: `櫃裡沒有別的${label}可以換`, did: true }); return; }
      const nextSlot = slotOf(next);
      setAdjusting(null);
      pushHistory(wearing); dirtyRef.current = true;
      setWearing((current) => putOn(current, nextSlot, next));
      noteRecommendation(putOn(wearing, nextSlot, next));
      setDaily({ understood: `換上「${next.name}」`, did: true, reasons: ["配著身上其他幾件挑的"] });
    } finally {
      setDailyBusy(false);
    }
  };

  // 洋裝脫掉以後只剩半套、或什麼都沒有:配著身上其他幾件把上衣、下身補齊(2026-12-23 驗收:「換成白色襯衫」人台只剩襯衫)。
  // base:脫掉洋裝之後的那套
  const dressOff = async (base, understood, notes = []) => {
    setDailyBusy(true);
    try {
      if (!weatherRef.current) weatherRef.current = await fetchWeather().catch(() => null);
      const weather = weatherRef.current || MILD_DAY;
      const kept = Object.fromEntries(Object.entries(base).filter(([, item]) => item));
      const result = recommendOutfit(items.filter((item) => item.part !== "dress"), weather, readWearLog(), lastIntentRef.current, toEngineLocks(kept), null, readTaste());
      const missing = [!base.upperbody && !base.shirt && "upperbody", !base.lowerbody && "lowerbody"].filter(Boolean);
      const added = missing.map((part) => result.outfit?.[part]).filter(Boolean);
      const next = added.reduce((outfit, item) => putOn(outfit, slotOf(item), item), base);
      const lacks = missing.filter((part) => !added.some((item) => item.part === part)).map((part) => SLOT_LABEL[part]);
      setAdjusting(null);
      pushHistory(wearing); dirtyRef.current = true;
      setWearing(next);
      noteRecommendation(next);
      setDaily({ understood, did: true, reasons: [...notes, `洋裝脫掉了${added.length ? `,配上${added.map((item) => `「${item.name}」`).join("和")}` : ""}${lacks.length ? `;櫃裡還沒有${lacks.join("、")}可以配` : ""}`] });
    } finally {
      setDailyBusy(false);
    }
  };

  // 把輸入框那句話分四路:整套(場合)/換單品/脫一件/聽不懂。換和脫只動那一格,其他衣服不動。
  // text 參數給語音用:辨識完直接送,不等 setOccasion 的非同步狀態。
  const handleRequest = (text = occasion) => {
    const req = parseRequest(text);
    if (!req) return;
    markTried();
    // 送出就清空(2026-11-06):字留在框裡、「照這句挑」還亮著,看起來像還沒送。聽不懂的留著,方便改
    if (req.kind !== "unknown") setOccasion("");
    // 句子裡講「襯衫」、要留著/解鎖/脫掉的是上衣那格:改成襯衫格(換單品不用改,找到的那件自己會放進襯衫格)
    if (req.slot === "upperbody" && /襯衫/.test(req.raw || text) && ["keep", "unlock", "remove"].includes(req.kind)) req.slot = "shirt";

    if (req.kind === "undo") { undo(); return; }

    if (req.kind === "unlock") {
      if (req.slot) setLocks((current) => { const next = { ...current }; delete next[req.slot]; return next; });
      else setLocks({});
      setDaily({ understood: req.slot ? `解鎖${SLOT_LABEL[req.slot]}` : "全部解鎖", reasons: ["之後重挑會一起換"] });
      return;
    }

    if (req.kind === "keep") {
      const label = SLOT_LABEL[req.slot];
      if (!wearing[req.slot]) { setDaily({ understood: `鎖住${label}`, reasons: [`身上沒穿${label},沒東西可以留`] }); return; }
      const nextLocks = { ...locks, [req.slot]: true };
      setLocks(nextLocks);
      if (req.reroll) { runRecommend(lastIntentRef.current, null, null, nextLocks); return; }
      setDaily({ understood: `鎖住${label}`, reasons: [`「${wearing[req.slot].name}」留著,之後重挑不會動;說「其他重挑」或按「再推薦一套」換其他的`] });
      return;
    }

    if (req.kind === "adjust") {
      // req.base:這句自己也講了場合(「上課,舒服一點」),就接在這句上;沒講才接上一句
      const { intent, notes } = adjustIntent(req.base || lastIntentRef.current, req);
      runRecommend(intent, null, null, locks, [...(req.notes || []), ...notes]);
      return;
    }

    // 照場合挑整套:沒用上的字、還聽到但沒照的場合(req.notes)放在理由最前面,一眼看到它聽懂了多少
    // 只說「下雨」:不整套重挑,只換怕雨的(runRecommend 的 rainOnly)
    if (req.kind === "outfit") { runRecommend(req.intent, req.pin || null, null, locks, req.notes || [], !req.pin); return; }

    if (req.kind === "swap") {
      const vague = !req.color && !req.category && !(req.descriptors || []).length && !req.byText;   // 「換一件上衣」→ 要跟身上那件不一樣
      // 「褲子不好看」:記下這件配身上其他幾件不好,之後推薦少推這個組合(taste.js)
      if (req.disliked && wearing[req.slot]) {
        noteDislike(wearing[req.slot].id, Object.entries(wearing).filter(([key, item]) => key !== req.slot && item).map(([, item]) => item.id));
      }
      // 只說「換一件上衣」「褲子不好看」:不是隨便抓一件,而是其他幾件都不動、配著它們和天氣挑最搭的那一件
      const pair = Boolean(wearing.upperbody && wearing.lowerbody);
      const matchable = ["upperbody", "lowerbody"].includes(req.slot) ? pair : ["dress", "shoes", "bag"].includes(req.slot) && (pair || Boolean(wearing.dress));
      if (vague && matchable) {
        swapToMatch(req.slot);
        return;
      }
      const found = findSwap(req, readWearLog(), vague && req.slot ? (wearing[req.slot]?.id || null) : null);
      // 「穿哈利波特那件」這種點名:品名、標籤裡找不到那幾個字,就當成沒學過的詞,不亂換一件
      if (req.byText && !found?.textHit) { runRecommend(null, null, req.raw); return; }
      const askedSlotLabel = SLOT_LABEL[req.slot] || "這件";
      if (!found) { setDaily({ understood: `櫃裡沒有${askedSlotLabel}這一類的單品`, did: true }); return; }
      // 找到的那件可能建檔在別格(「灰色細針織開襟外套」在上衣):放進它自己的格子,不是硬塞進講的那一格
      const slot = slotOf(found.item);
      const label = SLOT_LABEL[slot];
      const asked = askedLabel(req, askedSlotLabel);
      // 指定的顏色或品類櫃裡沒有:不硬換一件(2026-10-28 本人:「換成黑色襯衫」換上白襯衫,「顏色也不對」)。
      // 身上不動,講清楚缺什麼、最接近的是哪幾件,要換就自己在衣架點
      if (!req.byText && (!found.colorHit || !found.catHit || !found.cutHit)) {
        const worn = (item) => Object.values(wearing).some((piece) => piece?.id === item.id);
        const alt = found.altColor && !worn(found.altColor) ? found.altColor : null;
        setDaily({
          understood: `櫃裡沒有${asked},這套先不換`,   // 沒換就第一句講沒換,不是「聽你說的」
          did: true,
          reasons: [
            ...(found.catHit && !worn(found.item) ? [`同一類最接近的是「${found.item.name}」`] : []),
            ...(alt ? [`顏色對的有「${alt.name}」`] : []),
            "要換的話,在衣架上點那一件",
          ],
        });
        return;
      }
      const notes = found.exact ? [] : [`櫃裡沒有${asked},這件最接近`];
      if (wearing.dress && BODY_SLOTS.includes(slot)) { dressOff(putOn(wearing, slot, found.item), `換上「${found.item.name}」`, notes); return; }
      setAdjusting(null);
      pushHistory(wearing); dirtyRef.current = true;
      // 上衣和襯衫是同一件「上身」:說「換成襯衫」是要換掉身上那件上衣,不是疊在外面(2026-10-28 本人:「原本的衣服不會被拿掉」)
      const TOP = ["upperbody", "shirt"];
      setWearing((current) => {
        const next = { ...current };
        if (TOP.includes(slot) && TOP.includes(req.slot)) { next.upperbody = null; next.shirt = null; }
        return putOn(next, slot, found.item);
      });
      setDaily({
        understood: `換上「${found.item.name}」`,   // 2026-11-06:原本只把打的字講一遍(「換上衣:帽t」),換成哪件要看別處
        did: true,
        reasons: notes,
      });
      return;
    }

    if (req.kind === "remove") {
      // 「不帶包包也不要外套」一次脫好幾樣(req.slots);身上有的拿掉、本來就沒穿的照實講
      const slots = req.slots?.length ? req.slots : [req.slot];
      const names = (list) => list.map((slot) => SLOT_LABEL[slot]).join("、");
      const had = slots.filter((slot) => wearing[slot]);
      const missing = slots.filter((slot) => !wearing[slot]);
      // 「不要洋裝」是要換穿別的,不是什麼都不穿;講「脫掉洋裝」才只脫
      if (had.includes("dress") && !/脫/.test(req.raw || "")) {
        dressOff(Object.fromEntries(Object.entries(wearing).map(([slot, item]) => [slot, slots.includes(slot) ? null : item])), `不穿${names(had)}`);
        return;
      }
      if (slots.includes(adjusting)) setAdjusting(null);
      pushHistory(wearing); dirtyRef.current = true;
      setWearing((current) => {
        const next = { ...current };
        for (const slot of slots) next[slot] = null;
        return next;
      });
      // 人台整個空著就說「不要外套」(訪客一進來常這樣試):照實講之外,指一條路,不然這句回完就沒下文(評審:回饋比承諾小)
      const bare = !Object.values(wearing).some(Boolean);
      const reason = !had.length ? `身上本來就沒穿${names(slots)}${bare ? ",也還沒穿別的;說個場合(例如「上課,不要外套」)我挑一整套" : ""}`
        : missing.length ? `${names(had)}拿掉了;身上本來就沒穿${names(missing)}` : `${names(had)}拿掉了`;
      setDaily({ understood: `脫掉${names(slots)}`, reasons: [reason] });
      return;
    }

    runRecommend(null, null, req.raw);   // 聽不懂也不死路:照天氣挑一套,並老實說沒學過
  };

  /* ---------- 語音輸入(Stage 1):瀏覽器 Web Speech API,zh-TW,免 key ---------- */
  // 注意:這不是裝置端辨識 —— Chrome 送 Google、Safari 送 Apple。短指令夠用;要句中中英混講別指望它。
  // iOS Safari 雖然有 webkitSpeechRecognition,但服務常被 Apple 擋(service-not-allowed),網頁端修不動;
  // iPhone 上可靠的語音是「鍵盤內建聽寫」(也支援中英夾雜),所以 iOS 改成引導使用者用鍵盤麥克風。
  const isIOS = typeof navigator !== "undefined"
    && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  const SpeechAPI = typeof window !== "undefined" ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => () => { try { recognitionRef.current?.abort(); } catch { /* 已停 */ } }, []);

  // iPhone:不硬跑必失敗的 Web Speech,改把游標帶進輸入框並教使用者用鍵盤的麥克風聽寫
  const promptKeyboardDictation = () => {
    inputRef.current?.focus();
    setDaily({ understood: "用講的", reasons: ["iPhone 網頁語音常被 Apple 擋,改用鍵盤「右下角」的 🎤 聽寫(左下角 🌐 是換語言);中英夾著講都行,講完按「照這句挑」。沒反應就到 設定>一般>鍵盤 開「啟用聽寫」"] });
  };

  const toggleListening = () => {
    if (!SpeechAPI) return;
    if (recognitionRef.current) { recognitionRef.current.stop(); return; }   // 再按一次 = 停
    const rec = new SpeechAPI();
    rec.lang = "zh-TW";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (event) => {
      const text = event.results?.[0]?.[0]?.transcript?.trim();
      if (!text) return;
      setOccasion(text);           // 聽不懂時留在框裡,讓你看到它聽成什麼
      handleRequest(text);         // 講完直接跑,不用再按
    };
    rec.onerror = (event) => {
      // 被拒時「再按一次」是錯方向(再按也不會跳權限),要引導去瀏覽器的權限設定
      const [msg, how] = event.error === "not-allowed"
        ? ["瀏覽器擋了麥克風", "到網址列的權限圖示把麥克風設成允許,再試一次"]
        : event.error === "no-speech"
          ? ["沒聽到聲音", "靠近一點,再按一次麥克風"]
          : event.error === "service-not-allowed"
            ? ["這個瀏覽器不給用語音", "改用打字,或用系統鍵盤的 🎤 聽寫"]
            : ["語音辨識出錯", `(${event.error})可以改用打字`];
      setDaily({ understood: msg, reasons: [how] });
    };
    rec.onend = () => { recognitionRef.current = null; setListening(false); };
    recognitionRef.current = rec;
    setListening(true);
    try { rec.start(); } catch { recognitionRef.current = null; setListening(false); }
  };

  /* ---------- 紀錄備份/還原:整台瀏覽器的衣櫃紀錄打包成 JSON,PC↔iPhone 搬或防 iOS 清資料 ---------- */
  const backupFileRef = useRef(null);
  const [backupMsg, setBackupMsg] = useState("");
  const exportBackup = async () => {
    try {
      const count = await downloadBackupZip();
      setBackupMsg(count ? `已匯出 ZIP:${count} 件衣服的去背圖(PNG)和紀錄,在你的下載` : "已匯出 ZIP(紀錄;還沒有自己加的衣服,所以沒有圖)");
    }
    catch { setBackupMsg("匯出失敗,再試一次"); }
  };
  // 加密匯出:兩次密碼,至少 8 個字(2026-10-06 資安盤點)
  const [lockOpen, setLockOpen] = useState(false);
  const [lockPass, setLockPass] = useState(["", ""]);
  const exportLocked = async (event) => {
    event.preventDefault();
    const [first, second] = lockPass;
    if (first.length < 8) { setBackupMsg("密碼至少 8 個字"); return; }
    if (first !== second) { setBackupMsg("兩次密碼不一樣"); return; }
    setBackupMsg("加密中…");
    try {
      const count = await downloadBackupZip({ password: first });
      setBackupMsg(`已匯出加密備份(${count} 件衣服的圖和紀錄),在你的下載。要用的時候按「匯入備份」選它、輸入這組密碼。網站不保存這組密碼,忘了就解不開。`);
      setLockPass(["", ""]);
      setLockOpen(false);
    } catch { setBackupMsg("匯出失敗,再試一次"); }
  };
  const importBackup = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const message = await importBackupFile(file, Boolean(syncCode()));
    if (message) setBackupMsg(message);
  };

  // 推薦準不準(taste.js):有按過「今天穿這套」才顯示,同步拉到別台的紀錄時一起更新
  const [stats, setStats] = useState(() => recoStats());
  useEffect(() => {
    const refresh = () => setStats(recoStats());
    window.addEventListener("wardrobe-synced", refresh);
    return () => window.removeEventListener("wardrobe-synced", refresh);
  }, []);

  // 按了「今天穿這套」可以取消(審查 F29):記之前每件的日期留著,取消時換回去。只留到換一套或離開這頁
  const [wearUndo, setWearUndo] = useState(null);   // { ids: "a|b|c", before: { id: 日期|null }, note: taste 那筆的 id }
  const wornKey = wornItems.map((item) => item.id).sort().join("|");
  const canUndoWear = Boolean(wearUndo && wearUndo.ids === wornKey);
  const wearToday = () => {
    if (!wornItems.length) return;
    if (recorded && canUndoWear) {   // 過了午夜、或別台改過日期,就不是「剛記的那一下」,照常記
      setWornDates(unrecordWear(wearUndo.before));
      unnoteWear(wearUndo.note);
      setWearUndo(null);
      setStats(recoStats());
      return;
    }
    const note = noteWear(wearing);   // 先記「照不照推薦穿」:recordWear 會通知同步,兩份一起推
    const { log, before } = recordWear(wornItems);
    setWornDates(log);
    setWearUndo({ ids: wornKey, before, note });
    setStats(recoStats());
  };

  // 收藏:同一套(同樣幾件)不重複存,按完要看得出存了(審查 F54)
  const sameIds = (a, b) => a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");
  const savedAlready = wornItems.length > 0 && looks.some((look) => sameIds(look.itemIds, wornItems.map((item) => item.id)));
  const saveLook = () => {
    if (!wornItems.length) return;
    const current = readLooks();
    if (current.some((look) => sameIds(look.itemIds, wornItems.map((item) => item.id)))) { setLooks(current); return; }
    const look = { id: `look-${Date.now()}`, itemIds: wornItems.map((item) => item.id), savedAt: new Date().toISOString() };
    const next = [look, ...current].slice(0, 30);
    setLooks(next);
    localStorage.setItem(LOOKS_KEY, JSON.stringify(next));
    track("存搭配", { 件數: look.itemIds.length });
    if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
  };

  // 收藏的那套只穿得回這個衣櫃裡還在的(2026-10-25～26 收藏時借了示範衣櫃的那幾件,現在找不回來,只穿自己的)
  const findWearable = (id) => items.find((existing) => existing.id === id) || null;
  const wearLook = (look) => {
    const next = {};
    for (const id of look.itemIds) {
      const item = findWearable(id);
      if (item) next[slotOf(item)] = item;
    }
    setAdjusting(null);
    pushHistory(wearing); dirtyRef.current = true;
    setWearing(next);
  };

  // 刪收藏不問,但留 6 秒可以復原(審查 F13:垃圾桶緊貼「做成卡片」,點一下就刪、救不回來)。比 confirm 不打斷操作
  const [lookUndo, setLookUndo] = useState(null);   // { look, index }
  const lookUndoTimer = useRef(null);
  useEffect(() => () => clearTimeout(lookUndoTimer.current), []);
  const deleteLook = (id) => {
    const current = readLooks();
    const index = current.findIndex((look) => look.id === id);
    if (index < 0) return;
    const next = current.filter((look) => look.id !== id);
    setLooks(next);
    localStorage.setItem(LOOKS_KEY, JSON.stringify(next));
    if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
    setLookUndo({ look: current[index], index });
    clearTimeout(lookUndoTimer.current);
    lookUndoTimer.current = setTimeout(() => setLookUndo(null), 6000);
  };
  const restoreLook = () => {
    if (!lookUndo) return;
    const current = readLooks();
    if (!current.some((look) => look.id === lookUndo.look.id)) {
      const next = [...current];
      next.splice(Math.min(lookUndo.index, next.length), 0, lookUndo.look);
      setLooks(next.slice(0, 30));
      localStorage.setItem(LOOKS_KEY, JSON.stringify(next.slice(0, 30)));
      if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
    }
    clearTimeout(lookUndoTimer.current);
    setLookUndo(null);
  };

  /* ---------- 選取框(在調整中的那件外圍) ---------- */
  const frame = (() => {
    const item = adjusting && wearing[adjusting];
    if (!item) return null;
    const g = contentGeometry(adjusting, item);
    if (!g) return null;
    const w = g.cw * g.scale, h = g.ch * g.scale;
    return {
      left: g.cx - w / 2, top: g.cy - h / 2, width: w, height: h, rot: g.rot,
      changed: !!fits[item.id],
    };
  })();

  // 貼底列上方那一行:今日推薦講聽懂了什麼;指令(復原、換、鎖)沒有天氣,講結果,失敗的原因才看得到
  // 推薦的句子(引擎、指令回覆)是半形標點,畫出來時換全形(2026-11-29,同入口頁;fullWidth.js)
  const dockStatus = fullWidth(!daily ? ""
    : daily.error ? daily.error
    : daily.weather ? (daily.sticky ? `聽你說的 ${daily.understood}` : daily.understood || "")
    : [daily.understood, daily.reasons?.[0]].filter(Boolean).join("，"));

  // 主鈕和「今天穿這套」:桌機照舊分在第一層和第三層;手機搬進貼底的列(下面 studio-dock)
  const recommendButton = (
    <button type="button" className="studio-recommend" onClick={daily && !daily.error && !daily.first ? recommendAgain : recommendToday} disabled={dailyBusy}>
      <Sparkle size={16} weight="regular" aria-hidden="true" /> {dailyBusy ? "推薦中…" : daily && !daily.error && !daily.first ? "再推薦一套" : "今日推薦"}
    </button>
  );
  const wearTodayButton = (
    <button
      type="button"
      className={`studio-wear-today${recorded ? " done" : " key-button"}`}
      onClick={wearToday}
      disabled={!wornItems.length || (recorded && !canUndoWear)}
      aria-label={recorded && canUndoWear ? "已記錄今天穿這套;按一下取消" : undefined}
    >
      <CalendarCheck size={15} weight="regular" aria-hidden="true" />{" "}
      {!recorded ? "今天穿這套" : canUndoWear ? (phone ? "已記錄 · 取消" : "已記錄,近幾天不再推薦 · 取消") : (phone ? "已記錄" : "已記錄,近幾天不再推薦")}
    </button>
  );

  // 推薦的回覆拆兩塊:「聽你說的」(或錯誤)跟著指令框;天氣、理由、「怎麼判斷的」是這套的說明。
  // 手機、平板照舊放同一個框;桌機說明搬到右欄衣架上面(2026-10-20,見上面 stickyRef 的註解)
  const dailyHead = daily && (daily.error ? <p className="studio-daily-error">{fullWidth(daily.error)}</p> : daily.understood ? (
    <p className="studio-daily-understood">
      {(daily.sticky || !daily.weather) && !daily.did && <span className="studio-daily-label">聽你說的</span>}{fullWidth(daily.understood)}
      {daily.sticky && clearIntentButton}
    </p>
  ) : null);
  const dailyExplain = daily && !daily.error ? (() => {
    // 一句一行才讀得下去(舊版全用「·」串成一坨,手機上七行擠在一起)。
    // 每件偏正式還是休閒的判斷(details)收在「怎麼判斷的」裡,點開才看到(2026-10-19 評論:主畫面讀起來像內部規則)。
    // 舊的「看到的線索」(存著的那套帶進來的)也一起收進去
    const legacyClue = (daily.reasons || []).find((reason) => reason.startsWith("看到的線索"));
    const main = (daily.reasons || []).filter((reason) => reason !== legacyClue);
    const details = daily.details?.length ? daily.details : legacyClue ? [legacyClue.replace(/^看到的線索:/, "")] : [];
    if (!daily.weather && !main.length && !details.length) return null;
    return (
      <>
        {daily.weather && (
          <p className="studio-daily-weather">
            {daily.weather.when && "明天 "}<CitySelect /> {daily.weather.temp}°（體感 {daily.weather.feelsLike}°）· {daily.weather.desc} · 降雨 {daily.weather.rainProb}% <WeatherCredit source={daily.weather.source} />
          </p>
        )}
        {!!main.length && (
          <ul className="studio-daily-reasons">
            {main.map((reason, index) => <li key={index}>{fullWidth(reason)}</li>)}
          </ul>
        )}
        {!!details.length && (
          <details className="studio-daily-details">
            <summary>怎麼判斷的</summary>
            <ul>
              {details.map((line, index) => <li key={index}>{fullWidth(line)}</li>)}
            </ul>
          </details>
        )}
      </>
    );
  })() : null;

  return (
    <div className="studio">
      <div className="studio-stage-column">
        {/* 桌機:這一段(人台、指令框、例句、理由、按鈕)跟著畫面走;收藏、準不準、備份留在這一欄最下面(2026-10-08 本人) */}
        <div className="studio-stage-main">
        <div className={`studio-stage-sticky${settling ? " is-settling" : ""}`} ref={stickyRef}>
        {/* 示範衣櫃才有(2026-10-24 試用者:「打一句話就能改」藏太深,當時手機輸入框在人台下面、第一屏看不到,2026-11-06 才搬上來):
            人台上面放一句例句,點了就照這句重挑;說過一句話就收起來。這句沒成功(例如抓不到天氣)就再出現 */}
        {closet === "demo" && (!tried || daily?.error) && (
          <p className="studio-try">
            <span className="studio-try-lead">打一句話就能換一套。</span><span>試試:</span>
            <button type="button" className="key-button" disabled={dailyBusy} onClick={() => { setOccasion(TRY_EXAMPLE); handleRequest(TRY_EXAMPLE); }}>{TRY_EXAMPLE}</button>
          </p>
        )}
        <div
          ref={stageRef}
          className={`studio-stage${adjusting ? " is-adjusting" : ""}`}
          onPointerDown={onStagePointerDown}
          onPointerMove={onStagePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <Silhouette />
          {/* 衣服只畫在框裡(2026-10-09 本人:「不然會移到畫面別的地方去」):這一層裁掉框外的部分;選取框、提示在這層外面,不會被裁 */}
          <div className="studio-garments">
          {Object.entries(wearing).map(([slot, item]) => {
            if (!item || slot === "socks") return null;   // 襪子不畫在人形上(浮在短褲和鞋中間很假),改用下面一行字
            const src = fullImage(item);
            const p = placementOf(slot, item);
            // 圖載入、要量身形的格子量好之前先不顯示:不然先畫在舊槽位,量完跳一下。載入失敗的照舊顯示
            const ready = broken.has(src) || (Boolean(natSizes[item.id]) && (!MEASURED_SLOTS.includes(slot) || shapeKnown(slot, item)));
            const isActive = adjusting === slot;
            return (
              <img
                key={slot}
                data-item={item.id}
                className={`studio-garment${isActive ? " is-adjusting" : ""}${adjusting && !isActive ? " is-dimmed" : ""}`}
                src={src}
                alt={item.name || SLOT_LABEL[slot]}
                draggable={false}
                crossOrigin="anonymous"
                onLoad={(event) => {
                  const img = event.currentTarget;
                  shapeFromImage(img, slot);
                  const { naturalWidth: w, naturalHeight: h } = img;
                  setNatSizes((current) => (current[item.id]?.w === w && current[item.id]?.h === h ? current : { ...current, [item.id]: { w, h } }));
                  setShapeTick((n) => n + 1);
                }}
                onError={() => setBroken((current) => (current.has(src) ? current : new Set(current).add(src)))}
                style={{
                  left: `${(p.x / DOLL.w) * 100}%`,
                  top: `${(p.y / DOLL.h) * 100}%`,
                  width: `${(p.w / DOLL.w) * 100}%`,
                  height: `${(p.h / DOLL.h) * 100}%`,
                  zIndex: isActive ? 900 : Math.round(layerOf(slot, item) * 10),
                  transform: p.scale !== 1 || p.rot ? `rotate(${p.rot}deg) scale(${p.scale})` : undefined,
                  transformOrigin: "50% 50%",
                  objectFit: "fill",   // 長褲只壓高度時框跟圖不同比例,要拉伸;其他框跟圖同比例,fill 跟 contain 一樣
                  opacity: ready ? undefined : 0,
                }}
              />
            );
          })}

          </div>

          {/* 每件一個 ✕,點了脫掉(2026-10-09 本人)。正在調整的那件不放(四角是縮放把手),改用下面工具列的「脫掉這件」。
              先放右上角;那裡被畫在上面的衣服蓋住、或離別顆 ✕ 太近,就換左上、右下、左下、中線(2026-10-19 驗收:包掛右腰,
              剛好在長褲右上角,長褲的 ✕ 落在包身上,看起來像包有兩顆)。上層的先挑。框用量到的衣服範圍,不含照片四周的透明邊 */}
          {(() => {
            const worn = Object.entries(wearing).flatMap(([slot, item]) => {
              if (!item || slot === "socks") return [];
              const g = contentGeometry(slot, item);
              if (!g) return [];
              const shape = MEASURED_SLOTS.includes(slot) ? shapeOf(slot, item) : null;
              const w = g.cw * g.scale, h = g.ch * g.scale;
              const bx = shape?.bx ?? 0, by = shape?.by ?? 0, bw = shape?.bw ?? 1, bh = shape?.bh ?? 1;
              return [{
                slot, item, g, z: layerOf(slot, item),
                box: { l: g.cx + (bx - 0.5) * w, r: g.cx + (bx + bw - 0.5) * w, t: g.cy + (by - 0.5) * h, b: g.cy + (by + bh - 0.5) * h },
              }];
            });
            // 這一點上那件有沒有衣服:看原圖的像素(✕ 中心和上下左右 12px,按鈕本身約 26–32px)。
            // 不用量到的框:它會把稀疏的袖口、下擺、包帶修掉(驗收:短褲的 ✕ 壓在 T 恤下擺)。讀不到像素時 alphaAt 回 255,整張圖都當有衣服
            const opaqueAt = ({ item, g }, px, py) => {
              const rad = (-g.rot * Math.PI) / 180, dx = px - g.cx, dy = py - g.cy;
              const nx = (dx * Math.cos(rad) - dy * Math.sin(rad)) / (g.cw * g.scale) + 0.5;
              const ny = (dx * Math.sin(rad) + dy * Math.cos(rad)) / (g.ch * g.scale) + 0.5;
              if (nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;
              return alphaAt(item, nx, ny) > 12;
            };
            // 調整中那件的四角把手、旋轉手把也算佔位:別件的 ✕ 不要蓋在上面(驗收:舊版就有 9–31% 的選取會蓋到)
            const placed = [];
            if (frame) {
              const fx = frame.left + frame.width / 2, fy = frame.top + frame.height / 2, rad = (frame.rot * Math.PI) / 180;
              const spots = [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]].map(([a, c]) => [a * frame.width, c * frame.height]);
              for (const [dx, dy] of [...spots, [0, -frame.height / 2 - 22]]) {
                placed.push([fx + dx * Math.cos(rad) - dy * Math.sin(rad), fy + dx * Math.sin(rad) + dy * Math.cos(rad)]);
              }
            }
            return worn.filter((entry) => entry.slot !== adjusting).sort((a, b) => b.z - a.z).map(({ slot, item, g, z, box }) => {
              // 四個角都被蓋住(疊了外套、放大)就試中線:敞開的外套中間還看得到裡面那件。
              // 離框邊至少 18px:手機的 ✕ 是 32px,人台框還有 1px 邊(鞋踩在框底,只夾 14 會超出 1–3px)
              const mx = (box.l + box.r) / 2, my = (box.t + box.b) / 2;
              const corners = [[box.r - 6, box.t + 6], [box.l + 6, box.t + 6], [box.r - 6, box.b - 6], [box.l + 6, box.b - 6],
                [mx, box.b - 10], [mx, my], [mx, box.t + 10], [box.r - 6, my], [box.l + 6, my]]
                .map(([cx, cy]) => [Math.min(g.rect.width - 18, Math.max(18, cx)), Math.min(g.rect.height - 18, Math.max(18, cy))]);
              const covered = ([cx, cy]) => worn.some((other) => other.z > z
                && [[0, 0], [-12, 0], [12, 0], [0, -12], [0, 12]].some(([dx, dy]) => opaqueAt(other, cx + dx, cy + dy)));
              const crowded = ([cx, cy]) => placed.some(([px, py]) => Math.hypot(px - cx, py - cy) < 36);
              const cost = (corner) => (covered(corner) ? 1 : 0) + (crowded(corner) ? 2 : 0);
              const [x, y] = corners.reduce((best, corner) => (cost(corner) < cost(best) ? corner : best));
              placed.push([x, y]);
              return (
                <button
                  key={`x-${slot}`}
                  type="button"
                  className="studio-garment-remove"
                  style={{ left: `${x}px`, top: `${y}px` }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => toggleWear(item)}
                  aria-label={`脫掉${item.name || SLOT_LABEL[slot]}`}
                  title={`脫掉${item.name || SLOT_LABEL[slot]}`}
                >
                  <X size={12} weight="bold" aria-hidden="true" />
                </button>
              );
            });
          })()}

          {frame && (
            <div
              className="studio-frame"
              style={{
                left: frame.left, top: frame.top, width: frame.width, height: frame.height,
                transform: frame.rot ? `rotate(${frame.rot}deg)` : undefined,
              }}
            >
              <span className="studio-frame-handle nw" data-handle="scale" />
              <span className="studio-frame-handle ne" data-handle="scale" />
              <span className="studio-frame-handle sw" data-handle="scale" />
              <span className="studio-frame-handle se" data-handle="scale" />
              <span className="studio-frame-rotate" data-handle="rotate" />
              <span className="studio-frame-stem" aria-hidden="true" />
            </div>
          )}

          {/* 空人台的提示掛在框外緣下方(舊版疊在框底,剛好壓在雙腿上);不佔版面,下面的今日推薦不會被推出第一屏。
              方向跟著排版:單欄時衣架在下面 */}
          {!wornItems.length && <p className="studio-hint">{stacked ? "從下面點衣服穿上去" : "從右邊點衣服穿上去"}</p>}
        </div>
        {wearing.socks && <p className="studio-socks-note">襪子:{wearing.socks.name}</p>}
        {/* 預覽的限制貼在預覽底下(2026-10-24 取捨:原本在入口講,太早;只放隱私頁又太深)。
            人台上沒有衣服時不講;只穿襪子也算沒有(襪子不畫在人台上,驗收抓到) */}
        {Object.keys(wearing).some((slot) => slot !== "socks" && wearing[slot]) && <p className="studio-preview-note">人台上是平放的照片,穿起來的垂墜感會不一樣。</p>}

        {adjusting && wearing[adjusting] && (
          <div className="studio-fit-tools">
            {/* 看這件(2026-10-23 本人「看不到『看這件』這個按鈕…應該要比較像『看這件的詳細』」):原本跟往前一層、重設那些
                同一個樣子排在第四顆,一排六顆一樣的鈕根本找不到。拉到最上面一行,左邊寫選中的是哪一件,右邊實心鈕 */}
            {onOpenItem && (
              <div className="studio-fit-head">
                <span className="studio-fit-name">{SLOT_LABEL[adjusting]}:{wearing[adjusting].name}</span>
                <button type="button" className="studio-fit-open" onClick={() => onOpenItem(wearing[adjusting].id)}>看這件的詳細</button>
              </div>
            )}
            <span className="studio-fit-hint">
              {onOpenItem ? "" : `${SLOT_LABEL[adjusting]}:`}框內拖曳移動,拉角落縮放,拉頂端圓點旋轉
            </span>
            {(() => {
              const item = wearing[adjusting];
              const others = Object.entries(wearing).filter(([slot, other]) => other && slot !== adjusting && slot !== "socks");
              const mine = layerOf(adjusting, item);
              const above = others.map(([slot, other]) => layerOf(slot, other)).filter((z) => z > mine);
              const below = others.map(([slot, other]) => layerOf(slot, other)).filter((z) => z < mine);
              // 往前:放到上面最近那件的上面一點;往後:放到下面最近那件的下面一點
              const move = (target) => writeFit(item.id, { z: target });
              return (
                <>
                  <button type="button" className="studio-fit-reset" onClick={() => move(Math.min(...above) + 0.5)} disabled={!above.length}>往前一層</button>
                  <button type="button" className="studio-fit-reset" onClick={() => move(Math.max(...below) - 0.5)} disabled={!below.length}>往後一層</button>
                  <button type="button" className="studio-fit-reset" onClick={() => toggleWear(item)}>脫掉這件</button>
                  {/* 看這件(2026-10-22 本人:「點圖片上的衣服沒跳出細節」)搬到上面那行(studio-fit-head) */}
                </>
              );
            })()}
            <button type="button" className="studio-fit-reset" onClick={() => resetFit(wearing[adjusting])}>
              重設這件
            </button>
            <button type="button" className="studio-fit-lock" onClick={() => toggleLock(adjusting)} aria-pressed={!!locks[adjusting]}>
              {locks[adjusting]
                ? <><LockOpen size={13} weight="regular" aria-hidden="true" /> 解鎖這件</>
                : <><Lock size={13} weight="regular" aria-hidden="true" /> 鎖住這件</>}
            </button>
          </div>
        )}

        {Object.keys(locks).some((slot) => wearing[slot]) && (
          <div className="studio-locks" role="status">
            <Lock size={12} weight="fill" aria-hidden="true" />
            <span>重挑時不動:</span>
            {Object.keys(locks).filter((slot) => wearing[slot]).map((slot) => (
              <button type="button" key={slot} onClick={() => toggleLock(slot)} aria-label={`解鎖${SLOT_LABEL[slot]}`} title="點一下解鎖">
                {SLOT_LABEL[slot]} <X size={11} weight="bold" aria-hidden="true" />
              </button>
            ))}
          </div>
        )}

        <form className="studio-occasion" onSubmit={(event) => { event.preventDefault(); handleRequest(); }}>
          <input
            ref={inputRef}
            type="text"
            value={occasion}
            onChange={(event) => setOccasion(event.target.value)}
            onFocus={focusOccasion}
            onBlur={blurOccasion}
            placeholder="說個場合,或要換哪一件"
            aria-label="輸入場合或指定要換的單品"
            maxLength={200}
          />
          {/* 語音:手機拿掉(2026-10-08 本人:畫面太雜;手機鍵盤本來就有麥克風聽寫),電腦照舊 */}
          {!phone && (SpeechAPI || isIOS) && (
            <button
              type="button"
              className={`studio-mic${listening ? " listening" : ""}`}
              onClick={isIOS ? promptKeyboardDictation : toggleListening}
              disabled={dailyBusy}
              aria-pressed={listening}
              aria-label={isIOS ? "用鍵盤的麥克風聽寫" : listening ? "停止聆聽" : "用說的"}
              title={isIOS ? "iPhone:用鍵盤的麥克風聽寫" : listening ? "聆聽中,再按一次停止" : "用說的(語音會送到瀏覽器的辨識服務轉成文字)"}
            >
              <Microphone size={15} weight={listening ? "fill" : "regular"} aria-hidden="true" />
            </button>
          )}
          <button type="submit" className="key-button" disabled={dailyBusy || !occasion.trim()}>
            <Sparkle size={14} weight="regular" aria-hidden="true" /> 照這句挑
          </button>
        </form>
        {/* 例句放在框下面、點了就照著做。舊版全塞在 placeholder,被截斷,「上一步」從來看不到(審查 F51) */}
        {/* 手機(2026-10-08 本人選「點輸入框才出現」):平常藏起來,聚焦指令框才展開,不跟「今日推薦」搶 */}
        <p className={`studio-examples${typing ? " is-open" : ""}`}>
          <span>例如</span>
          {["約會", "全黑", "帥一點", "換成白色襯衫", "褲子不好看", "上衣留著其他重挑", "上一步"].map((example) => (
            <button
              key={example}
              type="button"
              disabled={dailyBusy}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setOccasion(example); handleRequest(example); if (phone) inputRef.current?.blur(); }}
            >
              {example}
            </button>
          ))}
        </p>
        {listening && (
          <p className="studio-mic-note" role="status">聆聽中… 語音會傳到瀏覽器的辨識服務(Chrome→Google、Safari→Apple)轉成文字</p>
        )}

        {/* 手機、平板:回覆和說明同一個框。桌機:這裡只留「聽你說的」或錯誤,說明在右欄(dailyExplain) */}
        {daily && (stacked ? (dailyHead || dailyExplain) && (
          <div className="studio-daily" role="status">{dailyHead}{dailyExplain}</div>
        ) : dailyHead && (
          <div className="studio-daily is-line" role="status">{dailyHead}</div>
        ))}

        {/* 動作分三層,只有「今日推薦」是 accent 實心:一眼看到主要下一步。
            手機上第一層和「今天穿這套」不在這裡,在最下面的貼底列。 */}
        <div className="studio-actions">
          {!phone && <div className="studio-actions-primary">{recommendButton}</div>}
          <div className="studio-actions-modify" role="group" aria-label="調整這套">
            <button type="button" onClick={randomize}>
              <ArrowsClockwise size={15} weight="regular" aria-hidden="true" /> 隨機一套
            </button>
            <button type="button" onClick={undo} disabled={!past.length} title="退回上一套(也可以說「上一步」)">
              <ArrowCounterClockwise size={15} weight="regular" aria-hidden="true" /> 復原
            </button>
            <button type="button" onClick={() => { pushHistory(wearing); dirtyRef.current = true; setWearing({}); setLocks({}); setAdjusting(null); setDaily(null); }} disabled={!wornItems.length}>
              <X size={15} weight="regular" aria-hidden="true" /> 脫掉
            </button>
          </div>
          <div className="studio-actions-finalize" role="group" aria-label="定案這套">
            <button type="button" className="studio-save" onClick={saveLook} disabled={!wornItems.length || savedAlready}>
              <FloppyDisk size={15} weight={savedAlready ? "fill" : "regular"} aria-hidden="true" /> {savedAlready ? "已收藏" : "收藏這套"}
            </button>
            <button type="button" onClick={() => openCard(wearing, { understood: fullWidth(daily?.understood), weather: daily?.weather })} disabled={!wornItems.length} title="做成一張可分享的圖(不上傳)">
              <Export size={15} weight="regular" aria-hidden="true" /> 匯出這套
            </button>
            {!phone && wearTodayButton}
          </div>
        </div>

        </div>
        </div>

        {(!!looks.length || lookUndo) && (
          <div className="studio-looks">
            <h3>收藏的穿搭</h3>
            {lookUndo && (
              <p className="studio-look-undo" role="status">
                刪掉了一套收藏。<button type="button" onClick={restoreLook}>復原</button>
              </p>
            )}
            <ul>
              {looks.map((look) => {
                const names = look.itemIds
                  .map((id) => findWearable(id)?.name)
                  .filter(Boolean);
                if (!names.length) return null;
                return (
                  <li key={look.id}>
                    <button type="button" className="studio-look-load" onClick={() => wearLook(look)}>
                      {names.join(" + ")}
                    </button>
                    <button
                      type="button"
                      className="studio-look-card"
                      aria-label="把這套做成卡片"
                      title="做成一張可分享的圖"
                      onClick={() => {
                        const map = {};
                        for (const id of look.itemIds) { const item = findWearable(id); if (item) map[slotOf(item)] = item; }
                        openCard(map, { title: "收藏的穿搭" });
                      }}
                    >
                      <ImageSquare size={14} weight="regular" aria-hidden="true" />
                    </button>
                    <button type="button" className="studio-look-delete" onClick={() => deleteLook(look.id)} aria-label="刪除這套穿搭" title="刪除(6 秒內可以復原)">
                      <Trash size={15} weight="regular" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {stats && (
          <p className="studio-stats">
            <span className="studio-backup-label">推薦準不準</span>
            近 30 天記了 {stats.days} 天:照推薦穿 {stats.fromRec} 天{stats.fromRec > 0 && `,其中 ${stats.first} 天是第一套就穿,平均看到第 ${stats.avgMatch.toFixed(1).replace(/\.0$/, "")} 套`}
            {stats.days > stats.fromRec && `;其他 ${stats.days - stats.fromRec} 天是自己換過或隨機配的`}。
            推薦會記得你穿過、收藏過的組合,說「褲子不好看」的組合會少推。
          </p>
        )}
        {/* 紀錄備份:資料 local-first,換裝置或防 iOS 清 storage 前先匯出,到新裝置匯入。全程本機。 */}
        <div className="studio-backup">
          <div className="studio-backup-controls">
            <span className="studio-backup-label">紀錄備份</span>
            <button type="button" onClick={exportBackup}>匯出備份</button>
            <button type="button" onClick={() => setLockOpen((on) => !on)} aria-expanded={lockOpen}>加密匯出</button>
            <button type="button" onClick={() => backupFileRef.current?.click()}>匯入備份</button>
            <input ref={backupFileRef} type="file" accept="application/zip,.zip,application/json,.json" onChange={importBackup} hidden />
          </div>
          {lockOpen && (
            <form className="studio-backup-lock" onSubmit={exportLocked}>
              <label>
                <span>設一組密碼(至少 8 個字)</span>
                <input type="password" autoComplete="new-password" value={lockPass[0]} onChange={(event) => setLockPass([event.target.value, lockPass[1]])} />
              </label>
              <label>
                <span>再輸入一次</span>
                <input type="password" autoComplete="new-password" value={lockPass[1]} onChange={(event) => setLockPass([lockPass[0], event.target.value])} />
              </label>
              <button type="submit">匯出加密備份</button>
              <small>加密的備份解開只看得到一份說明,圖和紀錄都要回這裡輸入密碼才打得開。網站不保存這組密碼,忘了就解不開。</small>
            </form>
          )}
          {backupMsg && <p className="studio-backup-msg" role="status">{backupMsg}</p>}
          <p className="studio-backup-note">備份是一個 ZIP,存在你自己手上、不經過雲端:解開有每件自己加的衣服的去背圖(PNG),和穿著紀錄、收藏、微調。換裝置或清資料前先「匯出」,到新裝置「匯入」這個 ZIP。{syncCode() ? "同步碼不會寫進備份檔。" : ""}</p>
        </div>
      </div>

      <aside className="studio-rack">
        {/* 桌機:這套的天氣、理由、「怎麼判斷的」放在衣架上面,跟人台同一高度(2026-10-20,原本在人台下面,把人台頂出畫面) */}
        {!stacked && dailyExplain && (
          <div className="studio-daily studio-daily-explain" role="status" aria-label="這套的理由">{dailyExplain}</div>
        )}
        {itemMatches && (
          <div className="closet-search-wrap rack-search">
            <div className="closet-search" role="search">
              <MagnifyingGlass size={16} weight="regular" aria-hidden="true" />
              <input
                type="search"
                value={rackQuery}
                onChange={(event) => setRackQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape" && rackQuery) { event.stopPropagation(); setRackQuery(""); } }}
                placeholder="搜尋衣架,例如「黑 短褲」"
                aria-label="搜尋衣架"
                enterKeyHint="search"
                autoComplete="off"
                spellCheck={false}
              />
              {rackQuery && <button type="button" onClick={() => setRackQuery("")}>清除</button>}
            </div>
            {rackSearching && <p className="closet-search-status" aria-live="polite">衣架上找到 {rackItems.length} 件,點一下穿上</p>}
          </div>
        )}
        <nav ref={rackNavRef} className="studio-rack-nav" aria-label="依類型挑衣服">
          <span ref={rackLineRef} className="closet-index-indicator" aria-hidden="true" />
          {/* 沒有衣服的分類不列(正在看的那類除外):分類多了,一整排 0 只是擋路 */}
          {RACK_TABS.filter((tab) => tabCount(tab) || stripType === tab.id).map((tab) => {
            const worn = tab.slots.some((slot) => wearing[slot]);
            return (
              <button
                key={tab.id}
                type="button"
                className={stripType === tab.id ? "active" : ""}
                aria-pressed={stripType === tab.id}
                aria-label={`${tab.label} ${tabCount(tab)} 件${worn ? ",身上有穿" : ""}`}
                onClick={() => chooseStrip(tab.id)}
              >
                <span className="closet-index-label">{tab.label}</span>
                <small>{tabCount(tab)}</small>
                {worn && <span className="rack-worn-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </nav>
        {/* 換色、換圖都在單品頁裡(2026-10-30 本人在搭配頁找不到換色);示範衣櫃的不能換,不寫 */}
        {onOpenItem && <p className="studio-rack-hint">點一下穿上,點兩下看資訊{closet === "demo" ? "" : "、換色"}</p>}
        <div className="studio-rack-grid">
          {rackSections.map((section) => (
            <Fragment key={section.slot || "all"}>
              {section.slot && (
                <p className="studio-rack-group">
                  {SLOT_LABEL[section.slot]}<small>{section.items.length}</small>
                  {wearing[section.slot] && <span className="rack-worn-dot" aria-hidden="true" />}
                </p>
              )}
              {section.items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`studio-rack-item${wearing[slotOf(item)]?.id === item.id ? " wearing" : ""}`}
              aria-pressed={wearing[slotOf(item)]?.id === item.id}
              aria-label={`${item.name || SLOT_LABEL[item.part]}${item.wishlist ? "(還沒買)" : ""}`}
              onClick={() => tapRackItem(item)}
              title={`${item.wishlist ? `${item.name}(還沒買)` : item.name}${onOpenItem ? `\n點兩下看資訊${closet === "demo" ? "" : "、換色"}` : ""}`}
            >
              <span className="studio-rack-thumb">
                <img src={item.thumbnail || item.image} alt="" loading="lazy" />
                {item.wishlist && <span className={item.dream ? "wish-badge is-dream" : "wish-badge"}>{item.dream ? "夢幻逸品" : "想買"}</span>}
              </span>
              <span className="studio-rack-name" aria-hidden="true">{item.name || SLOT_LABEL[item.part]}</span>
            </button>
              ))}
            </Fragment>
          ))}
          {!rackItems.length && (
            <p className="studio-rack-empty">{rackSearching ? `衣架上找不到「${rackQuery.trim()}」。試試品牌、分類,或品名裡寫的顏色(顏色只比品名寫的字)` : "這一類還沒有單品"}</p>
          )}
        </div>
      </aside>

      {/* 手機:貼在畫面底部的列。舊版這兩顆在人台下面一屏多,每換一套要捲下去按、再捲上來看(F23)。
          放在 .studio 最後,sticky 才能從人台一路貼到衣架;打字時收起來,不跟 iOS 鍵盤搶位置。 */}
      {phone && (
        <div className={`studio-dock${typing ? " is-tucked" : ""}`} role="group" aria-label="推薦和記錄這套">
          {/* 推薦的回饋(天氣抓不到、聽懂了什麼、復原或換衣服沒做到的原因)原本在指令框下面,手機上剛好被這一列蓋住,
              按了像沒反應。推薦中照樣留著上一句,免得列高跳動。螢幕閱讀器念上面那份(.studio-daily),這裡藏起來不重念。 */}
          {daily?.sticky ? (
            <p className="studio-dock-status has-clear">{dockStatus}{clearIntentButton}</p>
          ) : dockStatus && <p className={`studio-dock-status${daily?.error ? " is-error" : ""}`} aria-hidden="true">{dockStatus}</p>}
          {recommendButton}
          {wearTodayButton}
        </div>
      )}

      {card && (
        <LookCard
          outfit={card.outfit}
          caption={card.caption}
          fits={fits}
          slotStyle={SLOT_STYLE}
          onClose={closeCard}
        />
      )}
    </div>
  );
}
