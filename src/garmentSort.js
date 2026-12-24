// [本 fork 新增] 自動認衣服是哪一種(2026-12-23 本人:「讓網站在自動化一點然後優化整體演算法 分類系統」)。
// 以前只看去背後的輪廓(localWardrobe guessPart):站主 110 張只對 84 張(76%),外套 10 件一件都認不出來,全被當上衣。
// 現在把去背後的圖丟進 Google 的 MobileNet V3(ImageEmbedder,Apache-2.0,跟去背同一套運算程式)換成一串數字,
// 再用自己訓練的一層小分類器分成 12 種,最後合成網站的分類。照片一樣只在這台裝置上算,不上傳。
// 分類器用公開的 clothing-dataset(CC0)訓練,站主的 110 張只拿來考試、沒有拿來練。怎麼練、怎麼量:work/autosort-2026-12-23/。
// 認得出來的:上衣(短袖、長袖、厚)、外套(一般、厚)、長褲、短褲、裙子、洋裝、鞋、帽子。
// 認不出來的:包、襪子、眼鏡、首飾——資料裡沒有。這幾種會落在「沒把握」,畫面上請人點一下。
// 沒把握的門檻是在公開照片上定的(拍照的人沒出現在訓練裡),見 garmentSortModel.js 開頭的數字。
import { embedCutout } from "./cutout.js";
import { guessPart, guessSleeve, looksTilted, rotateBlob, TILT_PARTS } from "./localWardrobe.js";

/* 選單和自動分類共用的種類。noun 寫進品名(推薦也看品名),label 是選單、按鈕上的字,cut 是單品頁「長短／厚薄」那一欄(garmentCut.js) */
export const KINDS = {
  short: { part: "upperbody", cut: "short", noun: "短袖上衣", label: "短袖上衣" },
  long: { part: "upperbody", cut: "long", noun: "長袖上衣", label: "長袖上衣" },
  thick: { part: "upperbody", cut: "thick", noun: "厚上衣", label: "厚上衣" },
  lightOuter: { part: "wholebody_up", cut: "light", noun: "薄外套", label: "薄外套" },
  outer: { part: "wholebody_up", cut: "mid", noun: "外套", label: "外套" },
  heavyOuter: { part: "wholebody_up", cut: "heavy", noun: "厚外套", label: "厚外套" },
  pants: { part: "lowerbody", cut: "pants", noun: "長褲", label: "長褲" },
  shorts: { part: "lowerbody", cut: "shorts", noun: "短褲", label: "短褲" },
  miniskirt: { part: "lowerbody", cut: "miniskirt", noun: "短裙", label: "短裙" },
  skirt: { part: "lowerbody", cut: "skirt", noun: "長裙", label: "長裙" },
  dress: { part: "dress", cut: "short", noun: "洋裝", label: "短袖、無袖洋裝" },
  longDress: { part: "dress", cut: "long", noun: "長袖洋裝", label: "長袖洋裝" },
  shoes: { part: "shoes", cut: null, noun: "鞋", label: "鞋" },
  socks: { part: "socks", cut: null, noun: "襪子", label: "襪子" },
  bag: { part: "bag", cut: null, noun: "包", label: "包" },
  hat: { part: "accessories_up", cut: null, noun: "帽子", label: "帽子" },
  belt: { part: "belt", cut: null, noun: "皮帶", label: "皮帶" },
  other: { part: "accessories_up", cut: null, noun: "配件", label: "其他配件" },
};
export const KIND_GROUPS = [
  { label: "上衣", kinds: ["short", "long", "thick"] },
  { label: "外套", kinds: ["lightOuter", "outer", "heavyOuter"] },
  { label: "下身", kinds: ["pants", "shorts", "miniskirt", "skirt"] },
  { label: "洋裝", kinds: ["dress", "longDress"] },
  { label: "鞋、包、配件", kinds: ["shoes", "socks", "bag", "hat", "belt", "other"] },
];

/** 只看輪廓的結果(模型載不到、舊瀏覽器用這個,跟 2026-12-23 以前一樣),也是分類器的一部分輸入 */
export function shapeOf(bitmap) {
  return { part: guessPart(bitmap), sleeve: guessSleeve(bitmap), ratio: bitmap.height / bitmap.width };
}

const softmax = (values) => {
  const top = Math.max(...values);
  const exp = values.map((value) => Math.exp(value - top));
  const sum = exp.reduce((total, value) => total + value, 0);
  return exp.map((value) => value / sum);
};

const unit = (vector) => {
  let length = 0;
  for (const value of vector) length += value * value;
  return 1 / (Math.sqrt(length) || 1);
};
/* 一層分類器:weights 是 int8(一類一列),每一類乘回自己的 scale;rule 是 6 個輪廓特徵,權重沒壓縮。
   views:要看的特徵,一個或兩個(整件、上半截放大),各自正規化再接起來 */
