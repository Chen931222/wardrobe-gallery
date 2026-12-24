// [本 fork 新增] 上游 tandpfun/wardrobe 沒有此檔,整份由本 fork 撰寫。
/* recommend.js — 每日穿搭推薦引擎(純函式,不碰 DOM)。
 *
 * 規則移植自 outfit-today 專案的 engine.js,改吃 wardrobe-ai 的資料格式:
 * 每件衣物需有 warmth(1~5)、rainOk、color(hex);由 tools/enrich-metadata.mjs 補齊。
 *
 * 評分 = 保暖貼合 + 配色和諧 + 最近穿過降權 + 一點隨機(讓「再推薦一次」有變化)。
 * 穿著紀錄存 localStorage,和微調紀錄一樣跟著瀏覽器走。 */

import { readCity } from "./city.js";
import { pairScore } from "./taste.js";
import { bottomCut, chosenCut, cutIdOf, topCut } from "./garmentCut.js";

const WEARLOG_KEY = "open-wardrobe-wearlog-v1";

// 同一個城市半小時內只抓一次:入口、搭配頁、歡迎畫面各自要天氣,不用各打一次
const weatherCache = new Map();
const WEATHER_TTL = 30 * 60 * 1000;

/** 抓今天的天氣(預設是使用者選的城市)。回傳物件帶 city(城市名),畫面上直接拿來顯示。 */
export function fetchWeather(city = readCity()) {
  const hit = weatherCache.get(city.key);
  if (hit && Date.now() - hit.at < WEATHER_TTL) return hit.promise;
  const promise = loadWeather(city);
  weatherCache.set(city.key, { at: Date.now(), promise });
  promise.catch(() => weatherCache.delete(city.key));   // 失敗的不留,下次再試
  return promise;
}

/* 問這個網站的伺服器(/api/weather,2026-10-26 起):伺服器去問中央氣象署(還沒設授權碼時問 Open-Meteo),
   同一個城市半小時只問一次。瀏覽器不再直接連天氣服務,使用者的網路位址不會送過去。
   source 是資料實際從哪來的,天氣那一行照它寫出處(WeatherCredit) */
async function loadWeather(city) {
  const response = await fetch(`/api/weather?city=${encodeURIComponent(city.key)}`);
  if (!response.ok) throw new Error(`weather http ${response.status}`);
  const data = await response.json();
  return {
    city: city.label,
    temp: data.temp,
    feelsLike: data.feelsLike,
    desc: data.desc || "",
    rainProb: data.rainProb ?? 0,
    tMax: data.tMax,
    tMin: data.tMin,
    tomorrow: data.tomorrow || null,
    source: data.source,
  };
}

/* ---------- 穿著紀錄(洗衣籃) ---------- */

export function readWearLog() {
  try {
    const value = JSON.parse(localStorage.getItem(WEARLOG_KEY) || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** 記下今天穿了這幾件。回傳新的紀錄,和記之前每件的日期(取消用,沒記過的是 null)。 */
export function recordWear(items) {
  const log = readWearLog();
  const today = new Date().toLocaleDateString("sv");
  const before = {};
  for (const item of items) { before[item.id] = log[item.id] ?? null; log[item.id] = today; }
  localStorage.setItem(WEARLOG_KEY, JSON.stringify(log));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));   // 開了同步的話,5 秒後推上去
  return { log, before };
}

/** 取消剛剛那一下「今天穿這套」:每件換回記之前的日期。不能直接刪掉,不然會連更早的紀錄一起清掉(審查 F29)。
 *  只動今天記的那幾件;中間別台改過的日期不碰。 */
export function unrecordWear(before) {
  const log = readWearLog();
  const today = new Date().toLocaleDateString("sv");
  for (const [id, date] of Object.entries(before || {})) {
    if (log[id] !== today) continue;
    if (date) log[id] = date; else delete log[id];
  }
  localStorage.setItem(WEARLOG_KEY, JSON.stringify(log));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("wardrobe-local-change"));
  return log;
}

function recencyPenalty(item, wearLog) {
  const last = wearLog[item.id];
  if (!last) return 0;
  const days = Math.floor((Date.now() - new Date(last).getTime()) / 86400000);
  let penalty = 0;
  if (days <= 1) penalty = -6;
  else if (days <= 3) penalty = -3;
  else if (days <= 6) penalty = -1;
  // 鞋子連穿幾天很正常,而且只有幾雙,懲罰打三折免得每天被迫換鞋
  if (item.part === "shoes") penalty *= 0.3;
  // 同一款有兩件以上(數量,2026-10-06):穿過一件還有乾淨的,扣分減半
  if ((Number(item.quantity) || 1) > 1) penalty *= 0.5;
  return penalty;
}

/** 這條下身繫得了皮帶嗎:鬆緊帶、抽繩、運動褲、棉褲沒有褲頭,不配皮帶。 */
const takesBelt = (bottom) => Boolean(bottom) && !/抽繩|鬆緊|drawstring|elastic|sweat|運動|棉褲|jogger|束口|legging/.test(itemText(bottom));

/** 自動分類很沒把握、還沒有人確認的(kindUnsure,2026-12-23)先不拿來配:背心被當成洋裝、牛仔褲被當成外套,整套就不成樣子。
 *  例外:那一類一件確認過的都沒有,又總得穿(上衣、下身),才照用,不然剛加進來的人什麼都配不出來。
 *  鎖住、點名的那件不受影響(呼叫端另外傳 locked) */
function settledItems(items) {
  const sure = {};
  for (const item of items) if (!item.kindUnsure && !item.wishlist) sure[item.part] = (sure[item.part] || 0) + 1;
  const has = (part) => items.some((item) => item.part === part && !item.wishlist);
  const pair = has("upperbody") && has("lowerbody");
  // 總得穿的那幾格才拿沒確認的來湊:沒有別件上衣、沒有別件下身、沒有上衣下身可穿時的洋裝。外套、鞋、包、帽子沒確認就不穿
  const needed = (part) => (part === "upperbody" || part === "lowerbody" ? !sure[part] : part === "dress" && !pair && !sure.dress);
  return items.filter((item) => !item.kindUnsure || needed(item.part));
}

/** 太陽眼鏡:只在不太會下雨的日子配;一般眼鏡照戴。 */
const isSunglasses = (item) => /太陽|墨鏡|sunglass|sun-glass/i.test(`${item?.name || ""} ${(item?.tags || []).join(" ")}`);
const SUNNY_RAIN_MAX = 40;

/** 從接近最高分的候選裡,依分數抽一個(2026-11-06)。
 * 舊做法是每組加一點隨機再取最高:組合一多,最高分總會落在同一邊,一點分差就變成「永遠」或「從不」(26° 以上 100% 短褲)。
 * window:差最高分超過這麼多的直接不考慮,扣 2 分以上的(怕雨、冷天短褲、差一級保暖)不會被抽到。
 * temperature:越小越偏高分;差 1 分機率差 e^(1/temperature) 倍。 */
function pickByScore(candidates, { window = 2, temperature = 0.8 } = {}) {
  const top = candidates.reduce((max, entry) => Math.max(max, entry.score), -Infinity);   // 不用 Math.max(...):衣服上百件時組合超過十萬,展開會爆掉
  const near = candidates.filter((entry) => entry.score >= top - window);
  const weights = near.map((entry) => Math.exp((entry.score - top) / temperature));
  let roll = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < near.length; i += 1) {
    roll -= weights[i];
    if (roll <= 0) return near[i];
  }
  return near[near.length - 1];
}

/* ---------- 溫度規則(台灣常見穿法) ---------- */

function targetWarmth(feelsLike) {
  // 2026-11-06 改:28° 以上才只穿薄的(原本 26–29° 長短袖各半,理由卻寫「選透氣的穿」);24–27° 短袖、薄長袖都行(原本 24–25° 短袖 0%、三成帽 T)
  if (feelsLike >= 28) return 1;
  if (feelsLike >= 24) return 1.5;
  if (feelsLike >= 22) return 2.5;
  if (feelsLike >= 18) return 3.5;
  if (feelsLike >= 14) return 5;
  return 6.5;
}

function needOuter(feelsLike, rainProb) {
  return feelsLike < 24 || (rainProb >= 60 && feelsLike < 26);
}

/** 這件外套這個體感穿得住嗎。原本要穿外套就硬穿:衣櫃只有羽絨時 23°、27° 下雨都穿羽絨(2026-11-06 實測 100%) */
const outerFits = (outer, feelsLike) => {
  const warmth = outer.warmth ?? 3;
  return warmth >= 5 ? feelsLike < 18 : warmth >= 4 ? feelsLike < 20 : true;
};

/** 這件洋裝這個體感穿得住嗎:短袖、無袖(1)22° 以上;長袖(2)16–29°;厚的(3)24° 以下。涼的時候外套另外加 */
const dressFits = (dress, feelsLike) => {
  const warmth = dress.warmth ?? 1;
  return warmth >= 3 ? feelsLike <= 24 : warmth >= 2 ? feelsLike >= 16 && feelsLike < 30 : feelsLike >= 22;
};

/** 什麼時候的天氣:打「明天」或晚上 9 點到清晨 5 點看下一個白天(伺服器算好的 weather.tomorrow),打「今天」或白天看現在 */
export function weatherFor(weather, intent = null, now = new Date()) {
  const next = weather?.tomorrow;
  if (!next || intent?.when === "today") return weather;
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Taipei", hour: "numeric", hourCycle: "h23" }).format(now));
  if (intent?.when === "tomorrow") return { ...weather, ...next, tomorrow: null, when: "asked" };
  return hour >= 21 || hour < 5 ? { ...weather, ...next, tomorrow: null, when: "night" } : weather;
}

/** 使用者說的冷熱(warmthDelta)→ 標籤與理由共用的一句話,兩邊不再一個寫冷、一個寫涼。 */
function warmthPhrase(delta) {
  if (delta <= -9) return "當寒流來穿";
  if (delta <= -6) return "當冷天穿";
  if (delta < 0) return "當涼天穿";
  if (delta >= 6) return "當大熱天穿";
  if (delta > 0) return "當熱天穿";
  return null;
}

/* 說了冷熱之後照幾度挑。只做「體感 ± delta」的話,36° 說「冷」還是 30°,照樣短褲拖鞋(2026-10-02 審查 F28);
   所以再給一個上限/下限:說冷就不會高過 25+delta(冷 → 19°,短褲和拖鞋自然被扣掉),說熱就不會低過 21+delta。 */
function adjustedFeelsLike(feelsLike, delta) {
  if (delta < 0) return Math.min(feelsLike + delta, 25 + delta);
  if (delta > 0) return Math.max(feelsLike + delta, 21 + delta);
  return feelsLike;
}

/* ---------- 配色:從 hex 判中性色 / 色相家族 ---------- */

function hexToHsl(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return { h: 0, s: 0, l: 0.5 };
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s, l };
}

export function isNeutral(hex) {
  const { s, l } = hexToHsl(hex);
  return s < 0.22 || l < 0.18 || l > 0.9;
}

/* 配色時當「底色」的:黑白灰之外,很深的(深藍、深咖、墨綠)、很淺的(米白、奶油)、牛仔丹寧、低彩度的大地色
   (卡其、駝、偏灰的橄欖)也算。這些跟什麼都搭。舊版只認黑白灰:「深藍上衣配米白短褲」「白 T 配牛仔褲」被判成
   顏色打架,米白的鞋也因此幾乎配不上有顏色的衣服(2026-10-05 體檢:23° 時 7 雙鞋只輪得到 2 雙)。 */
const baseColorCache = new WeakMap();   // 每件只算一次:主迴圈幾萬種組合都會問
function isBaseColor(item) {
  if (!item?.color) return true;
  let base = baseColorCache.get(item);
  if (base === undefined) {
    const { h, s, l } = hexToHsl(item.color);
    base = isNeutral(item.color) || l < 0.26 || (l > 0.78 && s < 0.6)
      || /牛仔|丹寧|denim|jeans/.test(`${item.name || ""} ${(item.tags || []).join(" ")}`.toLowerCase())
      || (h >= 20 && h <= 65 && s < 0.42);
    baseColorCache.set(item, base);
  }
  return base;
}

/** 這件的顏色在配色裡扮演什麼:底色(跟什麼都搭)或重點色(一套裡只讓它有顏色)。
 *  條件跟 isBaseColor 一模一樣,只是多回一個理由給單品頁講(2026-10-08:顏色區塊改成講「這個顏色在搭配裡做什麼」)。 */
export function colorRole(item) {
  if (!item?.color) return { role: "base", why: "還沒有顏色" };
  const { h, s, l } = hexToHsl(item.color);
  if (isNeutral(item.color)) return { role: "base", why: "黑白灰" };
  if (l < 0.26) return { role: "base", why: "很深的顏色" };
  if (l > 0.78 && s < 0.6) return { role: "base", why: "很淺的顏色" };
  if (/牛仔|丹寧|denim|jeans/.test(`${item.name || ""} ${(item.tags || []).join(" ")}`.toLowerCase())) return { role: "base", why: "丹寧" };
  if (h >= 20 && h <= 65 && s < 0.42) return { role: "base", why: "低彩度的大地色" };
  return { role: "accent", why: "" };
}

/* ---------- 理由句的小幫手(2026-11-29) ---------- */
const LOW_KEY = "整套都是百搭的低調色,顏色不會打架";

/** 「,這套是短袖配短褲」「,這套是厚上衣配長褲」。看保暖度(站主的是標的,自己加的是照品名猜的);
 *  背心、短袖、裙子先看名字和標籤(站主有件 Oversize T 保暖度標 2,標籤寫 short sleeve,不能叫長袖) */
function wornWords(top, bottom) {
  if (top?.part === "dress") return ",這套穿洋裝";
  if (!top || !bottom) return "";
  // 怎麼分短袖、長袖、厚上衣在 garmentCut.js(衣櫃的細分也讀同一份)。厚上衣 = 保暖度 3 以上:帽T、大學T、毛衣
  const topWord = { vest: "背心", short: "短袖", long: "長袖", thick: "厚上衣" }[topCut(top)];
  const { short, skirt } = bottomCut(bottom);
  const bottomWord = short ? (skirt ? "短裙" : "短褲") : (skirt ? "長裙" : "長褲");
  return `,這套是${topWord}配${bottomWord}`;
}

/** 整套都是低調色時,講是哪幾個顏色(品名寫的顏色優先,同 colorLabel;品名寫「米色」照講,colorLabel 沒有單獨的米)。
 *  有一件認不出顏色就用舊句子:不然「混色」那件被濾掉,會講成「整套都是黑色」(2026-11-29 驗收)。
 *  引擎把很深、很淡的有彩色也當底色(酒紅、深梅紫、墨綠):點名時不說「低調色」,說「不搶眼」 */
function lowKeyLine(pieces) {
  const worn = pieces.filter(Boolean);
  const names = worn.map((item) => (/米色/.test(item.name || "") ? "米色" : colorLabel(item.name, item.color)));
  if (!names.length || names.some((name) => !name || name === "混色")) return LOW_KEY;
  const unique = [...new Set(names)];
  const colorful = unique.some((name) => /紅|紫|粉|黃|橘/.test(name) || (/綠/.test(name) && !/橄欖/.test(name)));
  if (unique.length === 1) return `整套都是${unique[0]},顏色不會打架`;
  return colorful ? `${unique.join("、")}都不搶眼,不會打架` : `${unique.join("、")}都是百搭的低調色,不會打架`;
}

/* 試過加「X 昨天才穿過,這次換別件」(2026-11-29):站主衣櫃 1080 次推薦裡 891 次都會冒出來,
   等於又多一句每次都一樣的話,拿掉了。量測在 work/reasons-2026-11-29/ */

export function colorScore(items) {
  const accents = [];
  const accentItems = [];
  for (const item of items) {
    if (!isBaseColor(item)) { accents.push(hexToHsl(item.color)); accentItems.push(item); }
  }
  // 理由用穿搭的話講(2026-10-19 評論:「全中性色」「中性色打底一個主色」是規則的說法)。分數照舊
  if (accents.length <= 1) {
    return { score: 2, label: accents.length ? `只有「${shortName(accentItems[0]?.name, 12)}」有顏色,其他低調色襯著它` : LOW_KEY };
  }
  // 兩個以上主色:色相接近(同家族/鄰近 60°)可接受,差太遠扣分;其中一個顏色不飽和(霧霧的)就沒那麼衝
  let worst = 0, vivid = true;
  for (let i = 0; i < accents.length; i++) {
    for (let j = i + 1; j < accents.length; j++) {
      let diff = Math.abs(accents[i].h - accents[j].h) % 360;
      if (diff > 180) diff = 360 - diff;
      if (diff > worst) { worst = diff; vivid = accents[i].s >= 0.4 && accents[j].s >= 0.4; }
    }
  }
  if (worst < 60) return { score: 1, label: "幾個顏色是同一家族,看起來成套" };
  return vivid ? { score: -3, label: "顏色可能打架" } : { score: -1.5, label: "顏色有點跳" };
}

