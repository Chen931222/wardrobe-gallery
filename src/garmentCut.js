// [本 fork 新增] 上衣是短袖、長袖還是厚的;下身是長褲、短褲還是裙子。衣櫃的細分(2026-11-30 本人「衣櫃並沒有分別長短褲長短袖」)、
// 推薦理由「這套是短袖配短褲」(recommend.js wornWords)都從這裡讀,兩邊才不會一個叫短袖、一個叫長袖。
// 看的是保暖度(站主的是標的,自己加的是 wishCheck guessWarmth 照品名猜的),名字和標籤寫了短袖、背心先算。
// 限制:站主「白色圓領寬版素T(GU)」保暖度標 2、名字沒寫短袖,會被算成長袖(資料問題,2026-11-29 記過,沒改)。

const textOf = (item) => `${item.name || ""} ${(item.tags || []).join(" ")}`.toLowerCase().replace(/shortsleeve/g, "short-sleeve");

/** 上衣:"vest" 背心｜"short" 短袖｜"long" 長袖｜"thick" 厚上衣(帽T、大學T、毛衣,保暖度 3 以上) */
export function topCut(item) {
  const text = textOf(item);
  const warmth = item.warmth ?? 1;
  if (/背心|tank|sleeveless|無袖/.test(text)) return "vest";
  if (/短袖|五分袖|半袖|short[- ]sleeve/.test(text)) return "short";
  return warmth >= 3 ? "thick" : warmth >= 2 ? "long" : "short";
}

/** 下身:{ short: 短的(保暖度 1,品名有短褲、短裙), skirt: 裙子 } */
export function bottomCut(item) {
  return { short: (item.warmth ?? 3) <= 1, skirt: /裙|skirt/.test(textOf(item)) };
}

/** 衣櫃細分用的那一格。背心併進短袖;裙子不分長短(件數少,分了每格一兩件) */
export function closetCut(item) {
  if (item.part === "upperbody") { const cut = topCut(item); return cut === "vest" ? "short" : cut; }
  if (item.part === "lowerbody") { const { short, skirt } = bottomCut(item); return skirt ? "skirt" : short ? "shorts" : "pants"; }
  return null;
}
export const CLOSET_CUTS = {
  upperbody: [["short", "短袖"], ["long", "長袖"], ["thick", "厚上衣"]],
  lowerbody: [["pants", "長褲"], ["shorts", "短褲"], ["skirt", "裙子"]],
};

/** 新增時名稱欄下面的常用品名(2026-11-30 本人「加入常用的命名服裝名稱,選擇會根據短褲袖列出」)。
 *  每個字都對過 guessWarmth:「帽T」「大學T」3、「毛衣」「針織衫」4、「羽絨外套」「大衣」5、「短褲」「短裙」「拖鞋」1;
 *  照形狀猜的那一組(cut)排第一行。cut 是 localWardrobe guessSleeve／guessLength 給的 "short"／"long" */
export const NAME_CHOICES = {
  upperbody: [
    { cut: "short", label: "短袖", nouns: ["短袖T恤", "短袖襯衫", "Polo衫", "背心"] },
    { cut: "long", label: "長袖", nouns: ["長袖T恤", "長袖襯衫", "帽T", "大學T", "毛衣", "針織衫"] },
  ],
  lowerbody: [
    { cut: "long", label: "長褲、長裙", nouns: ["牛仔褲", "休閒長褲", "西裝褲", "寬褲", "運動褲", "長裙"] },
    { cut: "short", label: "短褲、短裙", nouns: ["短褲", "牛仔短褲", "運動短褲", "短裙"] },
  ],
  wholebody_up: [{ cut: null, label: "", nouns: ["外套", "夾克", "西裝外套", "牛仔外套", "羽絨外套", "大衣"] }],
  shoes: [{ cut: null, label: "", nouns: ["球鞋", "帆布鞋", "皮鞋", "靴子", "拖鞋", "涼鞋"] }],
};
export function nameChoices(part, cut) {
  const groups = NAME_CHOICES[part] || [];
  return cut ? [...groups].sort((a, b) => (a.cut === cut ? -1 : b.cut === cut ? 1 : 0)) : groups;
}