function classify(head, views, rule) {
  const width = views.reduce((sum, view) => sum + view.length, 0);
  const even = 1 / Math.sqrt(views.length);
  return softmax(head.names.map((_, row) => {
    let total = 0, at = row * width;
    for (const view of views) {
      let sum = 0;
      for (let i = 0; i < view.length; i += 1) sum += head.weights[at + i] * view[i];
      total += sum * unit(view) * even;
      at += view.length;
    }
    total *= head.scale[row];
    for (let i = 0; i < rule.length; i += 1) total += head.rule[row][i] * rule[i];
    return total + head.bias[row];
  }));
}
const average = (lists) => lists[0].map((_, i) => lists.reduce((sum, list) => sum + list[i], 0) / lists.length);

const ASK_KIND = "這件不太確定，是哪一種？";
const ASK_CUT = {
  top: { ask: "這件是短袖、長袖還是厚的？", options: ["short", "long", "thick"] },
  outer: { ask: "這件外套是多厚的？", options: ["lightOuter", "outer", "heavyOuter"] },
  skirt: { ask: "這件裙子是長是短？", options: ["miniskirt", "skirt"] },
  dress: { ask: "這件洋裝是長袖嗎？", options: ["dress", "longDress"] },
};

/** 判斷本身,不碰畫面和瀏覽器,測試腳本直接叫。vectors:原圖、左右翻轉各一份 { whole, upper }(整件、上半截放大);shape:shapeOf 的結果 */
export function decide(model, vectors, shape) {
  const rule = [shape.part === "upperbody", shape.part === "lowerbody", shape.part === "shoes", shape.part === "belt", shape.sleeve === "long"].map(Number);
  rule.push(Math.min(1.2, Math.max(-1.2, Math.log(shape.ratio))));
  // 大類看兩個視角:整件縮到 224 像素,拉鍊、門襟、領子糊掉,外套和上衣就分不開(加了之後外套 78% → 81%)。袖長、厚薄只看整件
  const run = (head, both) => average(vectors.map(({ whole, upper }) => classify(head, both ? [whole, upper] : [whole], rule)));
  return judge(model, run(model.kind, true), run(model.top), run(model.outer), shape);
}

/** 三組機率 → 是哪一種、有沒有把握。12 種、上衣(短、長、厚)、外套(一般、厚) */
export function judge(model, kindP12, top, outer, shape) {
  const fine = Object.fromEntries(kindP12.map((p, i) => [model.kind.names[i], p]));
  const isTop = fine.tee + fine.longs + fine.shirt + fine.hoodie, isOuter = fine.outer + fine.blazer;
  const parts = { top: isTop, outer: isOuter, pants: fine.pants, shorts: fine.shorts, skirt: fine.skirt, dress: fine.dress, shoes: fine.shoes, hat: fine.hat };
  const kinds = [
    ["short", isTop * top[0]], ["long", isTop * top[1]], ["thick", isTop * top[2]],
    ["outer", isOuter * outer[0]], ["heavyOuter", isOuter * outer[1]],
    ["pants", fine.pants], ["shorts", fine.shorts],
    [shape.ratio >= model.longSkirt ? "skirt" : "miniskirt", fine.skirt],
    ["dress", fine.dress],   // 袖長不猜:照輪廓看,無袖洋裝幾乎都被說成長袖(2026-12-23 看圖對過),一律問
    ["shoes", fine.shoes], ["hat", fine.hat],
  ].sort((a, b) => b[1] - a[1]);
  // 分類照「哪一類」加總後最高的;袖長、厚薄在那一類裡面再挑
  const [part, partP] = Object.entries(parts).sort((a, b) => b[1] - a[1])[0];
  const inPart = { top: ["short", "long", "thick"], outer: ["outer", "heavyOuter"], pants: ["pants"], shorts: ["shorts"], skirt: ["skirt", "miniskirt"], dress: ["dress"], shoes: ["shoes"], hat: ["hat"] }[part];
  const [kind, kindP] = kinds.find(([id]) => inPart.includes(id));
  // 哪一類、長短厚薄分開看有沒有把握。外套的厚薄(77%)、裙子的長短、洋裝的袖長都不夠準,一律問
  const partSure = partP >= model.sure[part];
  const cutSure = part === "top" ? kindP / partP >= model.sureCut : !ASK_CUT[part];
  const sure = partSure && cutSure;
  // 襯衫、西裝外套認得很準才寫進品名:推薦看品名分正式、休閒,寫錯比不寫糟
  const noun = part === "top" && fine.shirt >= model.sureNoun && kind !== "thick" ? `${kind === "short" ? "短袖" : "長袖"}襯衫`
    : part === "outer" && fine.blazer >= model.sureNoun && kind === "outer" ? "西裝外套" : KINDS[kind].noun;
  const ranked = [kind, ...kinds.map(([id]) => id).filter((id) => id !== kind)];
  // 大概知道是哪一類、只差長短厚薄:只問那一項(「外套是多厚的?」);連哪一類都不太確定:最像的三種
  const only = !cutSure && partP >= 0.8 ? ASK_CUT[part] : null;
  // 連哪一類都很沒把握的:還沒有人確認之前,推薦先不拿來配(recommend.js settledItems)
  const unsure = !partSure && (partP < 0.8 || part === "shoes" || part === "hat");   // 包常被看成鞋、帽子,這兩種差一點也不算數
  return { kind, noun, sure, partSure, unsure, p: partP, onlyCut: Boolean(only), ask: sure ? "" : only?.ask || ASK_KIND, options: only?.options || ranked.slice(0, 3), ranked };
}