/* ---------- 風格一致:同一套裡不要一半正式一半運動 ----------
   2026-10-05 體檢(400 次純天氣推薦):34° 有 18% 是拖鞋配襯衫或西裝褲,12° 有 17% 是針織上衣配運動褲。
   分數都是結構性的(≥ 抖動 1.6),不是「偶爾出現」那種偏好。 */
const KIND = {
  dressShirt: (i) => i.part === "upperbody" && (/襯衫/.test(i.name || "") || ["shirt", "button-up", "oxford"].some((tag) => i.tags?.includes(tag))),
  blazer: (i) => /西裝外套|blazer/.test(itemText(i)),
  dressPants: (i) => /西裝褲|西裝長褲|slacks|dress-pants|打褶|pleated/.test(itemText(i)),
  athleticBottom: (i) => i.part === "lowerbody" && /運動|棉褲|sweatpants|sweat-shorts|jogger|束口|球褲/.test(itemText(i)),
  jersey: (i) => /球衣|jersey/.test(itemText(i)),
  hooded: (i) => /帽t|hoodie|連帽/.test(itemText(i)),
  knit: (i) => /針織|毛衣|knit|sweater/.test(itemText(i)),
  shorts: (i) => i.part === "lowerbody" && (/短褲|shorts/.test(itemText(i)) || chosenCut(i) === "shorts"),
  slides: (i) => i.tags?.includes("slides") || /拖鞋|涼鞋/.test(i.name || ""),
  leatherShoe: (i) => /真皮|皮鞋|leather|loafer|oxford|derby/.test(itemText(i)),
  runner: (i) => /慢跑|running|mesh|網布/.test(itemText(i)),
  patterned: (i) => /條紋|格紋|格子|迷彩|印花|圖案|塗鴉|stripe|pinstripe|plaid|camo|graphic/.test(itemText(i)),
};

/* 每件的種類只算一次:主迴圈是 上衣×下身×外套 幾萬種組合,每組都重跑十幾條正規表示式的話,
   一次推薦要多花幾百毫秒(2026-10-05 實測:4000 次推薦從 20 秒變成跑不完) */
const kindCache = new WeakMap();
const NO_KINDS = {};
function kindsOf(item) {
  if (!item) return NO_KINDS;   // 洋裝那套沒有下身
  let kinds = kindCache.get(item);
  if (!kinds) {
    kinds = {};
    for (const [name, test] of Object.entries(KIND)) kinds[name] = Boolean(test(item));
    kindCache.set(item, kinds);
  }
  return kinds;
}

function styleClash(top, bottom, outer) {
  const t = kindsOf(top), b = kindsOf(bottom), o = outer ? kindsOf(outer) : null;
  let penalty = 0;
  if ((t.dressShirt || o?.blazer) && b.athleticBottom) penalty -= 2.5;
  if (t.knit && b.athleticBottom) penalty -= 1.2;
  if (t.jersey && b.dressPants) penalty -= 2.5;
  if (o) {
    if (o.blazer && b.shorts) penalty -= 3;
    if (o.blazer && t.hooded) penalty -= 2.5;
    if (o.jersey && (t.dressShirt || b.dressPants)) penalty -= 2.5;
    if (o.hooded && t.hooded) penalty -= 2;   // 帽子疊帽子
  }
  if (Number(Boolean(t.patterned)) + Number(Boolean(b.patterned)) + Number(Boolean(o?.patterned)) >= 2) penalty -= 1.8;   // 花的只留一件
  return penalty;
}

function shoeClash(shoe, top, bottom, outer, sportyIntent) {
  const s = kindsOf(shoe), t = kindsOf(top), b = kindsOf(bottom), o = outer ? kindsOf(outer) : null;
  const dressy = t.dressShirt || b.dressPants || o?.blazer;
  let penalty = 0;
  if (s.slides) {
    if (dressy || t.knit) penalty -= 3.5;
    else if (!b.shorts) penalty -= 1.5;   // 拖鞋配長褲
  }
  if (s.leatherShoe && (b.athleticBottom || t.jersey || o?.jersey)) penalty -= 2;
  if (s.runner && !sportyIntent && (b.dressPants || o?.blazer)) penalty -= 1.5;
  return penalty;
}

/* ---------- 色系:「全黑」「黑白」「大地色」「淺色」「藍色系」 ---------- */
const PALETTES = [
  { key: "black", label: "全黑", keys: ["全黑", "一身黑", "全身黑", "all black", "黑到底"], test: (c) => c.l < 0.12 || (c.l < 0.3 && c.s < 0.15) },   // 深藍(亮度低但有彩度)不算黑
  { key: "mono", label: "黑白灰", keys: ["黑白", "無彩色", "極簡", "素一點", "素色", "太花", "太誇張", "太搶眼", "太高調", "太鮮豔"], test: (c) => c.s < 0.16 || c.l < 0.16 || c.l > 0.88 },
  { key: "earth", label: "大地色", keys: ["大地", "奶茶", "卡其色系", "駝色系", "暖色"], test: (c) => (c.h >= 18 && c.h <= 75 && c.s > 0.08 && c.s < 0.62 && c.l > 0.2) || (c.l > 0.78 && c.h >= 25 && c.h <= 70 && c.s > 0.12) },
  { key: "light", label: "淺色系", keys: ["淺色", "亮一點", "明亮", "清爽", "顏色亮", "白色系", "不要那麼黑", "不要全黑"], test: (c) => c.l > 0.62 },
  { key: "dark", label: "深色系", keys: ["深色", "低調", "暗色", "暗一點", "沉穩", "耐髒"], test: (c) => c.l < 0.32 },
  { key: "color", label: "有點顏色", keys: ["有顏色", "繽紛", "鮮豔", "活潑", "跳一點", "不要那麼素", "彩色"], test: (c) => c.s > 0.3 && c.l > 0.25 && c.l < 0.8 },
];
const PALETTE_CLEAR = ["顏色隨便", "顏色都可以", "不限顏色", "顏色不拘", "正常顏色", "不用管顏色"];

function paletteOf(t) {
  if (PALETTE_CLEAR.some((key) => t.includes(key))) return null;
  const fixed = PALETTES.find((palette) => palette.keys.some((key) => t.includes(key)));
  if (fixed) return { key: fixed.key, label: fixed.label };
  // 「藍色系」「一身綠」「整套卡其」:顏色字＋色系
  if (/色系|一身|整套|全身|都穿/.test(t)) {
    const color = detectColor(t);
    if (color) return { key: `color:${color.key}`, label: `${COLOR_NAME[color.key]}色系` };
  }
  return undefined;   // 這句話沒講色系
}

/** 指定的色系 → 判斷「這一件合不合」的函式(看單品,不只看色碼)。 */
function paletteTest(palette) {
  if (!palette) return null;
  const hsl = palette.key.startsWith("color:")
    ? COLOR_WORDS.find((spec) => spec.key === palette.key.slice(6))?.test
    : PALETTES.find((entry) => entry.key === palette.key)?.test;
  if (!hsl) return null;
  const byHex = (item) => Boolean(item?.color) && hsl(hexToHsl(item.color));
  if (palette.key !== "black" && palette.key !== "color:black") return byHex;
  // 品名講明是別的顏色、色碼又暗又灰的(「深藍棉質翻領拉鍊夾克」#292d37、「深橄欖棕西裝外套」),色碼會被當成黑,
  // 「全黑」配出深藍夾克就是這樣來的(2026-10-05)。品名有「黑」、或沒講顏色的,才照色碼
  const otherWords = COLOR_WORDS.filter((spec) => spec.key !== "black").flatMap((spec) => spec.words);
  return (item) => {
    const name = String(item?.name || "");
    if (!/黑|black/i.test(name) && otherWords.some((word) => name.includes(word))) return false;
    return byHex(item);
  };
}

/** 單品合不合指定的色系:合 +1.3、不合 -1.3(蓋得過抖動,整套三四件加起來就很一致);沒指定回 0。
 *  strict(「全黑」「黑白灰」「藍色系」這種講明顏色的)不合扣 3:連按「再推薦」時剛推過的那件最多扣 2.8,
 *  只扣 1.3 擋不住,換一套就跑出深藍、球衣(2026-10-05 體檢:全黑 20° 連按 60 次有 21 次混別色)。 */
function paletteItemScore(item, test, strict = false) {
  if (!test || !item?.color) return 0;
  return test(item) ? 1.3 : strict ? -3 : -1.3;
}
const isStrictPalette = (palette) => Boolean(palette && (palette.key === "black" || palette.key === "mono" || palette.key.startsWith("color:")));

/* ---------- 場合意圖:把一句話(「面試」「下雨天上課」「運動」)轉成挑衣偏好 ----------
 * 純關鍵字規則,零依賴、零成本、決定論 —— 和引擎其他規則同一個世界觀,不呼叫任何 API。
 * occasions 詞彙太薄(只有 school/out/sport),所以正式度靠 name + tags 判。 */

const FORMAL_CUES = ["襯衫", "shirt", "西裝", "suit", "blazer", "西裝褲", "slacks", "chino", "卡其", "皮鞋", "皮革", "leather", "loafer", "oxford", "derby", "大衣", "coat", "羊毛", "wool", "tailored", "條紋襯衫", "polo"];
const SPORTY_CUES = ["運動", "sport", "球衣", "jersey", "sweat", "帽t", "hoodie", "連帽", "track", "jogger", "棉褲", "機能", "mesh", "網布", "running", "慢跑", "排汗", "athletic", "sneaker", "gym", "拖鞋", "slides"];
// 「休閒」(2026-10-20):名字寫「休閒鞋」的兩雙(酒紅麂皮三線、黑色真皮厚底),標籤只有 sneakers/leather,
// 舊版「怎麼判斷的」說酒紅那雙只偏運動,跟名字對不上。評分照常兩邊都算(intentItemScore)
const CASUAL_CUES = ["denim", "丹寧", "jeans", "牛仔", "distressed", "破損", "baggy", "寬版", "oversize", "tee", "t恤", "t-shirt", "短褲", "shorts", "canvas", "帆布", "休閒", "casual", "cotton", "棉"];

// 意圖規則:由「最正式」往「最休閒」排,取第一個命中的當 formality。
// 詞彙表(2026-09-21 補齊:站主打「工作」被回沒聽懂)。長詞先於短詞、正式先於休閒。
const INTENT_FORMALITY = [
  // 最前面:字面上跟後面撞的(「看棒球」不是去運動)。boost = 這個場合特別想看到的單品
  { formality: "casual", label: "看球賽", boost: ["球衣", "jersey"], keys: ["看球", "看棒球", "看籃球", "看比賽", "看職棒", "進場", "球場看", "應援"] },
  { formality: "formal", label: "正式場合", keys: ["面試", "interview", "正式", "正裝", "上台", "報告", "簡報", "發表", "presentation", "婚禮", "wedding", "喜宴", "喜酒", "婚宴", "訂婚", "伴郎", "喪禮", "告別式", "典禮", "畢業", "頒獎", "見家長", "商務", "演講", "開會", "會議", "meeting", "面談", "口試", "答辯", "見客戶", "提案"] },
  { formality: "smart", label: "得體一點", keys: ["約會", "date", "吃飯", "聚餐", "晚餐", "dinner", "餐廳", "下午茶", "咖啡廳", "咖啡店", "見面", "看展", "展覽", "工作", "上班", "打工", "實習", "辦公", "公司", "拜訪", "拍照", "約拍", "證件照", "大頭照", "畢業照", "派對", "party", "演唱會", "音樂會", "酒吧", "夜店", "喝酒", "同學會", "聚會", "聯誼", "相親", "家教", "慶生", "生日", "尾牙", "春酒", "告白", "女朋友", "男朋友", "女友", "男友", "曖昧", "約"] },
  { formality: "sporty", label: "運動", activity: "sport", keys: ["運動", "健身", "gym", "跑步", "慢跑", "run", "打球", "打棒球", "打籃球", "打羽球", "籃球", "羽球", "桌球", "網球", "排球", "足球", "游泳", "瑜珈", "重訓", "爬山", "登山", "hiking", "騎車", "單車", "腳踏車", "健走", "workout", "練球", "棒球"] },
  { formality: "casual", label: "上課", occasionPref: "school", keys: ["上完課", "下課", "放學", "上課", "上學", "學校", "class", "school", "考試", "圖書館", "念書", "讀書", "自習", "實驗室", "社團"] },
  { formality: "casual", label: "在家耍廢", keys: ["耍廢", "在家", "宅", "躺", "睡", "休息", "放假", "廢"] },
  { formality: "casual", label: "去海邊", boost: ["短褲", "shorts", "拖鞋", "slides"], keys: ["海邊", "沙灘", "墾丁", "玩水", "泳池"] },
  { formality: "casual", label: "日常出門", keys: ["出門", "日常", "隨便", "逛街", "出去玩", "出遊", "旅行", "旅遊", "野餐", "露營", "看電影", "買菜", "超市", "便利商店", "倒垃圾", "見朋友", "朋友", "拜拜", "散步", "chill", "夜市", "洗車", "醫院", "看醫生", "診所", "回家", "過年", "回老家", "掃墓", "拜年", "買東西", "宵夜", "早餐", "遛狗", "搭車", "坐車", "高鐵", "機場", "銀行", "郵局", "理髮", "剪頭髮", "接人", "載人", "兜風"] },
];

/** 把使用者輸入解析成意圖;沒任何關鍵字命中就回 { understood: null },讓引擎照天氣走。 */
// 一句講了兩個場合,哪種才值得提醒:另一個比照著挑的更正式(看球賽後去約會),或一個要運動、一個不是(上班後去健身)。
// 照著挑的比較正式時,另一個穿這套也過得去(面試完去吃飯、上班開會、去公司面試),不講(驗收:舊版這幾句都誤報)
const DRESS_RANK = { casual: 0, smart: 1, formal: 2 };
function dressConflict(chosen, other) {
  if (chosen === "sporty" || other === "sporty") return chosen !== other && !(chosen === "sporty" && other === "casual");
  return (DRESS_RANK[other] ?? 0) > (DRESS_RANK[chosen] ?? 0);
}

// 否定:「不想穿太正式」「不要太正式」「不冷」不該命中正式/冷。把否定詞連同後面 4 個字一起挖掉再比對。
const NEG_WORDS = ["不想", "不要", "不用", "不太", "沒有要", "不想要", "別穿", "別太", "不冷", "不熱", "不涼", "不會冷", "不會熱", "不下雨"];

