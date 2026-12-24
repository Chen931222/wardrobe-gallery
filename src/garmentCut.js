// [本 fork 新增] 上衣是短袖、長袖還是厚的;下身是長褲、短褲還是裙子。衣櫃的細分(2026-11-30 本人「衣櫃並沒有分別長短褲長短袖」)、
// 推薦理由「這套是短袖配短褲」(recommend.js wornWords)都從這裡讀,兩邊才不會一個叫短袖、一個叫長袖。
// 看的是保暖度(站主的是標的,自己加的是 wishCheck guessWarmth 照品名猜的),名字和標籤寫了短袖、背心先算。
// 限制:站主「白色圓領寬版素T(GU)」保暖度標 2、名字沒寫短袖,會被算成長袖(資料問題,2026-11-29 記過,沒改)。

/* cut(2026-11-30 本人附 GAP 長袖 Polo 衫截圖:「編輯頁沒辦法改長短袖」):單品頁自己選的長短,存在編輯紀錄(App.jsx EDIT_FIELDS)。
   沒選(null)就照名字和保暖度猜(下面 topCut／bottomCut 原本那套)。選了就蓋過去:「Polo衫」名字猜是短袖,選長袖就當長袖。
   推薦看的是保暖度,所以選了也換保暖度(warmthWithCut):短袖 1、長袖 2、厚上衣至少 3(毛衣原本 4 就留 4)、短褲 1、長褲至少 2(本來 1 的給 3) */
/* 2026-12-23 分類系統補齊(本人:「優化整體演算法 分類系統」):外套分薄、一般、厚(以前一律當 3,只有品名寫「羽絨」「大衣」才算厚,
   拍照加的羽絨叫「黑色外套」,20° 也會推);下身多短裙、長裙;洋裝分短袖、長袖、厚。
   厚薄對著 recommend.js 的保暖度 1–5:薄外套 2(防風、襯衫外套)、一般 3(牛仔、夾克、西裝)、厚 5(羽絨、毛呢大衣、鋪棉)。 */
export const CUT_CHOICES = {
  upperbody: [["short", "短袖"], ["long", "長袖"], ["thick", "厚上衣"]],
  lowerbody: [["shorts", "短褲"], ["pants", "長褲"], ["miniskirt", "短裙"], ["skirt", "長裙"]],
  wholebody_up: [["light", "薄外套"], ["mid", "一般"], ["heavy", "厚外套"]],
  dress: [["short", "短袖、無袖"], ["long", "長袖"], ["thick", "厚的"]],
};
const CUT_WARMTH = { short: 1, long: 2, shorts: 1, pants: 3, miniskirt: 1, skirt: 3, light: 2, mid: 3, heavy: 5 };
/** 這件選的長短,跟分類對得上才算(上衣選了長袖、後來改成下身,就當沒選) */
export function chosenCut(item) {
  if (!(CUT_CHOICES[item?.part] || []).some(([id]) => id === item.cut)) return null;
  // 2026-12-23 以前沒有裙子可選:名字有「裙」的,選「短裙」存的是 shorts、「長裙」存的是 pants。讀的時候轉過來,存的不動
  if (item.part === "lowerbody" && /裙/.test(item.name || "") && !/褲/.test(item.name || "")) return { shorts: "miniskirt", pants: "skirt" }[item.cut] || item.cut;
  return item.cut;
}
/** 推薦用的保暖度:選了長短照選的;沒選照原本(站主標的,或 guess 照品名猜) */
export function warmthWithCut(item, guess) {
  const base = item.warmth ?? guess(item);
  const cut = chosenCut(item);
  if (!cut) return base;
  if (cut === "thick") return Math.max(3, base);
  if (cut === "pants" || cut === "skirt") return base >= 2 ? base : CUT_WARMTH[cut];   // 站主標 2 的薄長褲(麻、垂墜)選長褲不變厚(驗收 2026-11-30)
  if (cut === "light") return Math.min(CUT_WARMTH.light, base);   // 球衣原本 1,選薄外套不變厚
  if (cut === "mid") return base === 4 ? 4 : CUT_WARMTH.mid;
  return CUT_WARMTH[cut];
}

const textOf = (item) => `${item.name || ""} ${(item.tags || []).join(" ")}`.toLowerCase().replace(/shortsleeve/g, "short-sleeve");

/** 上衣:"vest" 背心｜"short" 短袖｜"long" 長袖｜"thick" 厚上衣(帽T、大學T、毛衣,保暖度 3 以上) */
export function topCut(item) {
  const text = textOf(item);
  const warmth = item.warmth ?? 1;
  const cut = chosenCut(item);
  if (cut) return cut === "short" && /背心|tank|sleeveless|無袖/.test(text) ? "vest" : cut;
  if (/背心|tank|sleeveless|無袖/.test(text)) return "vest";
  if (/短袖|五分袖|半袖|short[- ]sleeve/.test(text)) return "short";
  return warmth >= 3 ? "thick" : warmth >= 2 ? "long" : "short";
}