/** 只有輪廓時的猜法:跟以前同一套,一律算沒把握 */
export function decideByShape(shape) {
  const kind = shape.part === "lowerbody" ? (shape.ratio < 1.35 ? "shorts" : "pants")
    : shape.part === "shoes" ? "shoes" : shape.part === "belt" ? "belt" : shape.sleeve === "long" ? "long" : "short";
  const options = { shorts: ["shorts", "miniskirt", "pants"], pants: ["pants", "skirt", "shoes"], shoes: ["shoes", "pants", "bag"], belt: ["belt", "bag", "other"], long: ["long", "outer", "thick"], short: ["short", "outer", "dress"] }[kind];
  return { kind, noun: KINDS[kind].noun, sure: false, partSure: false, unsure: false, p: 0, ask: ASK_KIND, options, ranked: options };
}

/* 三顆按鈕都不對時,按「都不是」換這一排:包、襪子這些模型沒看過,永遠不會排進前三(2026-12-23 驗收) */
export const REST_KINDS = ["bag", "socks", "shoes", "hat", "belt", "other"];

/* 模型 11 MB,下載卡住就不等了,改照輪廓猜(2026-12-23 驗收:卡住時一次加好幾件永遠停在「看看是哪一種…」,一件都沒存)。
   等過一次沒等到,後面每件只等一下;哪一件等到了就恢復 */
const WAIT_MS = 20000, WAIT_AGAIN_MS = 2000;
let gaveUp = false;
function embedInTime(blob) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { gaveUp = true; reject(new Error("認衣服的模型還沒載好")); }, gaveUp ? WAIT_AGAIN_MS : WAIT_MS);
    embedCutout(blob).then((vectors) => { gaveUp = false; resolve(vectors); }, reject).finally(() => clearTimeout(timer));
  });
}

/* 看一張圖:輪廓、斜了幾度、是哪一種 */
async function look(blob) {
  const bitmap = await createImageBitmap(blob);
  let shape = null, tilt = null;
  try {
    shape = shapeOf(bitmap);
    tilt = looksTilted(bitmap);
  } finally { bitmap.close?.(); }
  let result = null;
  try {
    const [{ MODEL }, vectors] = await Promise.all([import("./garmentSortModel.js"), embedInTime(blob)]);
    result = decide(MODEL, vectors, shape);
  } catch (cause) {
    console.warn("認衣服的模型用不了,改照輪廓猜", cause);
    result = decideByShape(shape);
  }
  return { ...result, shape, tilt: tilt?.tilted ? tilt : null };
}

/** 去背後的圖 → { kind, noun, sure, partSure(只差長短厚薄), unsure(哪一類都沒把握), ask(要問的那句), onlyCut(只問長短厚薄), options(按鈕), tilted, straight }。
 *  放歪了(looksTilted)就往右、往左轉到直立再各看一次。橫放的褲子照原樣看像上衣或洋裝(2026-12-23 站主兩件都認錯),
 *  轉正才認得出來。只有一邊看起來褲管朝下、而且認得很有把握,straight 才給轉好的圖,呼叫的那邊直接換上;
 *  分不出哪邊朝上就不亂轉,照舊提醒放歪了 */
export async function sortGarment(blob) {
  const first = await look(blob);
  const isWorn = (kind) => TILT_PARTS.includes(KINDS[kind].part);
  if (!first.tilt || (first.sure && !isWorn(first.kind))) return { ...first, tilted: null };
  const turns = [];
  for (const angle of [first.tilt.turn.right, first.tilt.turn.left]) {
    const turned = await rotateBlob(blob, angle);
    turns.push({ ...(await look(turned)), blob: turned });
  }
  const legsDown = turns.filter((turn) => turn.shape.part === "lowerbody" && KINDS[turn.kind].part === "lowerbody");
  const pick = legsDown.length === 1 ? legsDown[0] : [...turns].sort((a, b) => b.p - a.p)[0];
  // 本來那樣看就很有把握、轉了反而沒比較像:不是放歪,是本來就寬(攤開的毛衣)
  if (first.sure && first.p >= pick.p) return { ...first, tilted: null };
  // 兩邊的輪廓都像褲管朝下(褲管疊在一起、捲起來的褲子)就分不出上下,不自動轉:2026-12-23 站主那件被轉成褲頭朝下
  const oneWay = turns.filter((turn) => turn.shape.part === "lowerbody").length === 1;
  if (pick.sure && legsDown.length === 1 && oneWay) return { ...pick, tilted: first.tilt, straight: pick.blob };
  const ranked = [...new Set([pick.kind, first.kind, ...pick.ranked])];
  return { ...pick, sure: false, partSure: false, unsure: !pick.partSure || pick.kind !== first.kind, onlyCut: false, ask: ASK_KIND, tilted: isWorn(pick.kind) ? first.tilt : null, options: ranked.slice(0, 3), ranked };
}