export function parseIntent(text) {
  const raw = (text || "").trim();
  if (!raw) return null;
  // 「不要外套」「不穿短褲」先挖出來當排除條件(parseExclusions),場合照剩下的字判。
  // 不先挖的話,下面的否定處理會把「不要」後面 4 個字一起挖掉:「不要外套去上課」連「去上」都被挖走,只剩「課」
  const exclusions = parseExclusions(raw);
  let t = exclusions.rest;
  for (const n of NEG_WORDS) {
    let i;
    while ((i = t.indexOf(n)) !== -1) t = `${t.slice(0, i)} ${t.slice(i + n.length + 4)}`;
  }
  const has = (list) => list.some((k) => t.includes(k.toLowerCase()));

  let formality = null, label = null, activity = null, occasionPref = null, boost = null, guessed = false, heard = null;
  // 一句講了兩個場合(「上完課去約會」):一套只能照一個,照排前面的那條;正式程度不同的另一個記下來,回覆時老實說。
  // 用過的字先挖掉,「看棒球」的「棒球」才不會再被運動那條撿到
  const alsoHeard = [];
  let rest = t;
  for (const rule of INTENT_FORMALITY) {
    const key = rule.keys.find((k) => rest.includes(k.toLowerCase()));
    if (!key) continue;
    if (!formality) {
      formality = rule.formality; label = rule.label; heard = key;   // heard:使用者自己講的那個字,回覆時照他的說法講
      activity = rule.activity || null; occasionPref = rule.occasionPref || null; boost = rule.boost || null;
    } else if (dressConflict(formality, rule.formality)) alsoHeard.push(key);
    for (const k of [...rule.keys].sort((a, b) => b.length - a.length)) rest = rest.split(k.toLowerCase()).join(" ");
  }
  // 地點列不完(全聯、KTV、補習班、牙醫…):句子長得像「要去哪、要吃什麼」就當成一般出門,不回「沒學過」;
  // 但記下這是猜的,回覆時講「沒學過,先當一般出門挑」
  if (!formality && /去|吃|喝|買|逛|看|找|陪|載|接|拿|領|搭|坐/.test(t) && !/換|穿|脫|那件|這件|那雙|這雙/.test(t)) {
    formality = "casual"; label = "日常出門"; guessed = true;
  }

  // 天氣覆寫(和場合獨立):使用者可能同時提到冷熱或雨
  let warmthDelta = 0;
  if (has(["寒流"])) warmthDelta = -9;
  else if (has(["冷", "天冷", "變冷"])) warmthDelta = -6;
  else if (has(["涼", "微涼"])) warmthDelta = -3;
  else if (has(["很熱", "超熱", "大熱天", "炎熱"])) warmthDelta = 6;
  else if (has(["熱"])) warmthDelta = 5;
  const forceRainy = has(["下雨", "會下雨", "雨天", "雷雨", "陣雨", "下雨天", "颱風", "大雨", "暴雨", "梅雨", "淋雨", "會濕"]);
  const palette = paletteOf(t) || null;
  const when = has(["明天", "明日", "明早", "明晚"]) ? "tomorrow" : has(["今天", "今日", "今晚", "現在"]) ? "today" : null;

  const intent = { raw, understood: null, formality, label, activity, occasionPref, boost, warmthDelta, forceRainy, palette, exclude: exclusions.list, alsoHeard, guessed, heard, when };
  intent.understood = describeIntent(intent);
  return intent;
}

/** 「正式場合 · 當冷天穿 · 全黑」:聽懂了什麼,給畫面上那一行用。什麼都沒有回 null。 */
function describeIntent(intent) {
  const bits = [];
  if (intent.when) bits.push(intent.when === "tomorrow" ? "明天" : "今天");
  if (intent.label) bits.push(intent.label);
  if (intent.warmthDelta) bits.push(warmthPhrase(intent.warmthDelta));
  if (intent.forceRainy) bits.push("當下雨天");
  if (intent.palette) bits.push(intent.palette.label);
  // 不要的東西也是採用的條件;「不要上衣」這種做不到的不列(引擎會另外講沒照做)
  for (const ex of intent.exclude || []) if (!(ex.whole && CORE_SLOT.has(ex.slot))) bits.push(`不要${ex.word}`);
  return bits.length ? bits.join(" · ") : null;
}

// 標籤「shortsleeve」(短袖)裡剛好有「shorts」這幾個字母:不換掉的話,三件短袖襯衫會被當成短褲,
// 正式場合被扣分、判斷說明寫「有短褲」(2026-10-19 查到)。換成「short-sleeve」就不會撞到
const itemText = (item) => `${item.name || ""} ${(item.tags || []).join(" ")}`.toLowerCase().replace(/shortsleeve/g, "short-sleeve");
// 判正式/運動/休閒用的字:品牌名裡的字不算。「白色V領合身短袖(Polo Ralph Lauren)」是 T 恤、
// 「深藍連帽防風外套(Polo Ralph Lauren)」是防風外套,都不是 Polo 衫(審查 F15)。
// 「卡其」是顏色也是褲型(chino):只有長褲的卡其算正式線索,卡其色 T 恤、卡其短褲不算
// (2026-10-19 評論:畫面寫「深藍斜紋棉休閒短褲」有「卡其褲」,算正式,讓人懷疑分類)
const isLongPants = (item) => item?.part === "lowerbody" && chosenCut(item) !== "shorts" && !/短褲|shorts/.test(itemText(item));
// 英文標籤拼字撞到線索(驗收 2026-10-19):sweatshirt 含 shirt → 大學T、衛衣被當正式;sweater 含 sweat → 毛衣被當運動;
// t-shirt 含 shirt → T 恤被當正式。比對前先換成不會撞到的說法
const styleText = (item) => {
  const text = itemText(item).replace(/polo\s*ralph\s*lauren|polo-rl/g, " ")
    .replace(/sweatshirt/g, " sweat-crew ").replace(/sweater/g, " knit ").replace(/t-shirt/g, " tee ");
  return isLongPants(item) ? text : text.replace(/卡其|chino/g, " ");
};
const isShorts = (item) => chosenCut(item) === "shorts" || /短褲|shorts/.test(itemText(item));

/** 單品對某 formality 的貼合度。權重刻意 ≥1.2 —— 主迴圈每組帶 ±1.6 抖動,太小的偏好會被抖動吃掉
 *  (見主迴圈註解);但「說了正式就穩定挑正式」是要蓋過抖動的『持續偏好』,不是機率性出場,所以夠大就行。*/
function intentItemScore(item, intent) {
  if (!intent || !intent.formality) return 0;
  const text = styleText(item);
  const hit = (list) => list.some((k) => text.includes(k.toLowerCase()));
  const formal = hit(FORMAL_CUES), sporty = hit(SPORTY_CUES), casual = hit(CASUAL_CUES);
  let s = 0;
  if (intent.formality === "formal") s = (formal ? 2 : 0) + (sporty ? -3 : 0) + (casual ? -1 : 0);
  else if (intent.formality === "smart") s = (formal ? 1.4 : 0) + (sporty ? -2.2 : 0) + (casual ? -0.4 : 0);
  else if (intent.formality === "sporty") s = (sporty ? 2 : 0) + (formal ? -1.6 : 0);
  else if (intent.formality === "casual") s = (casual ? 0.6 : 0) + (formal ? -0.6 : 0);
  // 正式/得體場合:拖鞋、涼鞋再怎麼熱也不該出現,額外重扣蓋過熱天的 +0.8 加分
  if ((intent.formality === "formal" || intent.formality === "smart")
    && (item.tags?.includes("slides") || /拖鞋|涼鞋/.test(item.name || ""))) s -= 2.5;
  // 正式場合不穿短褲,再熱也一樣(審查 F15)。只套 formal:約會(smart)熱天穿短褲是合理的
  if (intent.formality === "formal" && isShorts(item)) s -= 4;
  // 卡其、斜紋這種剪裁的短褲,得體場合加分:2026-10-19 起卡其短褲不再算「正式」線索(說明會寫「偏休閒」,那才是實話),
  // 但約會熱天少了這 1.4 分,36° 短褲從 100% 掉到 1%、下身八成擠到同一件西裝褲(驗收實跑)。分數補回來,說法維持
  if (intent.formality === "smart" && isShorts(item) && /卡其|chino|斜紋|twill/.test(itemText(item))) s += 1.4;
  const pref = intent.activity === "sport" ? "sport" : intent.occasionPref;
  if (pref && item.occasions?.includes(pref)) s += 0.6;
  // 這個場合特別想看到的(看球賽 → 球衣、去海邊 → 短褲拖鞋)
  if (intent.boost?.some((word) => text.includes(word))) s += 1.8;
  return s;
}

