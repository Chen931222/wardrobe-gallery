// [本 fork 新增] 中文句子的標點轉全形。
/** 中文句子裡的半形 , ; : 和括號換成全形(2026-11-29 本人「改一改」:搭配頁理由跟入口頁一樣用全形)。
 *  只換旁邊至少有一個中文(或 °、」這類非 ASCII 字)的:「12:30」「1,000」「3:2」照舊。
 *  推薦引擎(recommend.js)和其他地方產生的句子仍是半形,在畫出來的那一層換,不改原文(存著的那套、帶來帶去的理由都不動) */
const NEAR_CJK = /([^\x00-\x7F])([,;:])|([,;:])(?=[^\x00-\x7F])/g;
const FULL = { ",": "，", ";": "；", ":": "：" };
// 括號成對換,裡面有中文才換:「回到上一套(還可以再退 3 步)」→（…）;「(2 件)」裡有「件」也換,「(GU)」不動
const PAREN_CJK = /\(([^()]*[^\x00-\x7F][^()]*)\)/g;
const convert = (part) => part.replace(NEAR_CJK, (match, before, mark, alone) => (before ? `${before}${FULL[mark]}` : FULL[alone])).replace(PAREN_CJK, "（$1）");
// 「」裡面是品名或使用者打的字,照原樣不動(驗收 2026-11-29:「白色羅紋中筒襪(紅字座標刺繡)」在衣櫃是半形括號,理由裡不能變另一種寫法)
export const fullWidth = (text) => (typeof text === "string"
  ? text.split(/(「[^」]*」)/).map((part, index) => (index % 2 ? part : convert(part))).join("")
  : text);