/** 下身:{ short: 短的(保暖度 1,品名有短褲、短裙), skirt: 裙子 } */
export function bottomCut(item) {
  const cut = chosenCut(item);
  return { short: cut ? cut === "shorts" || cut === "miniskirt" : (item.warmth ?? 3) <= 1, skirt: cut === "skirt" || cut === "miniskirt" || /裙|skirt/.test(textOf(item)) };
}

/** 外套:"light" 薄(保暖度 2 以下)｜"mid"｜"heavy" 厚(5)。選了照選的 */
export function outerCut(item) {
  const warmth = item.warmth ?? 3;
  return chosenCut(item) || (warmth >= 5 ? "heavy" : warmth <= 2 ? "light" : "mid");
}

/** 講「薄外套」「短褲」時要對的那一欄(recommend.js findItemForSwap):每件都給 CUT_CHOICES 的 id */
export function cutIdOf(item) {
  if (item.part === "wholebody_up") return outerCut(item);
  if (item.part === "upperbody") { const cut = topCut(item); return cut === "vest" ? "short" : cut; }
  if (item.part === "lowerbody") { const { short, skirt } = bottomCut(item); return skirt ? (short ? "miniskirt" : "skirt") : short ? "shorts" : "pants"; }
  return chosenCut(item);
}

/** 衣櫃細分用的那一格。背心併進短袖;裙子不分長短(件數少,分了每格一兩件);洋裝不再分 */
export function closetCut(item) {
  if (item.part === "wholebody_up") return outerCut(item);
  if (item.part === "upperbody") { const cut = topCut(item); return cut === "vest" ? "short" : cut; }
  if (item.part === "lowerbody") { const { short, skirt } = bottomCut(item); return skirt ? "skirt" : short ? "shorts" : "pants"; }
  return null;
}
export const CLOSET_CUTS = {
  upperbody: [["short", "短袖"], ["long", "長袖"], ["thick", "厚上衣"]],
  lowerbody: [["pants", "長褲"], ["shorts", "短褲"], ["skirt", "裙子"]],
  wholebody_up: [["light", "薄外套"], ["mid", "一般"], ["heavy", "厚外套"]],
};
/** 每個 cut 的說法(單品頁「照名字猜(…)」用) */
export const CUT_WORDS = { short: "短袖", long: "長袖", thick: "厚上衣", shorts: "短褲", pants: "長褲", miniskirt: "短裙", skirt: "裙子", light: "薄外套", mid: "一般", heavy: "厚外套" };

/** 新增時名稱欄下面的常用品名(2026-11-30 本人「加入常用的命名服裝名稱,選擇會根據短褲袖列出」)。
 *  每個字都對過 guessWarmth:「帽T」「大學T」3、「毛衣」「針織衫」4、「羽絨外套」「大衣」5、「短褲」「短裙」「拖鞋」1;
 *  看照片認的那一組(cut)排第一行。cut 是 CUT_CHOICES 的 id(2026-12-23 起由 garmentSort.js 認,原本只有 "short"／"long") */
export const NAME_CHOICES = {
  upperbody: [
    { cut: "short", label: "短袖", nouns: ["短袖T恤", "短袖襯衫", "Polo衫", "背心"] },
    { cut: "long", label: "長袖", nouns: ["長袖T恤", "長袖襯衫"] },
    { cut: "thick", label: "厚的", nouns: ["帽T", "大學T", "毛衣", "針織衫"] },
  ],
  lowerbody: [
    { cut: "pants", label: "長褲", nouns: ["牛仔褲", "休閒長褲", "西裝褲", "寬褲", "運動褲"] },
    { cut: "shorts", label: "短褲", nouns: ["短褲", "牛仔短褲", "運動短褲"] },
    { cut: "skirt", also: "miniskirt", label: "裙子", nouns: ["短裙", "長裙"] },
  ],
  wholebody_up: [
    { cut: "mid", label: "一般", nouns: ["外套", "夾克", "西裝外套", "牛仔外套"] },
    { cut: "heavy", label: "厚的", nouns: ["羽絨外套", "大衣", "皮衣", "厚外套"] },
    { cut: "light", label: "薄的", nouns: ["防風外套", "襯衫外套", "罩衫"] },
  ],
  dress: [
    { cut: "short", label: "短袖、無袖", nouns: ["洋裝", "短袖洋裝", "無袖洋裝"] },
    { cut: "long", label: "長袖", nouns: ["長袖洋裝", "針織洋裝"] },
  ],
  shoes: [{ cut: null, label: "", nouns: ["球鞋", "帆布鞋", "皮鞋", "靴子", "拖鞋", "涼鞋"] }],
};
export function nameChoices(part, cut) {
  const groups = NAME_CHOICES[part] || [];
  const hit = (group) => group.cut === cut || group.also === cut;
  return cut ? [...groups.filter(hit), ...groups.filter((group) => !hit(group))] : groups;
}