/** 品名太長截短給理由用;截到括號裡面就整個括號拿掉(不留「(TOD'…」這種半截)。 */
function shortName(name, max = 14) {
  const text = String(name || "");
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  const open = Math.max(cut.lastIndexOf("("), cut.lastIndexOf("（"));
  if (open > 0 && cut.indexOf(")", open) < 0 && cut.indexOf("）", open) < 0) cut = cut.slice(0, open);
  cut = cut.replace(/[\s(（【\[]+$/, "");
  // 截掉的只是最後的品牌括號(「黑色真皮厚底休閒鞋(TOD'S)」)就不加「…」:名字是完整的,加了像後面還有字
  return /^\s*[(（][^()（）]*[)）]\s*$/.test(text.slice(cut.length)) ? cut : `${cut}…`;
}

/** 一件單品命中的風格線索:正式、運動、休閒各取最先命中的那個字(給理由面板用,讓評分不是黑盒)。 */
export function cueHits(item) {
  const text = styleText(item);
  const find = (list, kind) => { const w = list.find((k) => text.includes(k.toLowerCase())); return w ? { w, kind } : null; };
  // 短褲再怎麼樣都不算正式:場合評分本來就扣短褲,說法要跟著一致
  const formal = /短褲|shorts/.test(itemText(item)) ? null : find(FORMAL_CUES, "正式");
  return [formal, find(SPORTY_CUES, "運動"), find(CASUAL_CUES, "休閒")].filter(Boolean);
}
/** 只要一個的時候:正式優先,再來運動、休閒 */
function cueHit(item) {
  return cueHits(item)[0] || null;
}

/* 線索詞的中文說法:給理由面板看,不影響比對 */
const CUE_ZH = {
  shirt: "襯衫", suit: "西裝", blazer: "西裝外套", slacks: "西裝褲", chino: "卡其褲", leather: "皮革", loafer: "樂福鞋",
  oxford: "牛津布", derby: "德比鞋", coat: "大衣", wool: "羊毛", tailored: "剪裁", polo: "Polo 衫",
  sport: "運動", jersey: "球衣", sweat: "棉質運動", "帽t": "帽T", hoodie: "帽T", track: "運動", jogger: "束口褲", mesh: "網布",
  running: "慢跑", athletic: "運動", sneaker: "球鞋", gym: "運動", slides: "拖鞋",
  denim: "丹寧", jeans: "牛仔褲", "t恤": "T 恤", distressed: "破損", baggy: "寬版", oversize: "寬版", tee: "T 恤", "t-shirt": "T 恤",
  shorts: "短褲", canvas: "帆布", casual: "休閒", cotton: "棉",
};

/* ---------- 單品請求:「換成黑色襯衫」「脫掉外套」 ----------
 * 對應 drape 的 request route(specific item / remove a piece),一樣純關鍵字。 */

// 槽位關鍵字:長詞排前、外套組排在上衣前 —— 免得「帽T」被配件的「帽」搶走、「襯衫外套」被上衣的「襯衫」搶走。
const SLOT_WORDS = [
  { slot: "wholebody_up", words: ["襯衫外套", "棒球外套", "外套", "夾克", "大衣", "風衣", "罩衫", "球衣"] },
  { slot: "upperbody", words: ["帽t", "衛衣", "大學t", "襯衫", "polo", "t恤", "tee", "毛衣", "針織", "背心", "長袖", "短袖", "上衣", "衣服"] },
  { slot: "dress", words: ["連身裙", "洋裝"] },   // 排在下身前面:「連身裙」裡有「裙」
  { slot: "lowerbody", words: ["牛仔褲", "西裝褲", "短褲", "長褲", "褲子", "褲", "短裙", "長裙", "裙子", "裙"] },
  { slot: "shoes", words: ["拖鞋", "涼鞋", "皮鞋", "球鞋", "慢跑鞋", "靴", "鞋"] },
  { slot: "socks", words: ["襪"] },
  { slot: "bag", words: ["後背包", "背包", "側背包", "腰包", "包包", "包"] },
  { slot: "eyewear", words: ["墨鏡", "眼鏡"] },
  { slot: "wrist", words: ["手錶", "手環", "錶"] },
  { slot: "belt", words: ["皮帶", "腰帶"] },
  { slot: "necklace", words: ["項鍊"] },
  { slot: "ring", words: ["戒指"] },
  { slot: "accessories_up", words: ["帽子", "圍巾", "帽"] },
];
// 太泛的品類字(幾乎沒有單品名稱含「上衣」「鞋」),只用來定槽位、不拿去比對名稱
const GENERIC_CATEGORY = new Set(["上衣", "衣服", "褲", "褲子", "鞋", "包", "包包", "襪", "錶", "帽"]);
// 品類同義詞:名稱是中文、tags 常是英文,兩邊都認
const CATEGORY_ALIASES = {
  "球鞋": ["球鞋", "慢跑鞋", "運動鞋", "sneaker", "running"],
  "皮鞋": ["皮鞋", "真皮", "皮革", "leather", "loafer", "oxford", "derby"],
  "t恤": ["t恤", "tee", "t-shirt"],
  "帽t": ["帽t", "hoodie", "連帽"],
  "衛衣": ["衛衣", "sweatshirt", "crewneck"],
  "毛衣": ["毛衣", "針織", "knit", "sweater"],
  "針織": ["針織", "knit", "毛衣"],
  "襯衫": ["襯衫", "button"],
  "牛仔褲": ["牛仔", "丹寧", "denim", "jeans"],
  "西裝褲": ["西裝褲", "slacks", "打褶"],
  "短褲": ["短褲", "shorts"],
  "長褲": ["長褲", "pants", "trousers"],
  "裙子": ["裙", "skirt"],
  "裙": ["裙", "skirt"],
  "洋裝": ["洋裝", "連身裙", "dress"],
  "連身裙": ["洋裝", "連身裙", "dress"],
  "後背包": ["後背包", "backpack"],
  "背包": ["背包", "backpack"],
  "腰包": ["腰包", "waist"],
  "側背包": ["側背", "斜背", "單肩", "crossbody"],
  "外套": ["外套", "jacket", "coat"],
  "夾克": ["夾克", "jacket"],
  "大衣": ["大衣", "coat"],
  "球衣": ["球衣", "jersey"],
  "拖鞋": ["拖鞋", "slides"],
  "涼鞋": ["涼鞋", "sandal"],
  "靴": ["靴", "boot"],
};

/* ---------- 「不要外套」「不穿短褲」「別帶包」:句子裡講明不要的東西(2026-10-18) ----------
 * 舊版一句話只走一條路:「今天去上課,不要外套」先被判成「脫掉外套」就回話了,「上課」解析出來卻沒用上,
 * 只回一句「身上本來就沒穿外套」(本人實測回報)。現在先把每一段「否定詞＋品類」挖出來當排除條件,
 * 場合照剩下的字判;引擎挑之前把這些排掉,「再推薦一套」「再正式一點」也照樣不挑。
 * 驗收(同日,代理跑約 4000 句新舊對照)抓到的邊界都寫在下面各段的註解裡。 */
const NO_WORDS = ["不太想要", "不太想穿", "不太想", "不想要", "不想穿", "不想帶", "不需要", "不必穿", "不必", "不要穿", "不要帶", "不要戴",
  "不用穿", "不用帶", "不用戴", "不要", "不穿", "不帶", "不戴", "不揹", "不背", "別穿", "別帶", "別戴", "免穿", "不用"];
// 「外套不要」「包包就不用了」:品類在前的說法。否定詞後面要是句尾或標點,「外套不要太厚」才不會被當成不要外套
const AFTER_NO = ["不需要", "不要", "不用", "不穿", "不帶", "不必", "免了"];
// 「不要外套跟短褲」:連接詞後面那件也算不要。逗號不算:「不要外套,包包要能裝電腦」的包包是要的
const NO_LINKS = ["還有", "跟", "和", "及", "與", "或", "、"];
// 「不要外套太厚」「不要褲子太緊」講的是樣子,不是不要那件
const NOT_EXCLUDE_AFTER = ["太", "很", "那麼", "這麼", "過", "要", "得"];
// 講這些字 = 那一格整個不要(「不要外套」是不穿外套);其他字只避開那一類(「不要短褲」照樣要穿褲子)
const WHOLE_SLOT_WORDS = new Set(["外套", "上衣", "衣服", "洋裝", "連身裙", "褲", "褲子", "鞋", "鞋子", "襪", "襪子", "包", "包包", "眼鏡", "墨鏡", "手錶", "手環", "錶", "皮帶", "腰帶", "項鍊", "戒指", "帽子", "帽", "圍巾"]);
const CORE_NAME = { upperbody: "上衣", lowerbody: "下身", shoes: "鞋子" };
const CLAUSE_BREAK = /[\s,，。.!！?？、;；:：]/;
let slotWordList = null;
const slotWordsByLength = () => {
  if (!slotWordList) slotWordList = SLOT_WORDS.flatMap((group) => group.words.map((word) => ({ word, slot: group.slot }))).sort((a, b) => b.word.length - a.word.length);
  return slotWordList;
};
// 品類前面可以夾的顏色、款式字(「不要黑色外套」「不要連帽外套」「不要運動鞋」)
let modifierList = null;
const modifiersByLength = () => {
  if (!modifierList) {
    modifierList = [...COLOR_WORDS.flatMap((color) => color.words.flatMap((word) => [`${word}色`, word])), ...DESCRIPTORS.flat()]
      .map((word) => word.toLowerCase()).sort((a, b) => b.length - a.length);
  }
  return modifierList;
};

/** 挖出「否定詞＋(顏色/款式)＋品類」和「品類＋否定詞」:回 { list, rest: 這幾段換成空白之後的句子(小寫,長度跟原句一樣) }。
 *  list 每項 { slot, word: 原句裡的字, cat: 品類字, whole: 整格不要, color: 顏色 key, desc: 款式字組 }。
 *  「不要換上衣」「不要動外套」「不要那麼黑」後面接的不是品類,不算。 */
export function parseExclusions(text) {
  const orig = String(text || "");
  let t = orig.toLowerCase();
  const list = [];
  const negs = [...NO_WORDS].sort((a, b) => b.length - a.length);
  const add = (ex) => { if (!list.some((old) => old.slot === ex.slot && old.word === ex.word)) list.push(ex); };
  const blank = (from, to) => { t = `${t.slice(0, from)}${" ".repeat(to - from)}${t.slice(to)}`; };
  const slotAt = (at) => {
    const hit = slotWordsByLength().find(({ word }) => t.startsWith(word, at));
    if (!hit) return null;
    let end = at + hit.word.length;
    if ((hit.word === "襪" || hit.word === "帽" || hit.word === "鞋") && t[end] === "子") end += 1;
    return { slot: hit.slot, end };
  };
  // 從 at 開始讀「(顏色/款式,最多兩個)＋品類」
  const read = (at) => {
    let k = at;
    const mods = [];
    for (let n = 0; n < 2 && !slotAt(k); n += 1) {
      const mod = modifiersByLength().find((word) => t.startsWith(word, k));
      if (!mod) break;
      mods.push(mod);
      k += mod.length;
    }
    const hit = slotAt(k);
    if (!hit) return null;
    if (NOT_EXCLUDE_AFTER.some((word) => t.startsWith(word, hit.end))) return null;
    const cat = t.slice(k, hit.end);
    const color = mods.map((mod) => detectColor(mod)).find(Boolean) || null;
    const desc = mods.filter((mod) => !detectColor(mod))
      .map((mod) => DESCRIPTORS.find((group) => group.some((word) => word.toLowerCase() === mod))).filter(Boolean);
    return { end: hit.end, ex: { slot: hit.slot, word: orig.slice(at, hit.end), cat, whole: !mods.length && WHOLE_SLOT_WORDS.has(cat), color: color ? color.key : null, desc } };
  };
  // 1) 否定詞在前:「不要外套」「不用帶包」「不要黑色外套」
  let i = 0;
  while (i < t.length) {
    const neg = negs.find((word) => t.startsWith(word, i));
    if (!neg) { i += 1; continue; }
    let j = i + neg.length;
    if (j < t.length && "穿帶戴揹".includes(t[j])) j += 1;
    const got = read(j);
    if (!got) { i = j; continue; }
    add(got.ex);
    let end = got.end;
    for (;;) {
      const link = NO_LINKS.find((word) => t.startsWith(word, end));
      if (!link) break;
      const next = read(end + link.length);
      if (!next) break;
      add(next.ex);
      end = next.end;
    }
    blank(i, end);
    i = end;
  }
  // 2) 品類在前:「上課,外套不要」「包包就不用了」
  let k = 0;
  while (k < t.length) {
    const hit = slotAt(k);
    if (!hit) { k += 1; continue; }
    let m = hit.end;
    if (t[m] === "就" || t[m] === "也") m += 1;
    const no = AFTER_NO.find((word) => t.startsWith(word, m));
    if (no) {
      let stop = m + no.length;
      if (t[stop] && "了啦吧喔".includes(t[stop])) stop += 1;
      if (stop >= t.length || CLAUSE_BREAK.test(t[stop])) {
        const cat = t.slice(k, hit.end);
        add({ slot: hit.slot, word: orig.slice(k, hit.end), cat, whole: WHOLE_SLOT_WORDS.has(cat), color: null, desc: [] });
        blank(k, stop);
        k = stop;
        continue;
      }
    }
    k = hit.end;
  }
  return { list, rest: t };
}

/** 一條排除條件 → 判斷某件衣服算不算被排除。只看同一格:「不要牛仔褲」不連帶排掉丹寧外套、丹寧包(驗收抓到)。 */
function exclusionTest(ex) {
  const catWords = WHOLE_SLOT_WORDS.has(ex.cat) || GENERIC_CATEGORY.has(ex.cat) ? null : (CATEGORY_ALIASES[ex.cat] || [ex.cat]).map((word) => word.toLowerCase());
  const color = ex.color ? COLOR_WORDS.find((spec) => spec.key === ex.color) : null;
  const otherColorWords = color ? COLOR_WORDS.filter((spec) => spec.key !== color.key).flatMap((spec) => spec.words) : [];
  return (item) => {
    if (item.part !== ex.slot) return false;
    const text = itemText(item);
    if (catWords && !catWords.some((word) => text.includes(word))) return false;
    if (color) {
      // 品名寫了這個顏色就算;寫了別的顏色就不算(深藍不是黑);沒寫才看色碼
      const name = String(item.name || "");
      const named = color.words.some((word) => name.includes(word));
      if (!named && (otherColorWords.some((word) => name.includes(word)) || !item.color || !color.test(hexToHsl(item.color)))) return false;
    }
    if (ex.desc?.length && !ex.desc.every((group) => group.some((word) => text.includes(word.toLowerCase())))) return false;
    return true;
  };
}

/** 推薦前套上排除條件。上衣、下身、鞋整格拿掉做不到(總得穿);避開某一類會讓那格空掉也不做。
 *  回 { items, locked, applied: 照做的字, notes: 沒照做的原因, noOuter, unlocked: 因此放掉的鎖 }。 */
function applyExclusions(items, locked, exclude) {
  const out = { items, locked, applied: [], notes: [], noOuter: false, unlocked: [] };
  if (!exclude?.length) return out;
  out.locked = { ...locked };
  const release = (test) => {
    for (const [slot, item] of Object.entries(out.locked)) {
      if (item && test(item)) { delete out.locked[slot]; out.unlocked.push(slot); }
    }
  };
  for (const ex of exclude) {
    if (ex.whole) {
      if (CORE_SLOT.has(ex.slot)) {
        out.notes.push(`「不要${ex.word}」沒照做:${CORE_NAME[ex.slot]}總得穿;想換掉身上那件,說「換一件${CORE_NAME[ex.slot]}」`);
        continue;
      }
      out.items = out.items.filter((item) => item.part !== ex.slot);
      release((item) => item.part === ex.slot);
      if (ex.slot === "wholebody_up") {
        out.noOuter = true;
        // 名字叫「針織外套」「連帽外套」卻建檔在上衣的:看起來就是外套,也一起避開(上衣不能因此空掉)。
        // 驗收跑 300 次「上課,不要外套」有 15% 上衣格是這種,看起來像沒照做
        const looksOuter = (item) => item.part === "upperbody" && /外套|jacket/i.test(item.name || "");
        const rest = out.items.filter((item) => !looksOuter(item));
        if (rest.some((item) => item.part === "upperbody")) { out.items = rest; release(looksOuter); }
      }
      out.applied.push(ex.word);
      continue;
    }
    const listed = exclusionTest(ex);
    // 「不要裙子」:洋裝也是裙子,有上衣和下身可穿就一起避開
    const skirts = /裙/.test(ex.word) && ex.slot === "lowerbody";
    const hit = skirts && ["upperbody", "lowerbody"].every((part) => out.items.some((item) => item.part === part && !listed(item)))
      ? (item) => item.part === "dress" || listed(item) : listed;
    const rest = out.items.filter((item) => !hit(item));
    if (rest.length === out.items.length) { out.notes.push(`櫃裡沒有${ex.word},「不要${ex.word}」不用特別避開`); continue; }
    if (CORE_SLOT.has(ex.slot) && !rest.some((item) => item.part === ex.slot)) {
      out.notes.push(`櫃裡的${CORE_NAME[ex.slot]}都是${ex.word},「不要${ex.word}」這次做不到`);
      continue;
    }
    out.items = rest;
    release(hit);
    out.applied.push(ex.word);
  }
  return out;
}

/** 合併兩批排除條件(「再正式一點,不要包」接在上一句的「不要外套」後面)。 */
function mergeExclude(a = [], b = []) {
  const list = [...a];
  for (const ex of b) if (!list.some((old) => old.slot === ex.slot && old.word === ex.word)) list.push(ex);
  return list;
}

// 「哪幾段沒聽懂」用的字表:場合、天氣、色系、顏色、品類、款式、各種動詞,加上口語的贅字。剩下的就是沒聽懂的
const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日", "天"].flatMap((day) => [`週${day}`, `星期${day}`, `禮拜${day}`]);
const CHATTER = ["今天", "明天", "後天", "今晚", "明晚", "晚上", "早上", "中午", "下午", "等一下", "等下", "待會", "等等", "晚點", "現在",
  "這週", "週末", "禮拜", "星期", "整天", "我們", "我", "你", "幫我", "給我", "要去", "要", "想", "去", "會", "的", "了", "吧", "啊", "呢", "嗎",
  "啦", "喔", "哦", "欸", "耶", "還有", "然後", "而且", "但是", "但", "也", "都", "就", "很", "有點", "一點", "一下", "點", "配", "一套", "套",
  "穿什麼", "穿", "搭", "適合", "可以", "好", "準備", "打算", "在", "到", "個", "什麼", "甚麼", "怎麼", "該", "應該", "比較", "有", "是", "這", "那",
  "時候", "完", "後", "前", "天氣", "跟", "和", "及", "與", "或", "參加", "覺得", "感覺", "得", "再", "稍微", "謝謝", "謝啦", "一些", "些",
  "能不能", "可不可以", "看起來", "順便", "一起", "需要", "記得", "麻煩", "拜託", "請", "先", "還是", "啊", ...WEEKDAYS];
const WEATHER_WORDS = ["寒流", "天冷", "變冷", "冷", "微涼", "涼", "很熱", "超熱", "大熱天", "炎熱", "熱", "下雨", "會下雨", "雨天", "雷雨", "陣雨",
  "下雨天", "颱風", "大雨", "暴雨", "梅雨", "淋雨", "會濕", "雨"];   // 跟 parseIntent 的天氣判斷同一批字
let knownWords = null;
function knownWordList() {
  if (knownWords) return knownWords;
  const all = [
    ...INTENT_FORMALITY.flatMap((rule) => rule.keys), ...WEATHER_WORDS, ...NEG_WORDS, ...NO_WORDS, ...AFTER_NO, ...CHATTER, ...FILLER,
    ...PALETTES.flatMap((palette) => palette.keys), ...PALETTE_CLEAR, "色系", "一身", "整套", "全身", "都穿", "色",
    ...COLOR_WORDS.flatMap((color) => color.words), ...SLOT_WORDS.flatMap((group) => group.words), ...DESCRIPTORS.flat(),
    ...SWAP_HINTS, ...REPLACE_HINTS, ...REMOVE_HINTS, ...STRIP_HINTS, ...DISLIKE_HINTS, ...KEEP_HINTS, ...UNLOCK_HINTS, ...UNDO_HINTS,
    ...REROLL_HINTS, ...MORE_FORMAL, ...MORE_CASUAL, ...COOLER, ...WARMER,
  ];
  knownWords = [...new Set(all.map((word) => word.toLowerCase()))].sort((a, b) => b.length - a.length);
  return knownWords;
}

/** 原句裡含第 at 個字的那一小段(逗號、空白隔開的那段)。 */
function clauseAt(raw, at) {
  let from = at, to = at;
  while (from > 0 && !CLAUSE_BREAK.test(raw[from - 1])) from -= 1;
  while (to < raw.length && !CLAUSE_BREAK.test(raw[to])) to += 1;
  return raw.slice(from, to);
}

/** 句子裡沒聽懂的那幾小段,照原句顯示(不顯示被挖得支離破碎的字),最多三段。
 *  rest:已經挖掉排除條件的句子(小寫,長度跟原句一樣)。 */
function unusedClauses(raw, rest) {
  const shown = [];
  const push = (clause) => { if (clause && !shown.includes(clause)) shown.push(clause); };
  // 否定詞後面接顏色、款式卻沒接品類(「約會,不要黑色」):不是排除條件,這段沒照做,要講(驗收抓到被默默吞掉)
  for (const neg of NO_WORDS) {
    for (let at = rest.indexOf(neg); at !== -1; at = rest.indexOf(neg, at + 1)) {
      const after = rest.slice(at + neg.length).replace(/^[穿帶戴揹]/, "");
      if (modifiersByLength().some((word) => after.startsWith(word))) push(clauseAt(raw, at));
    }
  }
  let t = rest;
  for (const word of knownWordList()) t = t.split(word).join(" ".repeat(word.length));
  const meaningful = /[一-鿿]{2,}|[a-z0-9]{3,}/;
  for (let at = 0; at < t.length;) {
    if (t[at] === " " || CLAUSE_BREAK.test(t[at])) { at += 1; continue; }
    let end = at;
    while (end < t.length && t[end] !== " " && !CLAUSE_BREAK.test(t[end])) end += 1;
    if (meaningful.test(t.slice(at, end))) push(clauseAt(raw, at));
    at = end;
  }
  return shown.slice(0, 3);
}

/** 照場合挑整套時要講給使用者聽的:哪幾段沒聽懂、場合是不是猜的、還聽到哪個場合沒照。 */
function heardNotes(intent, raw, rest) {
  const notes = [];
  const unused = unusedClauses(raw, rest);
  if (intent.guessed) notes.push(unused.length ? `「${unused.join("」「")}」我還沒學過,先當一般出門挑` : "沒聽出是什麼場合,先當一般出門挑");
  else if (unused.length) notes.push(`「${unused.join("」「")}」這${unused.length > 1 ? "幾" : ""}段沒完全聽懂,只照聽懂的部分挑`);
  if (intent.alsoHeard?.length) notes.push(`也聽到「${intent.alsoHeard.join("」「")}」,但一套只照一個場合,先照「${intent.heard || intent.label}」挑`);
  return notes;
}

// 描述字(款式、材質、圖案):「開襟外套」的「開襟」、「燈芯絨西裝外套」的「燈芯絨」。舊版只認品類和顏色,
// 「換成開襟外套」只看「外套」,給了一件普通外套(2026-10-03 本人回報)。名稱是中文、tags 常是英文,兩邊都認。
const DESCRIPTORS = [
  ["開襟", "cardigan", "開衫"], ["連帽", "hoodie"], ["燈芯絨", "corduroy"], ["丹寧", "denim", "牛仔"],
  ["格紋", "格子", "plaid", "check"], ["條紋", "stripe", "pinstripe"], ["迷彩", "camo"], ["刷破", "破洞", "distressed"],
  ["工裝", "cargo", "chore", "workwear"], ["真皮", "皮革", "皮衣", "leather"], ["羊毛", "wool"], ["針織", "knit"],
  ["拉鍊", "zip"], ["印花", "圖案", "print", "graphic"], ["寬版", "寬鬆", "oversize", "baggy", "wide-leg", "relaxed"],
  ["西裝", "blazer"], ["棒球", "baseball"], ["防風", "windbreaker"], ["翻領"], ["立領", "mockneck"], ["高領"],
  ["圓領", "crewneck"], ["v領", "vneck"], ["燈籠"], ["打褶", "pleated"], ["水洗", "washed"], ["抽繩", "drawstring"],
  ["運動", "sport", "jogger"], ["亨利領", "henley"], ["法蘭絨", "flannel"], ["麂皮", "suede"], ["帆布", "canvas"],
];

function detectDescriptors(t) {
  return DESCRIPTORS.filter((group) => group.some((word) => t.includes(word.toLowerCase())));
}

// 拿來找品名的那一段:把動詞、贅字、顏色拿掉剩下的(「換成開襟外套」→「開襟外套」)。三個字以上才用,太短會亂中。
const FILLER = ["換成", "改成", "換掉", "改用", "給我", "幫我", "我要", "我想", "想要", "來一件", "來件", "一件", "一雙", "一條",
  "一頂", "一個", "穿上", "穿", "換", "改", "試試", "看看", "那件", "這件", "的", "吧", "呢", "嗎", "啊", "一下"];
function phraseOf(t, colorWord) {
  let phrase = t;
  for (const word of [colorWord, ...FILLER].filter(Boolean).sort((a, b) => b.length - a.length)) phrase = phrase.split(word).join("");
  phrase = phrase.replace(/[\s,，。.!！?？、色]/g, "");
  return phrase.length >= 3 ? phrase : null;
}

// 顏色:名稱字＋hex 色域雙路認。長詞先比(「深藍」先於「藍」、「米白」先於「白」)。
// 門檻是拿真衣櫃 101 件「名稱說的顏色 vs 建檔抓的 hex」對過調的(2026-09-21,原本 18 件不一致):
//   米白/奶油偏暖會被當卡其 → 白以亮度為主;軍綠/橄欖其實落在 h40–70 低彩度 → 綠要收橄欖;
//   酒紅去飽和 → 紅門檻降;深X黑/黑灰亮度 0.2–0.28 → 黑放寬;淺灰亮度 0.84 → 灰白重疊(名稱比對 +3 主導,
//   放寬只影響 hex 那 +1.5)。深藍(亮度 0.19 但飽和)仍不算黑,免得騙使用者「有黑襯衫」。
// target 給「最接近」用:沒命中時按距離排序,讓「最接近」真的是最接近。
const COLOR_WORDS = [
  { key: "navy", words: ["深藍", "藏青", "海軍藍"], target: { h: 230, l: 0.25 }, test: (c) => c.h >= 200 && c.h <= 260 && c.s > 0.08 && c.l < 0.4 },
  { key: "white", words: ["米白", "奶油", "象牙", "白"], target: { l: 0.9 }, test: (c) => c.l > 0.75 && c.s < 0.55 },
  { key: "black", words: ["黑"], target: { l: 0.08 }, test: (c) => c.l < 0.16 || (c.l < 0.28 && c.s < 0.12) },
  { key: "grey", words: ["炭灰", "麻灰", "銀", "灰"], target: { l: 0.5 }, test: (c) => c.s < 0.15 && c.l >= 0.18 && c.l <= 0.88 },
  { key: "blue", words: ["水藍", "淺藍", "天藍", "丹寧", "藍"], target: { h: 220, l: 0.5 }, test: (c) => c.h >= 190 && c.h <= 260 && c.s > 0.08 },
  { key: "red", words: ["酒紅", "磚紅", "暗紅", "紅"], target: { h: 0, l: 0.4 }, test: (c) => (c.h <= 15 || c.h >= 340) && c.s > 0.2 },
  { key: "green", words: ["軍綠", "橄欖", "墨綠", "綠"], target: { h: 90, l: 0.35 }, test: (c) => (c.h >= 70 && c.h <= 170 && c.s > 0.08) || (c.h >= 35 && c.h < 70 && c.s >= 0.08 && c.s <= 0.45 && c.l < 0.45) },
  { key: "khaki", words: ["卡其", "駝", "沙色", "杏"], target: { h: 40, l: 0.6 }, test: (c) => c.h >= 25 && c.h <= 55 && c.s > 0.1 && c.l > 0.35 && c.l <= 0.75 },
  { key: "brown", words: ["咖啡", "深咖", "棕", "褐"], target: { h: 30, l: 0.35 }, test: (c) => c.h >= 15 && c.h <= 45 && c.s > 0.1 && c.l <= 0.5 },
  { key: "purple", words: ["梅紫", "紫"], target: { h: 290, l: 0.4 }, test: (c) => c.h >= 260 && c.h <= 345 && c.s >= 0.08 && c.l < 0.7 },
  { key: "pink", words: ["粉紅", "粉色", "桃紅", "粉"], target: { h: 335, l: 0.75 }, test: (c) => c.h >= 320 && c.h <= 350 && c.l > 0.6 },
  { key: "yellow", words: ["黃", "金"], target: { h: 55, l: 0.6 }, test: (c) => c.h >= 45 && c.h <= 70 && c.s > 0.3 },
  { key: "orange", words: ["橘", "橙"], target: { h: 30, l: 0.55 }, test: (c) => c.h >= 15 && c.h <= 45 && c.s > 0.5 && c.l > 0.4 },
];

const COLOR_NAME = { navy: "深藍", white: "白", black: "黑", grey: "灰", blue: "藍", red: "紅", green: "綠", khaki: "卡其", brown: "咖啡", purple: "紫", pink: "粉紅", yellow: "黃", orange: "橘" };

/** 色碼 → 「深藍色」這種說法,給人看的畫面用(審查 F50:舊版直接露出 #4D474B)。認不出來的叫「混色」。 */
export function colorName(hex) {
  if (!/^#?[0-9a-f]{6}$/i.test(hex || "")) return "";
  const hsl = hexToHsl(hex);
  // 淺灰(2026-11-30 本人衣櫃):#c2c2c2 這種很淡、沒彩度的灰,舊版叫「白色」,淺灰 T 換色後自動取名、理由都講成白。
  // 只改叫法,COLOR_WORDS 的判斷(「白色的」比對、配色)不動
  if (hsl.s < 0.12 && hsl.l > 0.7 && hsl.l <= 0.85) return "淺灰色";
  const hit = COLOR_WORDS.find((spec) => spec.test(hsl));
  return hit ? `${COLOR_NAME[hit.key]}色` : "混色";
}

/** 品名裡的顏色字換成 word(「（棉）白色短袖T恤」→「（棉）淺灰色短袖T恤」)。找顏色字的方法同 colorLabel;沒寫顏色就照原樣。
 *  2026-11-30 本人衣櫃:單品頁換色只有代表款改名字,換成淺灰的 T 還叫白色,理由句照名字講白色 */
// 只換後面接「色」的那一段(「白色」「米白色」「深咖啡色」「米色」):沒寫「色」的(「金屬釦」「小白鞋」「黑白條紋」)不碰,寧可不換也不要換錯(驗收 2026-11-30)
const NAME_COLOR_PHRASE = new RegExp(`[深淺]?(?:${[...COLOR_WORDS.flatMap((spec) => spec.words), "米"].sort((a, b) => b.length - a.length).join("|")})[綠棕灰白藍紅黑紫黃褐]?色`);
export function swapNameColor(name, word) {
  const text = String(name || "");
  if (!word || word === "混色") return text;   // 自選的顏色認不出來(colorName 給混色):名字照舊
  const hit = text.match(NAME_COLOR_PHRASE);
  if (!hit) return text;
  const next = word.endsWith("色") ? word : `${word}色`;
  return `${text.slice(0, hit.index)}${next}${text.slice(hit.index + hit[0].length)}`;
}

/** 給人看的顏色名:品名裡寫了顏色就用品名的(「駝色斜紋外套」叫駝色),沒寫才用色碼猜。
 *  照片抓的色碼分不開駝色和橄欖綠(兩個都在色相 39°~42°,2026-10-08 實測),品名是人看著衣服寫的,比較準。 */
const NAME_COLOR_FIX = { 丹寧: "丹寧藍", 金: "金色" };
export function colorLabel(name, hex) {
  const text = String(name || "");
  let best = null, at = Infinity;
  for (const spec of COLOR_WORDS) for (const word of spec.words) {
    const index = text.indexOf(word);
    if (index >= 0 && (index < at || (index === at && word.length > best.length))) { best = word; at = index; }
  }
  if (!best) return colorName(hex);
  // 整段顏色詞組:前面的深/淺/米、後面接的一個顏色字(「深橄欖棕」「米灰」「藍綠」「酒紅色」)
  let from = at, to = at + best.length;
  if (from > 0 && "深淺米".includes(text[from - 1])) from -= 1;
  if (to < text.length && "綠棕灰白藍紅黑紫黃褐色".includes(text[to])) to += 1;
  const phrase = text.slice(from, to);
  if (NAME_COLOR_FIX[phrase]) return NAME_COLOR_FIX[phrase];
  return phrase.endsWith("色") ? phrase : `${phrase}色`;
}

/** 一件單品所有已知的顏色(主色+副色+色盤):條紋衫的白才不會被平均成的那坨灰吞掉。 */
function itemColors(item) {
  return [...new Set([item.color, item.secondaryColor, ...(item.palette || [])].filter(Boolean))];
}

/** 0(很像)~1(很遠):無彩色只比亮度,有彩色比色相環距離＋亮度;幾乎無彩度的東西離任何色相都遠。 */
function colorDistance(spec, c) {
  const t = spec.target;
  const dl = Math.min(1, Math.abs(c.l - (t.l ?? 0.5)) / 0.6);
  if (t.h === undefined) return dl;
  let dh = Math.abs(c.h - t.h) % 360;
  if (dh > 180) dh = 360 - dh;
  return Math.min(1, (dh / 180) * 0.7 + dl * 0.3 + (c.s < 0.1 ? 0.4 : 0));
}
const SWAP_HINTS = ["換", "改", "想要", "來一", "來件", "給我", "穿", "加一", "配一", "一件", "一雙", "一條", "一頂", "一個"];
// 明確的「替換某一格」動詞:只換那一件,不重挑整套(即使句子裡有正式字眼,如「換成紫色西裝外套」)。
const REPLACE_HINTS = ["換成", "改成", "換一", "換件", "換個", "換條", "換雙", "換頂", "換掉", "改用"];
const REMOVE_HINTS = ["脫掉", "脫", "拿掉", "拿走", "不要", "去掉", "移除", "別穿", "不穿", "不用帶", "不用穿", "不帶", "不揹", "不背", "不用"];
// 明講要脫:上衣、褲子、鞋也照脫。只說「不要這件上衣」「褲子不好看」是嫌它、要換一件,不是要光著
const STRIP_HINTS = ["脫掉", "脫", "拿掉", "拿走", "去掉", "移除"];
const DISLIKE_HINTS = ["不好看", "不喜歡", "不適合", "醜", "怪怪的", "很怪", "不搭", "不行"];
const CORE_SLOT = new Set(["upperbody", "lowerbody", "shoes"]);

// 對話式修正(2026-09-21 第一梯隊):這些要排在「換/脫」前面判,因為「不要換上衣」同時含「不要」和「換」。
const KEEP_HINTS = ["留著", "留住", "保留", "不要換", "不換", "不動", "不要動", "別動", "別換", "鎖住", "鎖", "keep", "不錯", "很好", "很可以", "就這件", "就這雙", "就這條", "我喜歡"];
const UNLOCK_HINTS = ["解鎖", "放開", "都可以換", "全部可以換", "不用鎖"];
const UNDO_HINTS = ["上一步", "復原", "回上一步", "退回", "undo", "回到剛剛", "剛剛那套", "上一套", "前一套", "還原"];
const REROLL_HINTS = ["再來一套", "換一套", "重挑", "再挑", "另一套", "不喜歡", "再一套", "其他換", "其他的換", "其他都換", "都換掉", "全部換", "全換", "全部重來", "重來", "重新配", "再配", "下一套", "換別套", "別套"];
const MORE_FORMAL = ["再正式", "正式一點", "正式點", "更正式", "體面一點", "正經一點", "帥一點", "帥氣一點", "好看一點", "有型一點", "成熟一點", "質感一點", "認真一點", "太休閒", "太隨便", "太邋遢", "太居家", "太運動", "太幼稚", "幼稚", "像小孩", "像學生", "太學生"];
const MORE_CASUAL = ["再休閒", "休閒一點", "休閒點", "更休閒", "輕鬆一點", "隨性一點", "隨便一點", "放鬆一點", "舒服一點", "舒適一點", "自在一點", "簡單一點", "太正式", "太拘謹", "太嚴肅", "太刻意", "太老氣"];
const COOLER = ["再涼", "涼一點", "涼快一點", "太熱", "熱死", "薄一點", "少穿一點", "穿少一點", "會熱", "太厚", "太悶", "會流汗"];
const WARMER = ["再暖", "暖一點", "太冷", "冷死", "厚一點", "多穿一點", "穿多一點", "會冷", "保暖一點", "太薄", "太涼", "會著涼"];

const LADDER = ["casual", "smart", "formal"];
const LADDER_LABEL = { casual: "輕鬆一點", smart: "得體一點", formal: "正式場合" };

/** 把「再正式一點／再涼一點」套在上一次的意圖上,回新意圖＋要跟使用者說的話(例如已經最正式了)。 */
export function adjustIntent(prev, adj) {
  const base = prev
    ? { ...prev }
    : { raw: "", understood: null, formality: null, label: null, activity: null, occasionPref: null, boost: null, warmthDelta: 0, forceRainy: false, palette: null, exclude: [] };
  const notes = [];
  if (adj.formalityStep) {
    const cur = base.formality === "sporty" ? "casual" : base.formality;      // 運動當作休閒那一階
    const idx = cur ? LADDER.indexOf(cur) : (adj.formalityStep > 0 ? 0 : 1);   // 沒場合:往上從休閒起跳→得體,往下→輕鬆
    const next = LADDER[Math.max(0, Math.min(LADDER.length - 1, idx + adj.formalityStep))];
    // 已經到頂(底)了:照實講,場合名稱(「上課」)留著,不要被蓋成「輕鬆一點」
    if (cur && next === cur) notes.push(adj.formalityStep > 0 ? "已經是最正式的了" : "已經是最輕鬆的了");
    else { base.formality = next; base.label = LADDER_LABEL[next]; base.activity = null; base.occasionPref = null; base.boost = null; }
  }
  if (adj.warmthDelta) base.warmthDelta = Math.max(-12, Math.min(12, (base.warmthDelta || 0) + adj.warmthDelta));
  if (adj.when) base.when = adj.when;   // 「明天涼一點」:微調也要看明天
  if (adj.palette !== undefined) base.palette = adj.palette;   // 色系接在原本的場合上;null = 不限顏色了
  if (adj.exclude?.length) base.exclude = mergeExclude(base.exclude, adj.exclude);   // 「再正式一點,不要包」
  base.alsoHeard = []; base.guessed = false;   // 這兩個只對說出它的那一句有意義,接著用不再講
  base.understood = describeIntent(base);
  base.raw = adj.raw;
  return { intent: base, notes };
}

function detectSlot(t) {
  for (const group of SLOT_WORDS) {
    const word = group.words.find((w) => t.includes(w));
    if (word) return { slot: group.slot, category: GENERIC_CATEGORY.has(word) ? null : word };
  }
  return null;
}

function detectColor(t) {
  const flat = COLOR_WORDS.flatMap((c) => c.words.map((w) => ({ w, c }))).sort((a, b) => b.w.length - a.w.length);
  const hit = flat.find(({ w }) => t.includes(w));
  return hit ? { ...hit.c, word: hit.w } : null;
}

/* 「白T」「黑T」「素T」「短T」:T 前面是顏色或長短,後面不是英文字(免得 date、party 裡的 t 被當成 T 恤) */
const TEE_SHORT = /(白|黑|灰|藍|綠|紅|素|短|長|米|厚|薄)\s?t(?![a-z恤])/;

/* 「再給我一套」「換別的」「不要這套」「還有別的嗎」:要重挑的各種講法 */
const REROLL_RE = /(再|另|換|下).{0,3}套|不要這套|這套不|換別的|別的|還有嗎/;

/** 把一句話分成幾種請求:換單品 / 脫一件 / 整套(場合) / 微調 / 留著 / 復原 / 聽不懂。 */
// 一句指令最多讀前 200 字:貼一整篇進來,一串正則掃下去主執行緒會卡兩秒多(2026-10-26 破壞測試,2000 字 2.3 秒)
const MAX_REQUEST = 200;

export function parseRequest(text) {
  const raw = String(text || "").slice(0, MAX_REQUEST).trim();
  if (!raw) return null;
  const intent = parseIntent(raw);
  const exclusions = parseExclusions(raw);
  const lower = raw.toLowerCase();
  // 講了場合(不是猜的)、色系、或「帥一點」「舒服一點」「再一套」這種整套的事,又講了不要什麼(「今天去上課,不要外套」):
  // 不要的那幾段記在 intent.exclude,其他部分用挖掉那幾段的句子判,整套照條件挑。不然「不要外套」會先被當成「脫掉外套」,
  // 整句只做了一半(2026-10-18 本人回報)。只講天氣、或「不要外套看看」這種沒講場合的,照舊只脫那件(驗收:舊行為不能變)
  const wantsWhole = Boolean(intent?.formality && !intent.guessed) || Boolean(intent?.palette)
    || [...MORE_FORMAL, ...MORE_CASUAL, ...COOLER, ...WARMER, ...REROLL_HINTS].some((word) => lower.includes(word)) || REROLL_RE.test(lower);
  const t = exclusions.list.length && wantsWhole ? exclusions.rest : lower;
  const notesFor = () => (intent ? heardNotes(intent, raw, exclusions.rest) : []);
  const slotHit = detectSlot(t) || (TEE_SHORT.test(t) ? { slot: "upperbody", category: "t恤" } : null);
  const color = detectColor(t);
  const has = (list) => list.some((h) => t.includes(h));
  const dislikes = has(DISLIKE_HINTS);
  // 「不穿襪子」裡的「穿」不是要換、「不好看」也不是「好看」:先把否定的說法挖掉,再看有沒有要換、要留的意思
  let positive = t;
  for (const word of [...REMOVE_HINTS, ...DISLIKE_HINTS].sort((a, b) => b.length - a.length)) positive = positive.split(word).join(" ");
  const wantsSwap = SWAP_HINTS.some((h) => positive.includes(h));
  const wantsRemove = has(REMOVE_HINTS);
  const wantsKeep = KEEP_HINTS.some((h) => (/^[不別]/.test(h) ? t : positive).includes(h));

  // 對話式修正先判(見 KEEP_HINTS 註解)
  if (has(UNDO_HINTS)) return { kind: "undo", raw };
  if (has(UNLOCK_HINTS)) return { kind: "unlock", raw, slot: slotHit?.slot || null };
  if (slotHit && wantsKeep && !dislikes) return { kind: "keep", raw, slot: slotHit.slot, reroll: has(REROLL_HINTS) || REROLL_RE.test(t) };
  // 沒講場合、一次說不要好幾樣(「不帶包包也不要外套」):全部脫掉(舊版只脫第一樣,第二樣默默丟掉)
  if (t === lower && exclusions.list.length > 1 && exclusions.list.every((ex) => ex.whole && !CORE_SLOT.has(ex.slot)) && !detectSlot(exclusions.rest)) {
    return { kind: "remove", raw, slot: exclusions.list[0].slot, slots: [...new Set(exclusions.list.map((ex) => ex.slot))] };
  }
  const step = has(MORE_FORMAL) ? 1 : has(MORE_CASUAL) ? -1 : 0;
  const warm = has(COOLER) ? 4 : has(WARMER) ? -4 : 0;
  // 只講色系(「全黑」「大地色」「顏色隨便」):接在原本的場合上,不是重來
  const palette = paletteOf(t);
  // 「顏色隨便」(palette === null)一律算只講色系:「隨便」剛好也是「日常出門」的詞
  const paletteOnly = palette !== undefined && (palette === null || (!intent?.formality && !intent?.warmthDelta && !intent?.forceRainy));
  const reroll = has(REROLL_HINTS) || REROLL_RE.test(t);
  if (!slotHit && (step || warm || reroll || paletteOnly)) {
    // 這句除了「帥一點」「舒服一點」還講了場合(「明天去學校考試,帥一點」):微調接在這句的場合上,不是接上一句的。
    // 先把微調的說法挖掉再判,不然「再正式一點」本身的「正式」會被當成場合
    let sceneText = t;
    const adjustWords = [...MORE_FORMAL, ...MORE_CASUAL, ...COOLER, ...WARMER, ...REROLL_HINTS, ...PALETTE_CLEAR, ...PALETTES.flatMap((entry) => entry.keys)];
    for (const word of adjustWords.sort((a, b) => b.length - a.length)) sceneText = sceneText.split(word).join(" ".repeat(word.length));
    const own = parseIntent(sceneText);
    const base = own?.formality && !own.guessed ? { ...own, exclude: intent?.exclude || [] } : null;
    const notes = base ? heardNotes(base, raw, sceneText) : [];
    return { kind: "adjust", raw, formalityStep: step, warmthDelta: warm, ...(palette !== undefined ? { palette } : {}), ...(intent?.when ? { when: intent.when } : {}), exclude: intent?.exclude || [], base, notes };
  }

  const descriptors = detectDescriptors(t);
  const phrase = phraseOf(t, color?.word);
  const spec = { slot: slotHit?.slot || null, category: slotHit?.category || null, color, descriptors, phrase, cut: cutWish(t) };
  // 嫌身上這件(「不要這件上衣」「褲子不好看」):換一件別的。上衣、褲子、鞋沒明講「脫」就不脫(不要這件上衣 ≠ 打赤膊)
  const another = { kind: "swap", raw, slot: slotHit?.slot, category: null, color: null, descriptors: [], phrase: null, another: true, disliked: dislikes };
  if (slotHit && wantsRemove && !wantsSwap) {
    if (CORE_SLOT.has(slotHit.slot) && !has(STRIP_HINTS)) return another;
    return { kind: "remove", raw, slot: slotHit.slot };
  }
  if (slotHit && dislikes) return another;
  // 「換成黑色襯衫」:明講要替換那一格,就只換一件,別因為句子含「西裝」之類的字就重挑整套
  if (slotHit && REPLACE_HINTS.some((h) => t.includes(h))) return { kind: "swap", raw, ...spec };
  if (slotHit && intent?.formality) {
    // 「面試要穿襯衫」:整套照場合挑,再把指定那格釘成指定單品。只講「包包」「褲子」這種泛稱就不釘:
    // 引擎本來就會挑一個,釘了反而隨便換一個進去,還說「照你指定」(2026-10-18:「包包要能裝電腦」被回成照你指定換上某個包)
    const specific = Boolean(spec.category || spec.color || spec.descriptors.length);
    return { kind: "outfit", raw, intent, ...(specific ? { pin: spec } : {}), notes: notesFor() };
  }
  if (slotHit) return { kind: "swap", raw, ...spec };
  // 沒講品類,但講了款式或材質(「穿開襟的」「來件燈芯絨」):整櫃找
  const pointing = /那件|這件|那雙|這雙|那條|這條|那個|那頂/.test(t);
  if (descriptors.length && (wantsSwap || pointing) && !intent?.understood) return { kind: "swap", raw, ...spec };
  if (intent?.understood) return { kind: "outfit", raw, intent, notes: notesFor() };
  // 沒講品類也沒講場合,但像在點名某一件(「穿哈利波特那件」「那件 Nike 的」):拿這段字去品名、標籤裡找;
  // 找不到的話,畫面那邊會退回「沒學過這個詞」
  if (phrase && (wantsSwap || pointing)) return { kind: "swap", raw, ...spec, byText: true };
  return { kind: "unknown", raw };
}

/* 點名單品時常講中文,品名、標籤裡是英文 */
const NAME_ALIASES = {
  "哈利波特": ["harry-potter", "slytherin", "hogwarts"], "史萊哲林": ["slytherin"], "耐吉": ["nike"], "愛迪達": ["adidas"],
  "紐巴倫": ["new balance"], "教士": ["padres"], "國民": ["nationals"], "大聯盟": ["mlb"], "鱷魚": ["lacoste"],
  "優衣庫": ["uniqlo"], "無印": ["muji"],
};
function textMatches(item, phrase) {
  if (!phrase) return false;
  const text = itemText(item);
  if (text.includes(phrase)) return true;
  return Object.entries(NAME_ALIASES).some(([zh, words]) => phrase.includes(zh) && words.some((word) => text.includes(word)));
}

/** 在指定槽位找最符合「品類＋顏色」的單品。回 { item, exact } 或 null(這類沒東西)。
 *  excludeId:「換一件」沒指定顏色品類時,排除身上那件,不然會換回同一件。 */
/* 「換成薄外套」「換成短褲」:照單品的長短、厚薄那一欄對(garmentCut.js),不只看名字(2026-12-23 驗收:叫「黑色外套」、選了厚的,
   被當成薄外套換上)。near:差一點也行(一般外套離薄、厚都只差一級,帽T 也是長袖),換了但講「最接近」 */
const CUT_WISHES = [
  [/薄(的|一點的?)?外套/, "wholebody_up", "light", ["mid"]], [/厚(的|一點的?)?外套/, "wholebody_up", "heavy", ["mid"]],
  [/短袖/, "upperbody", "short", []], [/長袖/, "upperbody", "long", ["thick"]], [/厚上衣/, "upperbody", "thick", []],
  [/短褲/, "lowerbody", "shorts", []], [/長褲/, "lowerbody", "pants", []], [/短裙/, "lowerbody", "miniskirt", []], [/長裙/, "lowerbody", "skirt", []],
];
function cutWish(text) {
  const hit = CUT_WISHES.find(([pattern]) => pattern.test(text));
  return hit && !/洋裝|連身裙/.test(text) ? { part: hit[1], cut: hit[2], near: hit[3] } : null;
}
/** "hit" 對上｜"near" 差一點｜"miss" 不是｜"" 沒講、或那件沒選長短(名字沒寫,不敢說不是) */
function cutMatch(item, wish) {
  if (!wish || item.part !== wish.part) return "";
  const cut = cutIdOf(item);
  if (cut === wish.cut) return "hit";
  if (wish.near.includes(cut)) return "near";
  return item.part === "wholebody_up" || chosenCut(item) ? "miss" : "";
}

export function findItemForSwap(items, spec, wearLog = {}, excludeId = null) {
  const descriptors = spec.descriptors || [];
  const owned = items.filter((it) => !it.wishlist);
  // 候選:同一格的;再加上品名整段對得上、或描述字全中的別格單品。
  // 例:「開襟外套」——「灰色細針織開襟外套」建檔在上衣,只看外套那格永遠找不到它。沒講品類(slot 為 null)就整櫃找。
  const describedElsewhere = (it) => textMatches(it, spec.phrase)
    || (descriptors.length && descriptors.every((group) => group.some((word) => itemText(it).includes(word.toLowerCase()))));
  const pool = owned.filter((it) => !spec.slot || it.part === spec.slot || describedElsewhere(it));
  if (!pool.length) return null;
  const aliases = spec.category ? (CATEGORY_ALIASES[spec.category] || [spec.category]) : null;
  const scored = pool.map((it) => {
    const text = itemText(it);
    let score = 0, catHit = false, colorHit = false, descHit = true;
    const textHit = textMatches(it, spec.phrase);
    if (textHit) score += 5;   // 品名(或標籤)整段對上:幾乎就是它
    for (const group of descriptors) {
      const hits = group.filter((word) => text.includes(word.toLowerCase())).length;
      // 品名和英文標籤都對上(「開襟」＋cardigan)比只沾到一個字(「開襟領」Polo 衫)更像
      score += hits ? 2.5 + Math.min(hits - 1, 1) * 0.6 : -1.5;
      if (!hits) descHit = false;
    }
    if (spec.slot && it.part !== spec.slot) score -= 0.5;   // 別格的只在描述明顯更合時才贏
    // 品類比顏色重:要「黑襯衫」給深藍襯衫還說得過去,給黑衛衣就答非所問
    if (aliases) {
      catHit = aliases.some((a) => text.includes(a.toLowerCase()));
      score += catHit ? 4 : -2.5;
    }
    const cut = cutMatch(it, spec.cut);
    if (cut === "hit") { score += 4; if (aliases && !catHit) { catHit = true; score += 6.5; } }   // 名字沒寫「短褲」、那一欄選了短褲的也算
    else if (cut) score -= cut === "near" ? 1 : 4;
    if (spec.color) {
      const byName = spec.color.words.some((w) => (it.name || "").includes(w));
      const hsls = itemColors(it).map(hexToHsl);
      const byHex = hsls.some((c) => spec.color.test(c));       // 主色/副色/色盤任一命中就算
      colorHit = byName || byHex;
      if (byName) {
        score += 3;
        // 使用者講的確切詞(「酒紅」「深藍」「米白」)命中名稱,再加一點,讓它贏過只含泛稱「紅」「藍」「白」的
        if (spec.color.word && (it.name || "").includes(spec.color.word)) score += 0.7;
      } else if (byHex) score += 1.5;
      else {
        // 沒命中:按最近的距離給分,「最接近」才真的是最接近
        const dist = hsls.length ? Math.min(...hsls.map((c) => colorDistance(spec.color, c))) : 1;
        score += -2 + (1 - dist) * 0.8;
      }
    }
    score += recencyPenalty(it, wearLog) * 0.3;
    if (excludeId && it.id === excludeId) score -= 5;
    return { it, score, catHit, colorHit, descHit, textHit, cut };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  const exact = (!aliases || best.catHit) && (!spec.color || best.colorHit) && best.descHit && (!best.cut || best.cut === "hit");
  // 顏色沒對上時,另外找顏色對、同一格的那件,給「櫃裡沒有黑色襯衫,黑色的有…」用
  const altColor = spec.color && !best.colorHit ? scored.find((s) => s.colorHit && (!spec.slot || s.it.part === spec.slot))?.it || null : null;
  return { item: best.it, exact, textHit: best.textHit, catHit: !aliases || best.catHit, colorHit: !spec.color || best.colorHit, cutHit: best.cut !== "miss", altColor };
}

/* ---------- 主入口 ---------- */

/* 被雨剔掉的單品講材質(麂皮、帆布、真皮),認不出材質就講短品名;同樣的只講一次。 */
const MATERIAL_WORDS = [["麂皮", /suede|麂皮/], ["帆布", /canvas|帆布/], ["真皮", /leather|真皮|皮革/], ["丹寧", /denim|丹寧|牛仔/]];
function materialsOf(list) {
  const out = [];
  for (const item of list) {
    const text = itemText(item);
    const material = MATERIAL_WORDS.find(([, pattern]) => pattern.test(text));
    const name = item.name || "";
    const word = material ? material[0] : `「${name.length > 10 ? `${name.slice(0, 10)}…` : name}」`;
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

/**
 * 「隨機一套」:按鈕本來就叫隨機,但體感 36° 時 8 次有 2 次是毛衣加長褲(審查 F27)。
 * 有天氣就先濾掉跟今天差太多的上衣、外套、下身和鞋;沒有天氣(還沒抓到)就完全隨機,不等 API。
 * 每一格濾完沒東西就退回那一格全部,不會因為濾太嚴而少一件。
 */
export function randomOutfit(items, weather = null) {
  items = settledItems(items);
  const pickOne = (list) => list[Math.floor(Math.random() * list.length)];
  const byPart = (part) => items.filter((item) => item.part === part && !item.wishlist);
  const narrow = (list, keep) => { const kept = list.filter(keep); return kept.length ? kept : list; };
  const known = (item) => typeof item.warmth === "number";
  const feels = typeof weather?.feelsLike === "number" ? weather.feelsLike : null;
  const target = feels === null ? null : targetWarmth(feels);
  const wantOuter = feels === null ? null : needOuter(feels, weather.rainProb ?? 0);
  const outfit = {};

  const bottoms = byPart("lowerbody");
  const allTops = byPart("upperbody");
  // 洋裝一件抵上衣＋下身:照件數擲骰子;有天氣就先濾掉太冷、太熱的
  const allDresses = byPart("dress");
  const dresses = feels === null ? allDresses : allDresses.filter((dress) => !known(dress) || dressFits(dress, feels));
  const pairs = Math.min(allTops.length, bottoms.length);
  const wearDress = dresses.length > 0 && Math.random() < dresses.length / (dresses.length + pairs);
  if (wearDress) outfit.dress = pickOne(dresses);
  const tops = wearDress ? [] : allTops;
  if (tops.length) {
    // 要穿外套的天氣,上衣本身薄一點(外套那份照 recommendOutfit 打 8 折算)
    const topTarget = target === null ? null : wantOuter ? Math.max(1, target - 2.4) : target;
    outfit.upperbody = pickOne(topTarget === null ? tops : narrow(tops, (top) => !known(top) || Math.abs(top.warmth - topTarget) <= 1.5));
  }
  const rainOuter = wantOuter && feels >= 24;   // 只因為下雨才穿:要真的標了不怕雨
  const outers = byPart("wholebody_up").filter((outer) => feels === null || (outerFits(outer, feels) && (!rainOuter || outer.rainOk === true)));
  if (outers.length) {
    if (wantOuter === null) {
      if (Math.random() < 0.45) outfit.wholebody_up = pickOne(outers);
    } else if (wantOuter) {
      const inner = outfit.dress || outfit.upperbody || {};
      const need = (target - (known(inner) ? inner.warmth : 1)) / 0.8;
      outfit.wholebody_up = pickOne(narrow(outers, (outer) => !known(outer) || Math.abs(outer.warmth - need) <= 1.5));
    } else if (Math.random() < 0.25) {
      const thin = outers.filter((outer) => known(outer) && outer.warmth <= 1);   // 熱天只會敞開披一件薄的
      if (thin.length) outfit.wholebody_up = pickOne(thin);
    }
  }
  if (bottoms.length && !wearDress) {
    outfit.lowerbody = pickOne(feels === null ? bottoms : narrow(bottoms, (bottom) => !known(bottom)
      || (feels < 22 ? bottom.warmth > 1 : feels >= 30 ? bottom.warmth <= 3 : true)));
  }
  const shoes = byPart("shoes");
  if (shoes.length) {
    outfit.shoes = pickOne(feels === null ? shoes : narrow(shoes, (shoe) => (feels >= 20 || !known(shoe) || shoe.warmth > 1)
      && !((weather.rainProb ?? 0) >= 60 && shoe.rainOk === false)));
  }
  // 配件:手錶天天戴、眼鏡多半也是,出現得比襪子、包多(2026-10-06 本人:隨機一套很少配到手錶眼鏡,舊版每類都只有 45%)
  // 皮帶只配有褲頭的褲子;隨身小物(鋼筆)不是穿的,不配
  const CHANCE = { socks: 0.45, bag: 0.45, eyewear: 0.6, wrist: 0.75, belt: 0.6, necklace: 0.4, ring: 0.6, accessories_up: 0.45 };
  const rainy = (weather?.rainProb ?? 0) >= SUNNY_RAIN_MAX;
  for (const part of ["socks", "bag", "eyewear", "wrist", "belt", "necklace", "ring", "accessories_up"]) {
    if (part === "belt" && !takesBelt(outfit.lowerbody)) continue;
    const list = part === "eyewear" && rainy ? byPart(part).filter((item) => !isSunglasses(item)) : byPart(part);
    if (list.length && Math.random() < CHANCE[part]) outfit[part] = pickOne(list);
  }
  return outfit;
}

/**
 * 只說「下雨」(沒講場合、色系、顏色、品類、冷熱、不要什麼):身上這套留著,只換怕雨的。
 * 回 { release, stuck }:release = 要放開重挑的格子(人台的格子名),其他格子由呼叫端鎖住(身上沒穿的鎖成 null);
 * stuck = 怕雨、但櫃裡同一類沒有不怕雨的,只好留著的格子(要照實講)。不是這種句子、或身上還沒有上衣和下身,回 null,照舊整套重挑。
 * 只看上衣、襯衫、下身、外套、鞋、包:襪子跟著鞋留著,配件(皮帶、手錶)不因為雨換。
 * rainOk 沒標的(訪客自己加的衣服,單品頁「怕雨嗎」選了才有)當成不怕雨,跟 recommendOutfit 一樣。
 * 2026-11-03:以前整套重挑,正式站示範衣櫃打 10 次有 9 次連上衣、短褲、包都換了,理由卻只講鞋和外套
 */
export function rainOnlySlots(intent, worn, weather, items = []) {
  if (!intent?.forceRainy || intent.formality || intent.palette || intent.warmthDelta || intent.exclude?.length) return null;
  // 「下雨 想穿黑色」「下雨換件上衣」:還講了顏色或品類(palette 只認「全黑」「大地色」這類),不是只講雨
  const raw = (intent.raw || "").toLowerCase();
  if (detectColor(raw) || detectSlot(raw)) return null;
  if (!worn.dress && (!(worn.upperbody || worn.shirt) || !worn.lowerbody)) return null;
  const release = [], stuck = [];
  for (const slot of ["upperbody", "shirt", "lowerbody", "dress", "wholebody_up", "shoes", "bag"]) {
    const item = worn[slot];
    if (item?.rainOk !== false) continue;
    const part = slot === "shirt" ? "upperbody" : slot;
    (items.some((other) => other.part === part && other.rainOk !== false && other.id !== item.id) ? release : stuck).push(slot);
  }
  // 外套:身上沒有,而且這個體感下雨該加(跟 recommendOutfit 同一個 needOuter、降雨一樣拉到 80%)才放開那格
  if (!worn.wholebody_up && needOuter(weather.feelsLike, Math.max(weather.rainProb ?? 0, 80))
    && items.some((other) => other.part === "wholebody_up" && !other.wishlist && outerFits(other, weather.feelsLike) && (weather.feelsLike < 24 || other.rainOk === true))) release.push("wholebody_up");
  return { release, stuck };
}

/**
 * @param {Array} items    整櫃衣物(需含 warmth/rainOk/color/part)
 * @param {Object} weather fetchWeather() 的結果
 * @param {Object} wearLog readWearLog() 的結果
 * @param {Object} [intent] parseIntent() 的結果(場合意圖);null 就是純看天氣
 * @param {Object} [locked] 槽位→單品。鎖住的格不動,其他件圍著它配(配色/保暖都以它為前提)
 * @param {Map<string, number>} [avoid] 單品 id → 最近幾次推薦裡出現過幾次。按「再推薦一套」時帶進來,
 *        剛剛看過的往後排,不然只靠抖動,常常換來換去還是那幾件
 * @returns {{ outfit: Object, reasons: string[] } | { error: string, missing: string }}
 */
/** @param taste 自己穿過、收藏過、嫌過的組合(taste.js 的 readTaste);沒給就只看規則
 *  回傳的 recalled = 這套是「回味」穿過、收藏過的組合(三成的推薦會這樣挑) */
export function recommendOutfit(items, weather, wearLog, intent = null, locked = {}, avoid = null, taste = null) {
  // 「不要外套」「不要短褲」:挑之前就排掉(鎖住的那件也一樣),理由裡講照做了哪些、哪些做不到
  const exclusion = applyExclusions(items, locked, intent?.exclude);
  items = settledItems(exclusion.items);
  locked = exclusion.locked;
  // 次數 ≥ 99 = 這件一定不要(「換一件上衣」時身上那件)
  const seen = (item, weight) => {
    const count = (avoid && item && avoid.get(item.id)) || 0;
    if (count >= 99) return -50;
    // 講明顏色(「全黑」)時,合色系的那件重複出現比換成深藍好:連按也只輕扣,換的是同色系裡的別件
    return -Math.min(count, 2) * (strict && fitsPalette(item) ? weight * 0.4 : weight);
  };
  const inPalette = paletteTest(intent?.palette);
  const strict = isStrictPalette(intent?.palette);
  const fitsPalette = (item) => !inPalette || !item?.color || inPalette(item);
  const byPart = (part) => items.filter((item) => item.part === part && item.warmth !== undefined);
  // 鎖成 null = 這格空著、不要挑(只說「下雨」時身上沒有的那幾格,見 rainOnlySlots)
  const pool = (part) => (locked[part] ? [locked[part]] : locked[part] === null ? [] : byPart(part));
  const tops = pool("upperbody"), bottoms = pool("lowerbody");
  // 洋裝(2026-12-23)一件抵上衣＋下身。鎖了上衣或下身就不挑洋裝;鎖了洋裝就圍著它配
  const halfLocked = Boolean(locked.upperbody || locked.lowerbody);
  const allDresses = halfLocked && !locked.dress ? [] : pool("dress").filter((dress) => locked.dress || seen(dress, 1) > -50);
  const hasPair = tops.length > 0 && bottoms.length > 0;
  // 講缺什麼,畫面上才知道下一步要加哪一件(審查 F36:舊版只說「不夠」)
  if (!hasPair && !allDresses.length) {
    const missing = !tops.length && !bottoms.length ? "上衣和下身" : !tops.length ? "上衣" : "下身";
    const need = [!tops.length && "上衣 1 件", !bottoms.length && "下身 1 件"].filter(Boolean).join("、");
    return { error: `還差${need}就能配`, missing };
  }

  // 場合意圖可覆寫天氣:「當冷天穿」降體感、「會下雨」拉高降雨機率。重指派 weather(新物件,不動呼叫端)。
  const forecast = weather;   // 理由裡要講真的預報,不講被覆寫過的數字
  if (intent && (intent.warmthDelta || intent.forceRainy)) {
    weather = {
      ...weather,
      feelsLike: adjustedFeelsLike(weather.feelsLike, intent.warmthDelta || 0),
      rainProb: intent.forceRainy ? Math.max(weather.rainProb, 80) : weather.rainProb,
    };
  }

  const wantOuter = needOuter(weather.feelsLike, weather.rainProb);
  // 外套是最外層、最先淋到:下雨天跟鞋、包一樣先拿掉怕雨的(全都怕雨就不拿,總得穿一件)
  const rainyDay = weather.rainProb >= 50;
  const everyOuter = byPart("wholebody_up");
  // 太厚的不穿;只因為下雨才穿(體感 24° 以上)的,要標了「不怕雨」才算,沒標的棉外套加上去沒有意義
  const onlyForRain = wantOuter && weather.feelsLike >= 24;
  const fitOuters = everyOuter.filter((outer) => outerFits(outer, weather.feelsLike) && (!onlyForRain || outer.rainOk === true));
  // 要穿外套的天氣,薄球衣不算外套,櫃裡有更保暖的就不拿它充數
  const warmOuters = fitOuters.filter((outer) => (outer.warmth ?? 3) >= 2);
  const wearableOuters = wantOuter && warmOuters.length ? warmOuters : fitOuters;
  const dryOuters = wearableOuters.filter((outer) => outer.rainOk !== false);
  const allOuters = rainyDay && dryOuters.length ? dryOuters : wearableOuters;
  const thinOuters = allOuters.filter((outer) => outer.warmth <= 1);
  // 說了色系:敞開穿的那件也要合色系,不然「全黑」披上彩色球衣(這櫃的薄外套全是球衣)
  const layerOuters = thinOuters.filter(fitsPalette);

  // 薄外套(棒球球衣、罩衫)是敞開當造型層穿的,熱天照樣成立,不該被 needOuter 的溫度閘門
  // 擋掉。但**不能**把它跟「不穿外套」一起丟進主迴圈比分數:主迴圈是幾千種組合取最高分,
  // 每組還帶 random()*1.6 的抖動,組合數一多兩邊的最大抖動都逼近 1.6,任何固定加減分都會
  // 被放大成「永遠」或「從不」—— 實測扣 0.6 分是 0/400 次,完全不扣是 400/400 次,中間沒有
  // 灰階。所以改成先擲一次骰子決定今天加不加,再讓主迴圈從薄外套裡挑配色最好的那件。
  // 正式/得體場合不玩「敞開薄外套」那套 —— 這櫃的薄外套全是棒球球衣,套上去會毀掉約會/面試的樣子
  const dressy = intent?.formality === "formal" || intent?.formality === "smart";
  let useOpenLayer = !wantOuter && layerOuters.length > 0 && !dressy && Math.random() < 0.35;
  let outers = wantOuter ? allOuters : (useOpenLayer ? layerOuters : [null]);
  // 講明顏色時外套不是非穿不可:16° 以上也可以只靠上衣保暖。「全黑」20° 穿黑色拉鍊帽T,
  // 不硬套深藍防風外套;合色系的外套夠合適時,照樣比分數贏過不穿(2026-10-05:這櫃唯一的黑外套是厚真皮騎士外套)
  if (wantOuter && strict && weather.feelsLike >= 16) outers = [...allOuters, null];
  // 這個場合點名要的外套(看球賽 → 球衣):不擲骰子,直接披上
  const wanted = intent?.boost ? thinOuters.filter((outer) => intent.boost.some((word) => itemText(outer).includes(word))) : [];
  if (!wantOuter && wanted.length) { useOpenLayer = true; outers = wanted; }
  if (locked.wholebody_up) { outers = [locked.wholebody_up]; useOpenLayer = false; }   // 鎖住的外套就是外套
  else if (locked.wholebody_up === null) { outers = [null]; useOpenLayer = false; }
  const target = targetWarmth(weather.feelsLike);

  // 自己的選擇(taste.js):嫌過的組合每次都扣;喜歡的(穿過、收藏過)不是每次都加。
  // 上衣×下身有幾百種組合、分數差都在抖動範圍內,每次都加的話,加 0.3 分就從 1% 變 30%、加 1.5 分變 94%
  // (2026-10-06 量的),等於天天推舊的。所以擲骰子:三成的推薦「回味」穿過、收藏過的組合,七成照規則找新的
  const recall = Boolean(taste?.size) && Math.random() < 0.3;
  const tasteOf = (a, b) => {
    const value = pairScore(taste, a, b);
    return value < 0 ? value : recall && value > 0 ? 2 : 0;
  };

  // 短褲:30° 以上幾乎都穿,28–29° 偏短褲,以下不加分
  const shortsBonus = weather.feelsLike >= 30 ? 2.5 : weather.feelsLike >= 28 ? 1.2 : 0;

  // 這次穿洋裝還是上衣＋下身:先擲骰子再挑。跟敞開的薄外套同一個道理,幾件洋裝跟上千組上衣×下身一起比分數,抖動會讓洋裝幾乎不出現。
  // 機率照件數:3 件洋裝、9 件下身 → 四分之一。體感不合的不算;講了色系的只算合色系的;沒有上衣或下身就只能穿洋裝
  const fitDresses = allDresses.filter((dress) => locked.dress || (dressFits(dress, weather.feelsLike) && fitsPalette(dress)));
  const wearDress = Boolean(locked.dress) || !hasPair
    || (fitDresses.length > 0 && Math.random() < fitDresses.length / (fitDresses.length + Math.min(tops.length, bottoms.length)));
  const bodies = wearDress
    ? (fitDresses.length ? fitDresses : allDresses).map((dress) => [dress, [null]])
    : tops.map((top) => [top, bottoms]);

  const combos = [];
  for (const [top, legs] of bodies) {
    for (const bottom of legs) {
      for (const outer of outers.length ? outers : [null]) {
        const worn = [top, bottom, outer].filter(Boolean);
        let score = 0;

        // 1) 上身保暖貼合(外套會脫所以打 8 折)
        // 敞開穿的造型層保暖貢獻當 0,免得引擎為了湊保暖度而挑錯上衣
        const upper = top.warmth + (outer && !useOpenLayer ? outer.warmth * 0.8 : 0);
        score += 4 - Math.abs(upper - target) * 2.2;
        // 20° 以下裡面至少長袖:外套一脫只剩短袖會冷(原本 18–20° 六成短袖＋外套)
        if (weather.feelsLike <= 20 && top.warmth <= 1) score -= 3;

        // 2) 下身:熱天短褲加分,冷天短褲扣分
        const bareLegs = Boolean(bottom) && bottom.warmth <= 1;
        if (bareLegs && intent?.formality !== "formal") score += shortsBonus;
        if (weather.feelsLike < 20 && bareLegs) score -= 3;
        // 20–23° 也還不是短褲天;為了保暖才穿外套,下面卻穿短褲,更怪(2026-10-05 示範衣櫃模擬:560 次裡 119 次)。
        // 下雨套防風外套配短褲照舊可以:台灣的雨天常這樣穿,褲管不會濕
        else if (weather.feelsLike < 23 && bareLegs) score -= 1.8;
        if (outer && !useOpenLayer && bareLegs && weather.feelsLike < 24) score -= 2;

        // 3) 下雨:怕雨單品扣分
        // (扣 4.5:要蓋過「全黑」這類指定色系的 +1.3／-3,不然為了顏色穿真皮外套淋雨)
        if (weather.rainProb >= 50) for (const item of worn) if (item.rainOk === false) score -= 4.5;

        // 4) 配色
        score += colorScore(worn).score;

        // 4.2) 風格一致:襯衫不配運動褲、西裝外套不配短褲、花的只留一件
        score += styleClash(top, bottom, outer);

        // 4.5) 場合貼合:說了「面試」就穩定往正式挑(權重刻意大過 ±1.6 抖動)
        if (intent) for (const item of worn) score += intentItemScore(item, intent);

        // 4.7) 指定的色系(「全黑」「大地色」)
        if (inPalette) for (const item of worn) score += paletteItemScore(item, inPalette, strict);

        // 4.8) 自己的選擇:穿過、收藏過的組合加分,說過不好看的扣分(taste.js)
        if (taste) score += tasteOf(top, bottom) + tasteOf(top, outer) + tasteOf(bottom, outer);   // 洋裝沒有下身:pairScore 遇到空的回 0

        // 5) 最近穿過降權;剛剛推薦過的也往後排(鎖住的那格不算)
        for (const item of worn) score += recencyPenalty(item, wearLog);
        if (!locked.upperbody && !locked.dress) score += seen(top, 1.4);
        if (bottom && !locked.lowerbody) score += seen(bottom, 1.4);
        if (!locked.wholebody_up) score += seen(outer, 1.4);

        combos.push({ top, bottom, outer, score });
      }
    }
  }

  // 6) 不取最高分:從接近最高分的組合裡依分數抽,連按才有變化(見 pickByScore)
  const best = pickByScore(combos);

  const outfit = wearDress ? { dress: best.top } : { upperbody: best.top, lowerbody: best.bottom };
  if (best.outer) outfit.wholebody_up = best.outer;

  const chosen = [best.top, best.bottom, best.outer].filter(Boolean);

  // 鞋子:下雨先濾掉麂皮/帆布(全櫃都怕雨就不濾,總得穿一雙),再比配色和最近穿過
  const rainy = weather.rainProb >= 50;
  const allShoes = pool("shoes");
  // 26° 以下拖鞋本來就不算選項:下雨天不怕雨的只剩拖鞋時,寧可穿怕雨的那雙(舊的示範衣櫃 12° 下雨配羊毛大衣加拖鞋)
  const dryOnly = allShoes.filter((shoe) => shoe.rainOk !== false && (weather.feelsLike >= 26 || !shoe.tags?.includes("slides")));
  const shoePool = rainy && dryOnly.length ? dryOnly : allShoes;
  let duckedRain = false;
  let bestShoe = null;
  for (const shoe of shoePool) {
    let score = colorScore([...chosen, shoe]).score + recencyPenalty(shoe, wearLog) + intentItemScore(shoe, intent) + Math.random() * 1.2;
    score += shoeClash(shoe, best.top, best.bottom, best.outer, intent?.formality === "sporty");   // 拖鞋不配襯衫、皮鞋不配運動褲
    if (taste) score += tasteOf(shoe, best.top) + (best.bottom ? tasteOf(shoe, best.bottom) : 0);
    score += paletteItemScore(shoe, inPalette, strict) + seen(shoe, 0.8);
    if (weather.feelsLike >= 30 && shoe.warmth <= 1) score += 0.8;   // 熱到爆就別穿包腳的
    if (weather.feelsLike < 20 && shoe.warmth <= 1) score -= 3;      // 反過來,涼了別穿薄鞋
    if (shoe.tags?.includes("slides")) {
      // 拖鞋是夏天限定:26° 以下就別了,再冷更不用談
      if (weather.feelsLike < 26) score -= 4;
      if (weather.feelsLike < 20) score -= 4;
    }
    if (!bestShoe || score > bestShoe.score) bestShoe = { shoe, score };
  }
  if (bestShoe) {
    outfit.shoes = bestShoe.shoe;
    duckedRain = rainy && dryOnly.length > 0 && dryOnly.length < allShoes.length;
  }

  // 襪子:有就順手配一雙(挑最久沒穿的);穿拖鞋就免了
  if (locked.socks) outfit.socks = locked.socks;
  else if (locked.socks !== null && outfit.shoes?.tags?.includes("slides") !== true) {
    const socks = byPart("socks").sort((a, b) => (wearLog[a.id] || "").localeCompare(wearLog[b.id] || ""));
    if (socks.length) outfit.socks = socks[0];
  }

  // 包:同樣先過雨,再比配色。下雨天要帶傘,順便偏好裝得下傘的後背包
  const allBags = pool("bag");
  const dryBags = allBags.filter((bag) => bag.rainOk !== false);
  const bagPool = rainy && dryBags.length ? dryBags : allBags;
  let bestBag = null;
  for (const bag of bagPool) {
    let score = colorScore([...chosen, bag]).score + recencyPenalty(bag, wearLog) + intentItemScore(bag, intent) + Math.random() * 1.2;
    score += paletteItemScore(bag, inPalette, strict) + seen(bag, 0.8);
    if (rainy && bag.tags?.includes("backpack")) score += 1;   // 折傘塞得進去
    if (!bestBag || score > bestBag.score) bestBag = { bag, score };
  }
  if (bestBag) outfit.bag = bestBag.bag;

  // 眼鏡、手錶、其他配件(2026-10-06 本人:今日推薦從來不配這幾類,舊版引擎根本沒挑)。
  // 只挑已經有的(想買的不算,也不看保暖度),比配色、色系、場合、最近戴過:
  //   手錶手環:有就戴一支,每天都戴的東西
  //   眼鏡:一般眼鏡照戴;太陽眼鏡只在不太會下雨的日子
  //   其他配件(帽子、項鍊…):一半的機率加,不每套都塞
  const wornSoFar = [...chosen, outfit.shoes, outfit.bag].filter(Boolean);
  const pickAccessory = (part, keep = () => true, bonus = () => 0) => {
    if (locked[part]) return locked[part];
    if (locked[part] === null) return null;
    let bestAcc = null;
    for (const acc of items) {
      if (acc.part !== part || acc.wishlist || !keep(acc)) continue;
      const score = colorScore([...wornSoFar, acc]).score + recencyPenalty(acc, wearLog) + intentItemScore(acc, intent)
        + paletteItemScore(acc, inPalette, strict) + seen(acc, 0.8) + bonus(acc) + Math.random() * 1.2;
      if (!bestAcc || score > bestAcc.score) bestAcc = { acc, score };
    }
    return bestAcc?.acc || null;
  };
  const watch = pickAccessory("wrist");
  if (watch) outfit.wrist = watch;
  const glasses = pickAccessory("eyewear", (item) => weather.rainProb < SUNNY_RAIN_MAX || !isSunglasses(item));
  if (glasses) outfit.eyewear = glasses;
  if (locked.accessories_up || Math.random() < 0.5) {
    const extra = pickAccessory("accessories_up");
    if (extra) outfit.accessories_up = extra;
  }
  // 皮帶(2026-10-06):有褲頭的褲子才繫;跟鞋子深淺接近的優先(深色皮鞋配深色皮帶)
  if (locked.belt || takesBelt(best.bottom)) {
    const shoeL = outfit.shoes?.color ? hexToHsl(outfit.shoes.color).l : null;
    const belt = pickAccessory("belt", () => true, (acc) => (shoeL !== null && acc.color && Math.abs(hexToHsl(acc.color).l - shoeL) < 0.2 ? 0.8 : 0));
    if (belt) outfit.belt = belt;
  }
  // 戒指有就戴一只;項鍊四成。隨身小物(鋼筆)不是穿的,不配
  const ring = pickAccessory("ring");
  if (ring) outfit.ring = ring;
  if (locked.necklace || Math.random() < 0.4) {
    const necklace = pickAccessory("necklace");
    if (necklace) outfit.necklace = necklace;
  }
  const duckedRainBag = rainy && dryBags.length > 0 && dryBags.length < allBags.length;
  // 實際因為雨被剔掉的那些(理由要照實講,不寫死「麂皮帆布鞋」)
  const skippedShoes = duckedRain ? allShoes.filter((shoe) => shoe.rainOk === false) : [];
  const skippedBags = duckedRainBag ? allBags.filter((bag) => bag.rainOk === false) : [];

  const reasons = [];
  if (intent?.formality) {
    const how = { formal: "正式一點", smart: "得體一點", sporty: "好活動的", casual: "輕鬆自在" }[intent.formality];
    // 場合標籤本身就是那句話(如「得體一點」)時,別再接一次同樣的字,免得「為『得體一點』挑得體一點」
    const tail = how && !intent.label.includes(how) && !how.includes(intent.label) ? `挑${how}` : "搭配";
    reasons.push(`為「${intent.label}」${tail}`);
  }
  const feel = weather.feelsLike;
  // 天氣那句後面接這套實際穿了什麼(2026-11-29):舊版只有「體感 33°,選透氣的穿」,訪客衣櫃 24° 以上 120 次推薦理由一字不差
  const advice = `${feel >= 28 ? "選透氣的穿" : feel >= 22 ? "薄長袖或短袖都行" : feel >= 16 ? "記得保暖" : "穿暖一點"}${wornWords(best.top, best.bottom)}`;
  // 外面很熱、人說冷:多半是冷氣房、圖書館。外套要講成「帶著進室內穿」,不是「早晚偏涼」
  const indoorCold = intent?.warmthDelta < 0 && forecast.feelsLike >= 28;
  if (intent?.warmthDelta) {
    reasons.push(`照你說的${warmthPhrase(intent.warmthDelta)}:${forecast.when ? "明天" : ""}預報體感 ${forecast.feelsLike}°,照 ${feel}° 的穿法挑,${advice}`);
  } else {
    reasons.push(`${forecast.when === "night" ? "晚上了,照明天白天配:" : forecast.when ? "明天" : ""}體感 ${feel}°,${advice}`);
  }
  if (wantOuter && !onlyForRain && !best.outer && !wearableOuters.length && everyOuter.length && !locked.wholebody_up && locked.wholebody_up !== null) {
    reasons.push("櫃裡的外套這個天氣太厚,先不穿");
  }
  if (best.outer && !locked.wholebody_up) {
    const name = `「${best.outer.name}」`;
    if (useOpenLayer) reasons.push(`熱歸熱,${name}敞開穿當個層次`);
    else if (indoorCold) reasons.push(`外面還是 ${forecast.feelsLike}°,${name}帶著,進冷氣房再穿`);
    else if (feel < 24) {
      // 早晚偏涼只在今天溫差大時才講;整天都冷就直說
      const why = feel < 18 ? "天冷" : !intent?.warmthDelta && forecast.tMax - forecast.tMin >= 6 ? "早晚偏涼" : "有點涼";
      reasons.push(`${why},搭${name}`);
    } else reasons.push(`${intent?.forceRainy ? "你說會下雨" : "會下雨"},加件${name}`);
  }
  if (exclusion.applied.length) {
    // 本來要加外套的原因照實講(needOuter):體感 24° 以下是冷,24° 以上是因為會下雨。
    // 以前一律寫「體感 X° 本來會加件外套」,25° 下雨天就前面說「薄長袖或短袖都行」、這裡又說會加外套(2026-10-24 試用者抓到)
    const rainyWhy = intent?.forceRainy ? "你說會下雨" : "會下雨";
    // 衣櫃裡本來就沒外套,「本來會加件外套」是假話(驗收讀 code 抓到):只有櫃裡有外套才講
    const hadOuter = items.some((item) => item.part === "wholebody_up");
    const cold = !(exclusion.noOuter && wantOuter && hadOuter) ? ""
      : feel < 24 ? `;體感 ${feel}° 本來會加件外套,怕冷就自己帶一件` : `;${rainyWhy},本來會加件外套,怕淋濕就自己帶一件`;
    reasons.push(`照你說的不要${exclusion.applied.join("、")}${cold}`);
  }
  reasons.push(...exclusion.notes);
  // 使用者自己說會下雨時,別報「降雨 80%」(那是被覆寫的假數字,和面板上的真預報打架);用「你說會下雨」誠實表述
  if (intent?.forceRainy) reasons.push("你說會下雨,記得帶傘");
  else if (weather.rainProb >= 50) reasons.push(`${forecast.when ? "明天" : ""}降雨 ${weather.rainProb}%,記得帶傘`);
  else if (weather.rainProb >= 30) reasons.push(`${forecast.when ? "明天" : ""}降雨 ${weather.rainProb}%,包包塞把折傘`);
  if (skippedShoes.length || skippedBags.length) {
    const avoided = [
      skippedShoes.length && `${materialsOf(skippedShoes).join("、")}的鞋`,
      skippedBags.length && `${materialsOf(skippedBags).join("、")}的包`,
    ].filter(Boolean);
    reasons.push(`會下雨,${avoided.join("和")}先收著`);
  }
  // 這套裡有自己穿過、收藏過的組合:講出來,知道推薦是看過你的選擇的
  const recalled = recall && pairScore(taste, best.top, best.bottom) > 0;
  if (recalled) reasons.push(`「${best.top.name}」配「${best.bottom.name}」你之前穿過或收藏過`);
  const colorInfo = colorScore([best.top, best.bottom, best.outer].filter(Boolean));
  if (inPalette) {
    // 說了色系就講做到幾成;櫃裡湊不齊也照實講,不假裝
    const pieces = [best.top, best.bottom, best.outer, outfit.shoes].filter(Boolean);
    const off = pieces.filter((item) => !fitsPalette(item));
    // 鞋子、外套不合色系,是因為合的那件怕雨收起來了:講雨,不講「櫃裡沒有」
    const rainedShoe = outfit.shoes && off.includes(outfit.shoes) && !locked.shoes
      ? skippedShoes.find((shoe) => shoe.color && inPalette(shoe)) : null;
    const rainedOuter = rainy && best.outer && off.includes(best.outer) && !locked.wholebody_up
      ? everyOuter.find((outer) => outer.rainOk === false && outer.color && inPalette(outer)) : null;
    const others = off.filter((item) => !(rainedShoe && item === outfit.shoes) && !(rainedOuter && item === best.outer));
    const why = [
      rainedOuter && `合色系的「${rainedOuter.name}」怕雨,外套換成「${best.outer.name}」`,
      rainedShoe && `合色系的「${rainedShoe.name}」怕雨先收著,鞋子換成「${outfit.shoes.name}」`,
      others.length && `「${others[0].name}」${others.length > 1 ? `等 ${others.length} 件` : ""}不在這個色系(櫃裡這個條件下沒有更合的)`,
    ].filter(Boolean);
    reasons.push(why.length
      ? `照「${intent.palette.label}」挑,不過${why.join(";")}`
      : `照「${intent.palette.label}」挑,整套都在這個色系`);
  } else if (colorInfo.score > 0) reasons.push(colorInfo.label === LOW_KEY ? lowKeyLine([best.top, best.bottom, best.outer]) : colorInfo.label);

  // 誠實:說了要正式/得體,但櫃裡湊不出來時講清楚,別假裝挑到了
  if (intent?.formality === "formal" || intent?.formality === "smart") {
    if (!chosen.some((it) => cueHit(it)?.kind === "正式")) {
      reasons.push("櫃裡正式的衣服不多,先挑了最接近的");
    }
    // 跟下面「看到的線索」用同一把尺(cueHit),免得一邊說 leather 正式、一邊說沒正式鞋。
    // 原因要分清楚:被雨剔掉的不能講成「櫃裡沒有」(審查 F16);鞋是自己鎖的就不用解釋
    if (outfit.shoes && !locked.shoes && cueHit(outfit.shoes)?.kind !== "正式") {
      const rainedOut = skippedShoes.find((shoe) => cueHit(shoe)?.kind === "正式");
      const passedOver = allShoes.find((shoe) => cueHit(shoe)?.kind === "正式");
      if (rainedOut) reasons.push(`「${shortName(rainedOut.name)}」怕雨先收著,鞋換一雙不怕淋的`);
      else if (passedOver) reasons.push(`「${shortName(passedOver.name)}」這次沒選上,鞋配了輕鬆一點的`);
      else reasons.push("櫃裡沒有皮鞋這類正式的鞋,先配這雙");
    }
  }

  // 透明化:每件核心單品偏正式、休閒還是運動,看的是名字裡哪個字。不放進主要理由(2026-10-19 評論:主畫面讀起來像內部規則,
  // 會讓人停下來懷疑分類),另外回傳 details,畫面收在「怎麼判斷的」裡,點開才看到
  const details = [];
  if (intent?.formality) {
    details.push("照名字和標籤裡的字判斷:看到「襯衫」「西裝」「皮鞋」這類算偏正式,「球衣」「運動」「慢跑」算偏運動,「牛仔」「短褲」「T 恤」算偏休閒;一件兩種都有,兩邊都算");
    for (const it of [...chosen, outfit.shoes].filter(Boolean)) {
      const hits = cueHits(it);
      const short = shortName(it.name);
      // 線索詞有一半是英文標籤(leather、tee),畫面上換成中文(審查 F50)
      const zh = (hit) => `「${CUE_ZH[hit.w] || hit.w}」`;
      // 命中兩種以上就把證據都列出來、不下結論:評分本來就兩邊都算(intentItemScore)。以前只講第一個,
      // 「黑色真皮厚底休閒鞋」標籤有 leather 也有 sneakers,畫面只寫「偏正式:有皮革」,跟名字打架(2026-10-19 驗收)。
      // 104 件裡有 20 件是兩種都有(白色棉質長袖襯衫:襯衫＋棉),寫「都沾一點」白襯衫會很怪,所以只列哪個字偏哪邊
      details.push(!hits.length ? `「${short}」看不出偏哪一種,照天氣和顏色挑的`
        : hits.length === 1 ? `「${short}」偏${hits[0].kind}:名字或標籤裡有${zh(hits[0])}`
          : `「${short}」${hits.length === 2 ? "兩邊" : "三種"}都有:${hits.map((hit) => `${zh(hit)}偏${hit.kind}`).join("、")}`);
    }
  }

  return { outfit, reasons, details, recalled, unlocked: exclusion.unlocked };
}
