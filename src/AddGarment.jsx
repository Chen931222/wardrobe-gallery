// [本 fork 新增] 上游 tandpfun/wardrobe 沒有此檔,整份由本 fork 撰寫。
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowClockwise, ArrowCounterClockwise, Eraser, HandTap, PaintBucket, Plus, SpinnerGap, X } from "@phosphor-icons/react";
import { cropBlob, deleteLocalItem, findUrl, garmentColors, guessPart, looksTilted, productUrlProblem, refillGaps, rotateBlob, saveLocalItem, shrinkImage, TILT_PARTS, trimTransparent } from "./localWardrobe.js";
import { PART_GROUPS, PART_ORDER, PARTS } from "./parts.js";
import { fetchBrandProduct, fetchProductPage, parseBrandLink, partFromName, partFromProduct, sameProduct, tidyProductName } from "./brandLink.js";
import { findSameStyle, findSimilar, fitChoices, kindChoices, kindLabel } from "./wishCheck.js";
import { useDialog } from "./useDialog.js";
import { ScrollRail } from "./ScrollRail.jsx";
import { abandonCutout, CENTER, fixCutout, MODEL_MB, modelReady, preloadModel, preloadsEarly, removeBg } from "./cutout.js";
import { CutoutEraser } from "./CutoutEraser.jsx";
import { CutoutPicker } from "./CutoutPicker.jsx";
import { CURRENCIES, parsePrice } from "./price.js";
import { brandInUrl, brandOf, brandSuggestions, canonicalBrand } from "./brands.js";
import { track } from "./analytics.js";
import { autoNamedKind } from "./standIns.js";
import { colorName, swapNameColor } from "./recommend.js";
import { nameChoices } from "./garmentCut.js";
import { KINDS, REST_KINDS, sortGarment } from "./garmentSort.js";
import { STAND_IN_COLORS } from "./standIns.js";
import { Recolor } from "./Recolor.jsx";
import { BATCH_MAX, BatchAdd } from "./BatchAdd.jsx";
import { InAppTip } from "./InAppTip.jsx";

// 分類清單在 src/parts.js(新增的選單照組排:衣服、鞋襪、配件、小物)

const FULL = { x: 0, y: 0, w: 1, h: 1 };

// 去背(載模型、排隊、在 Worker 裡算)在 src/cutout.js

/* 在照片上拖一個框。座標存成 0–1,和照片實際解析度無關。
   手指點下去常常會動 1–3px,舊版一動就把框重畫成一個點,按鈕變灰也不說原因(審查 F32):移動不到 8px 不算拖。 */
const DRAG_THRESHOLD = 8;
function CropBox({ src, box, onChange, hint = "" }) {
  const frameRef = useRef(null);
  const startRef = useRef(null);

  const point = (event) => {
    const rect = frameRef.current.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };

  const down = (event) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    startRef.current = { at: point(event), x: event.clientX, y: event.clientY, dragging: false };
  };
  const move = (event) => {
    const start = startRef.current;
    if (!start) return;
    if (!start.dragging) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_THRESHOLD) return;
      start.dragging = true;
    }
    const a = start.at;
    const b = point(event);
    onChange({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  };
  const up = () => { startRef.current = null; };

  return (
    <div className="crop-frame" ref={frameRef}>
      <img src={src} alt="要框選的照片" draggable="false" />
      <div
        className="crop-surface"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
      >
        {/* 框外變暗用四塊長方形鋪在照片上。舊版用框的大陰影(9999px),iPhone 上會蓋出照片、把整個視窗和
            「去背框起來的」一起蓋暗,框好了按鈕看起來還是灰的(2026-10-04 本人 iPhone 截圖) */}
        <div className="crop-dim" style={{ left: 0, top: 0, width: "100%", height: `${box.y * 100}%` }} />
        <div className="crop-dim" style={{ left: 0, top: `${(box.y + box.h) * 100}%`, width: "100%", bottom: 0 }} />
        <div className="crop-dim" style={{ left: 0, top: `${box.y * 100}%`, width: `${box.x * 100}%`, height: `${box.h * 100}%` }} />
        <div className="crop-dim" style={{ left: `${(box.x + box.w) * 100}%`, top: `${box.y * 100}%`, right: 0, height: `${box.h * 100}%` }} />
        <div
          className="crop-rect"
          style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
        />
        {/* 還沒框之前,照片中間一個虛線框寫怎麼框(2026-10-25 新訪客實測:看不出照片可以拖);一拖就不見 */}
        {hint && box.w >= 1 && box.h >= 1 && <span className="crop-hint" aria-hidden="true">{hint}</span>}
      </div>
    </div>
  );
}

/* 品牌圖庫:一格一張,載不到的(那件沒有第 N 張)自己藏起來。 */
function ImagePicker({ images, onPick }) {
  const [failed, setFailed] = useState(() => new Set());
  const [loaded, setLoaded] = useState(0);
  const allFailed = failed.size === images.length;
  // 載不到分不出是沒網路、被擋還是真的下架,不要猜「可能下架了」(審查 F60)
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return (
    <>
      <div className="pick-grid">
        {images.map((image, index) => !failed.has(index) && (
          <button key={image.thumb} type="button" className="pick-cell" onClick={() => onPick(image)} aria-label={`用第 ${index + 1} 張`}>
            <img
              src={image.thumb}
              alt=""
              loading="lazy"
              onLoad={() => setLoaded((count) => count + 1)}
              onError={() => setFailed((current) => new Set(current).add(index))}
            />
          </button>
        ))}
      </div>
      {allFailed && (
        <p className="add-field-error">
          {offline ? "現在沒有網路,商品圖載不到。有網路再試,或改用截圖。" : "這件的商品圖載不到(網址可能不對,或品牌那邊擋了)。改用截圖。"}
        </p>
      )}
      {!allFailed && loaded === 0 && <small className="add-hint">載入中…</small>}
    </>
  );
}

/* 去背套件只收 PNG、JPEG、WebP。LONGINES 的商品圖是 AVIF,整張去背直接失敗(2026-10-04 正式站實測
   「Invalid format: image/avif」);其他格式先讓瀏覽器解開、轉成 PNG。轉不了(瀏覽器也不認得)就照原樣,讓去背自己報錯 */
const CUTOUT_TYPES = /^image\/(png|jpeg|webp)$/;
async function toCutoutFormat(file) {
  if (CUTOUT_TYPES.test(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? new File([blob], "photo.png", { type: "image/png" }) : file;
  } catch {
    return file;
  }
}

/** 價錢欄:數字＋幣別。抓得到的已經填好;手動填的預設新台幣。也給單品頁用 */
export function PriceField({ value, currency, onChange, hint = "選填", id = "price" }) {
  return (
    <div className="add-field price-field">
      <label htmlFor={`${id}-amount`}>價錢</label>
      <div className="price-row">
        <select aria-label="幣別" value={currency || "TWD"} onChange={(event) => onChange(value, event.target.value)}>
          {CURRENCIES.map(([code, symbol]) => <option key={code} value={code}>{symbol}</option>)}
        </select>
        <input
          id={`${id}-amount`}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={value ?? ""}
          onChange={(event) => onChange(event.target.value, currency || "TWD")}
          placeholder="例:1290"
        />
      </div>
      {hint && <small className="add-hint">{hint}</small>}
    </div>
  );
}

/** 長邊超過 max 就等比縮小(PNG);沒超過原樣回傳。 */
async function limitSide(blob, max) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  if (scale >= 1) { bitmap.close?.(); return blob; }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return (await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))) || blob;
}

/** 一次加好幾件(BatchAdd.jsx)用:整張去背 → 補洞補實 → 補條紋縫 → 去掉透明邊、縮小 → 抓顏色。
 *  跟單張流程「整張去背」同一條,只是不框、不點、不讓人看預覽。onProgress 照 removeBg */
export async function cutoutWhole(file, onProgress) {
  const input = await limitSide(await toCutoutFormat(file), 1600);
  const raw = await removeBg(input, onProgress);
  const clean = await refillGaps(input, await fixCutout(input, raw, { part: "", strong: false }));
  const blob = await shrinkImage((await trimTransparent(clean)).blob);
  return { blob, ...(await garmentColors(blob)) };
}

/* 去背失敗講真正的原因。舊版一律「可能是照片太大或網路斷線」,真機上壞了也看不出是哪一個
   (2026-10-05 本人 iPhone 4G 兩格訊號、框皮帶去背失敗)。最後附上原始錯誤,截圖回報才查得到 */
export function cutoutErrorText(cause) {
  const raw = `${cause?.name || ""} ${cause?.message || cause || ""}`.trim();
  // 記憶體先判:WASM 記憶體不夠時錯誤長得像「Aborted(OOM)」,不能被下面的 abort 當成斷線
  if (/memory|oom|allocation|rangeerror|out of bounds|aborted\(/i.test(raw)) {
    return `這張圖對手機來說太大,記憶體不夠。框小一點、或關掉其他分頁再試。(${raw.slice(0, 80)})`;
  }
  if (/load failed|failed to fetch|networkerror|network|fetch|timeout|aborterror/i.test(raw)) {
    return `去背模型沒下載完(約 ${MODEL_MB}MB,手機訊號弱時常斷掉)。連上 Wi-Fi 再按一次。(${raw.slice(0, 80)})`;
  }
  return `去背失敗,再按一次試試;還是不行就換一張。(${raw.slice(0, 80) || "沒有錯誤訊息"})`;
}

const PAD = 0.1;
// 店裡比一下的快速分類:店裡最常比的五類,其他的收在「其他…」
const STORE_PARTS = ["upperbody", "wholebody_up", "lowerbody", "shoes", "bag"];
/** 店裡比一下的品名:打的字 + 點的版型、款式(例「UNIQLO 寬版T恤」),拿去比對,存的話也存成這個名字 */
/* 名稱沒填時的名字(2026-11-27 本人「名稱…一開始就辨識上去」):去背抓到的顏色＋分類(選了用選的,沒選用形狀猜的),
   「灰色上衣」「黑色褲子」。不上傳照片、不另外下載模型;品牌從照片認不出來,只有貼連結才有。
   「下身」當名字不像話,叫褲子(站主 104 件的下身大多是褲子;裙子猜錯了自己改) */
const NAME_NOUN = { lowerbody: "褲子", bag: "包", accessories_up: "配件", carry: "小物" };
/* cut:看照片認的長短、厚薄(garmentSort.js,2026-12-23;以前照輪廓猜,只分得出長短)。上衣寫成「灰色長袖上衣」,下身寫成「黑色短褲」,
   外套寫成「黑色厚外套」。推薦看品名分冷熱 */
const CUT_NOUN = {};
for (const { part, cut, noun } of Object.values(KINDS)) if (cut) (CUT_NOUN[part] ||= {})[cut] = noun;
export const autoName = (color, part, cut = null, noun = null) => (part ? `${colorName(color) || ""}${noun || CUT_NOUN[part]?.[cut] || NAME_NOUN[part] || PARTS[part]?.singular || ""}` : "");

// 品名已經講了長短(或厚薄)的字:有這些就照名字,不照形狀(garmentCut.js、wishCheck guessWarmth 認的字)
const NAME_SAYS_CUT = {
  upperbody: /短袖|五分袖|半袖|七分袖|長袖|背心|無袖|毛衣|針織|毛絨|刷毛|法蘭絨|開襟(?!領)|帽T|連帽|衛衣|大學T|厚上衣|short[- ]?sleeve|long[- ]?sleeve|tank|sleeveless/i,
  lowerbody: /短褲|短裙|長褲|長裙|\bshorts\b/i,
  wholebody_up: /薄外套|防風|風衣|罩衫|襯衫|牛仔|西裝|針織|開襟|連帽|帽T|羽絨|大衣|皮衣|騎士|羊毛|厚外套|鋪棉|毛呢|雪衣/,
  dress: /短袖|無袖|細肩|長袖|針織|毛衣|刷毛|厚/,
};
const CUT_PARTS = Object.keys(NAME_SAYS_CUT);
const CUT_TOPIC = { upperbody: "袖長", lowerbody: "褲長", wholebody_up: "厚薄", dress: "袖長" };
const storeName = (draft) => [draft.name.trim(), `${draft.fit || ""}${draft.kind || ""}`].filter(Boolean).join(" ");

/** 框往外多留 10% 再去背:框得太貼,模型看不到背景,中間色的條紋會被去成半透明、旁邊留一條陰影(審查 F19)。去背完再裁回原本的框。 */
function expandBox(region) {
  const x = Math.max(0, region.x - region.w * PAD);
  const y = Math.max(0, region.y - region.h * PAD);
  const right = Math.min(1, region.x + region.w * (1 + PAD));
  const bottom = Math.min(1, region.y + region.h * (1 + PAD));
  return { x, y, w: right - x, h: bottom - y };
}

/**
 * @param onAdded 存好之後叫,帶兩個參數:這件是不是存進「想買的」、存成什麼名字
 * @param existing 這個衣櫃已經有的(含想買的),存檔前拿來比對有沒有重複;站主是全部,訪客只有自己加的
 * @param openRequest 大於 0 就打開新增(空衣櫃、推薦失敗的「加入第一件衣服」按鈕用);打開後叫 onOpenHandled 讓呼叫端歸零,
 *        不然切到入口再回來、這個元件重新掛上時又會自己打開
 */
/**
 * 新增衣物;也能換掉一件衣服的圖(2026-10-06 本人要的)。
 * @param replaceRequest { item, n }:n 每次換新就打開「換圖」;流程一樣(照片/商品圖 → 框 → 去背),最後只把圖換上去
 * @param onReplaced (item, blob) 換好的那張
 * @param hideButton 不畫自己的「新增」鈕(換圖專用的那一份)
 */
/**
 * 在店裡比一下(2026-10-10 本人:「在現場挑衣服的時候開啟網站然後掃描,就可以跟家裡的衣櫃比對」):
 * 拍一張 → 框 → 去背(拿去背後的顏色)→ 點分類 → 家裡像的幾件、買了能配哪幾套,跟想買的單品頁「值不值得買」同一套算法。
 * 不存也行,按「不用了」什麼都不留。結果卡由 App 用 renderCheck(試算的這件, 已經有的) 畫(WishCheck 在 App 裡)。
 * 限制:店裡燈光偏黃,抓到的顏色會跟家裡拍的有落差,「同色」可能漏抓;分類照片認不出來,要人點。
 */
export function AddGarment({ onAdded, existing = [], openRequest = 0, onOpenHandled = null, replaceRequest = null, onReplaced = null, hideButton = false, onAddOne = null, renderCheck = null, onQuickStart = null, onBatchAdded = null }) {
  const inputRef = useRef(null);
  const multiRef = useRef(null);           // 新增一件「拍照或選照片」:可以一次選好幾張(2026-11-02),選 2 張以上走 BatchAdd
  const [batch, setBatch] = useState(null);   // { files }:一次加好幾件進行中
  const batchRef = useRef(false);
  batchRef.current = Boolean(batch);
  const [batchNote, setBatchNote] = useState("");
  const retakeRef = useRef(false);   // 這次選照片是「重拍一張」:填好的留著
  const cameraRef = useRef(null);          // 店裡比一下:直接開相機的那一個
  const [store, setStore] = useState(false);
  const dialogRef = useRef(null);
  const [stage, setStage] = useState("idle"); // idle | source | store | pick | crop | working | review
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [source, setSource] = useState(null); // { file, url }
  const [box, setBox] = useState(FULL);
  const [draft, setDraft] = useState(null);
  const [linkText, setLinkText] = useState("");
  const [link, setLink] = useState(null); // parseBrandLink 的結果,貼了連結才有
  const [replacing, setReplacing] = useState(null);   // 換圖模式:要換掉圖的那件
  const runRef = useRef(0);                // 每次下載商品圖、去背都換一號;取消或逾時就換號,晚回來的結果丟掉
  const watchdogRef = useRef(null);
  const cutRef = useRef(null);             // 這次去背的原料(送去背的照片、模型給的結果、框):按「補滿」時不用重算模型
  const [refilling, setRefilling] = useState(false);
  const partRef = useRef("");              // 去背好那一刻選的分類(眼鏡不自動補實,見 cutoutFix.js)
  partRef.current = draft?.part || "";
  // 衣櫃還空著(一件已經有的都沒有;想買的、垃圾桶裡的不算):貼連結預設「已經有了」(2026-10-23 本人定)。
  // 入口叫新手「網購過的貼連結」,舊預設是「想買」,想買的不算衣櫃、不會配第一套,照著做就卡住
  const closetEmpty = !existing.some((item) => !item.wishlist && !item.trashedAt);

  /* 返回手勢(iPhone 從左緣側滑):舊版會直接離開網站,剛去背好的結果全丟(審查 F34)。
     打開新增時押一筆歷史,返回就只關掉新增;已經去背好的先問一聲。用 UI 關掉時自己把那一筆吃掉。 */
  const historyRef = useRef(false);
  const pushHistory = () => {
    if (historyRef.current) return;
    try { window.history.pushState({ addGarment: true }, ""); historyRef.current = true; } catch { /* 不支援就算了 */ }
  };

  const clear = () => {
    runRef.current += 1;
    clearTimeout(watchdogRef.current);
    cutRef.current = null;
    turnRef.current = { base: null, angle: 0, shown: null };
    recolorRef.current = { source: null, shown: null };
    setRecoloring((current) => { if (current) URL.revokeObjectURL(current.url); return null; });
    if (draft?.preview) URL.revokeObjectURL(draft.preview);
    if (source?.url) URL.revokeObjectURL(source.url);
    setDraft(null);
    setSource(null);
    setBox(FULL);
    setStage("idle");
    setStatus("");
    setLinkText("");
    setLink(null);
    setReplacing(null);
    setStore(false);
    setErasing(false);   // 擦到一半關掉:下一件去背好不能直接跳進擦除(驗收抓到)
    setPicking(false);
    retakeRef.current = false;
  };
  const reset = () => {
    clear();
    if (historyRef.current) { historyRef.current = false; window.history.back(); }
  };
  const clearRef = useRef(clear);
  clearRef.current = clear;
  const stageRef = useRef(stage);
  stageRef.current = stage;
  useEffect(() => {
    const onPop = () => {
      if (!historyRef.current) return;   // 自己 history.back() 吃掉的那一筆,或新增沒開著
      historyRef.current = false;
      // 一次加好幾件開著(新增視窗已收掉、stage 是 idle):返回手勢不離開網站,把那筆押回去,要停請按「停下來」(驗收抓到:第二次側滑直接離站)
      if (batchRef.current) { pushHistory(); return; }
      if (stageRef.current === "idle") return;
      if (stageRef.current === "review" && !window.confirm("要放棄剛去背好的這件嗎?")) { pushHistory(); return; }
      clearRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      clearTimeout(watchdogRef.current);
    };
  }, []);

  const open = () => {
    setError("");
    setStore(false);
    setStage("source");
    pushHistory();
    preloadModel();
  };
  const openStore = () => {
    setError("");
    setStore(true);
    setStage("store");
    pushHistory();
    preloadModel();   // 開這一頁就先下載模型(省流量、2G 除外):等拍完、框好,通常已經下載好了
    track("店裡比一下");
  };
  useEffect(() => {
    if (!openRequest) return;
    open();
    onOpenHandled?.();
  }, [openRequest]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!replaceRequest?.item) return;
    setReplacing(replaceRequest.item);
    open();
  }, [replaceRequest?.n]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Esc、✕、取消、返回手勢:去背好的那一步先問(焦點一進來就在 ✕ 上,按一下 Enter 不該把算了半分鐘的結果丟掉),其他直接關
  const requestClose = () => {
    if (store) { reset(); return; }   // 店裡比一下是試算,關掉不用問
    if (stage === "review" && !window.confirm(replacing ? "不換這張圖了?" : draft?.blob ? "要放棄剛去背好的這件嗎?" : "要放棄這件嗎?填好的不會留著。")) return;
    reset();
  };
  // 處理中按取消:回到上一步,照片和框都留著(審查 F4)。模型那邊停不下來,晚回來的結果丟掉
  const cancelWork = () => {
    runRef.current += 1;
    clearTimeout(watchdogRef.current);
    setStatus("");
    setStage(source ? "crop" : link?.images.length ? "pick" : "source");
  };
  const showing = stage !== "idle";
  // 換色面板開著(畫在這個對話框裡面)時按 Esc 只關換色,不問要不要放棄這件(驗收 2026-11-30)
  const [recoloring, setRecoloring] = useState(null);   // { url, source, item }:換色面板開著
  const dropRecolor = () => setRecoloring((current) => { if (current) URL.revokeObjectURL(current.url); return null; });
  useDialog(dialogRef, recoloring ? dropRecolor : stage === "working" ? cancelWork : requestClose, { active: showing, watch: stage });

  const linkProblem = productUrlProblem(linkText);
  const parsedLink = linkText.trim() && !linkProblem ? parseBrandLink(linkText) : null;

  // 其他品牌:貼上就在背景讀商品頁(停 350ms 等貼完),讀到圖就跟 GU 一樣挑圖;擋機器人、讀不到就照舊用截圖
  const pageUrl = parsedLink?.page ? parsedLink.url : null;
  const [pageInfo, setPageInfo] = useState(null);   // { url, status: loading|ok|blocked|gone|empty, name, brand, images, error }
  useEffect(() => {
    if (!pageUrl) return undefined;
    setPageInfo({ url: pageUrl, status: "loading", images: [] });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchProductPage(pageUrl, controller.signal).then((data) => {
        const status = data.images.length ? "ok" : data.blocked ? "blocked" : data.gone ? "gone" : "empty";
        setPageInfo({ url: pageUrl, status, name: data.name || "", brand: data.brand || "", images: data.images, price: data.price || null, error: data.error || "" });
      }).catch(() => { /* 換了網址,這次的不要了 */ });
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [pageUrl]);
  const page = pageUrl && pageInfo?.url === pageUrl ? pageInfo : null;
  const pageLoading = Boolean(pageUrl) && (!page || page.status === "loading");
  const effectiveLink = (() => {
    if (!parsedLink?.page || !page || page.status === "loading") return parsedLink;
    // 品牌:商品頁寫的優先,統一寫法(adidas → Adidas);沒寫就用網域猜的。舊版直接塞網域「beams.co.jp」
    const brand = canonicalBrand(page.brand) || parsedLink.brand || "";
    // 品名:分享文字裡的優先;商品頁讀到的補上品牌(品名裡已經有就不重複)
    const name = tidyProductName(parsedLink.name || page.name || "");   // 品牌在品牌欄,不再接在品名後面(2026-11-30)
    // 品名猜不出分類就看網址(LONGINES 的品名沒有「錶」,網址是 /p/watch-longines-…)
    const slug = decodeURIComponent(new URL(parsedLink.url).pathname).replace(/[-_/.]+/g, " ");
    return { ...parsedLink, brand, name, images: page.images, part: partFromName(name) || partFromName(slug) || null, price: page.price || null };
  })();
  // 貼上連結的那一步就講加過了沒(審查 F31):舊版要等去背完才說,白等一輪
  const linkDupe = useMemo(
    () => (parsedLink?.url && !parsedLink.notProduct ? existing.find((item) => item.sourceUrl && sameProduct(item.sourceUrl, parsedLink.url)) : null),
    [parsedLink?.url, parsedLink?.notProduct, existing],   // eslint-disable-line react-hooks/exhaustive-deps
  );

  const applyLink = () => {
    const chosen = effectiveLink;
    setLink(chosen);
    // GU、UNIQLO:品名在背景問,挑圖、去背照常進行;回來時如果名稱還空著才填,不蓋掉手打的
    if (chosen?.lookup) {
      fetchBrandProduct(chosen.lookup).then((product) => {
        if (!product) return;
        const name = tidyProductName(product.name);   // 品牌在品牌欄(chosen.brand),不再接在品名後面(2026-11-30)
        const part = partFromProduct(product.name, product.categories);
        setLink((current) => (current?.url === chosen.url ? { ...current, name, part, price: product.price || current.price || null } : current));
        setDraft((current) => {
          if (!current || current.sourceUrl !== chosen.url) return current;
          const next = { ...current };
          if (!current.name) { next.name = name; next.part = current.part || part || ""; }
          // 價錢晚一點才回來:欄位還空著才填,不蓋掉手打的
          if (!current.price && product.price) { next.price = String(product.price.amount); next.priceCurrency = product.price.currency || "TWD"; }
          return next;
        });
      });
    }
    if (chosen?.images.length) setStage("pick");
    else inputRef.current?.click();
  };

  /* 下載品牌的大圖再進框選;大圖失敗就退回挑圖時看到的那張。 */
  const pickBrandImage = async (image) => {
    const run = ++runRef.current;
    setStage("working");
    setError("");
    setStatus("下載商品圖…");
    try {
      let response = await fetch(image.full);
      if (!response.ok) response = await fetch(image.thumb);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      if (run !== runRef.current) return;
      pick(new File([blob], "brand.jpg", { type: blob.type || "image/jpeg" }), { fromBrand: true });
    } catch (cause) {
      if (run !== runRef.current) return;
      console.error(cause);
      setError(navigator.onLine === false ? "現在沒有網路,商品圖下載不了。" : "商品圖下載失敗。換一張,或改用截圖。");
      setStage("pick");
    }
  };

  /* keepDraft:「重拍一張」(2026-10-22)換的是同一件,已經填的名稱、分類留著;預覽網址交給 cutout 收。
     fromBrand:商品圖,不是自己拍的,不用提醒拉平皺摺 */
  const pick = async (file, { keepDraft = false, fromBrand = false } = {}) => {
    if (!file) return;
    setError("");
    const usable = await toCutoutFormat(file);
    if (keepDraft) setDraft((current) => current && { ...current, pending: false });
    else setDraft((current) => { if (current?.preview) URL.revokeObjectURL(current.preview); return null; });
    setSource({ file: usable, url: URL.createObjectURL(usable), fromBrand });
    setBox(FULL);
    setStage("crop");
    preloadModel();
  };

  /* 去背:先把表單打開,去背在背景算(2026-10-05)。第一次要下載約 44MB 的模型,4G 上要等好一陣子,
     舊版這段只有一個轉圈,等完才開始填名稱、分類;現在等的同時就能填,去背好了預覽換成去背圖、存檔鈕才亮。
     失敗了表單和填好的字都留著,可以「再試一次」或回去重新框。 */
  const cutout = async (region) => {
    const run = ++runRef.current;
    const alive = () => run === runRef.current;
    setError("");
    setStatus("讀取照片…");
    const fail = (message) => {
      clearTimeout(watchdogRef.current);
      setError(message);
      setStatus("");
      setDraft((current) => current && { ...current, pending: false });
    };
    // 看門狗只管下載:60 秒沒有任何下載進度就停(舊版卡住時永遠停在「讀取照片…」,Esc、點外面都沒用)。
    // 開始算之後不計時:iPad gen 7 光推論就可能超過 45 秒,要停就按取消
    const arm = () => {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = setTimeout(() => {
        if (!alive()) return;
        runRef.current += 1;
        abandonCutout();   // 卡住的那次整個停掉,「再試一次」才會馬上重來,不用等它自己逾時
        fail("去背模型下載停住了。檢查網路後按「再試一次」。");
      }, 60000);
    };
    try {
      const outer = region === FULL ? FULL : expandBox(region);
      // 送去背前先縮到長邊 1600:模型本來就只看 1024,iPhone 的整張截圖(1179×2556)原尺寸丟進去只是吃記憶體
      const input = await limitSide(outer === FULL ? source.file : await cropBlob(source.file, outer), 1600);
      if (!alive()) return;
      // 表單先開,預覽先放框起來的照片。「再試一次」「重新框」回來的,已經填的留著
      setDraft((current) => {
        if (current?.preview) URL.revokeObjectURL(current.preview);
        const kept = current?.region ? current : null;
        return {
          id: kept?.id || `local-${Date.now()}`,
          region,
          pending: true,
          blob: null,
          preview: URL.createObjectURL(input),
          name: kept ? kept.name : link?.name || "",
          // 長寬比猜分類一直猜錯(短褲→鞋、外套→下身),沒有品名可以看就留空讓人選
          part: kept ? kept.part : link?.part || partFromName(link?.name) || "",
          color: null,
          secondaryColor: null,
          // 貼了商品連結才預設「還沒買」;從相簿選的多半是自己已經有的。衣櫃還空著時例外,貼連結也當已經有了(見 closetEmpty)
          wishlist: kept ? kept.wishlist : store || (Boolean(link?.url) && !closetEmpty),
          dream: kept ? Boolean(kept.dream) : false,   // 夢想區(2026-10-08):還沒買的另一層,很想要、還沒打算買
          sourceUrl: kept ? kept.sourceUrl : link?.url || "",
          // 價錢:商品頁或 GU、UNIQLO 讀得到就先填好,讀不到留空讓人填
          price: kept ? kept.price : link?.price?.amount ? String(link.price.amount) : "",
          // 品牌:商品連結讀得到就先填(GU、UNIQLO、其他品牌的商品頁)
          brand: kept ? kept.brand : link?.brand || "",
          priceCurrency: kept ? kept.priceCurrency : link?.price?.currency || "TWD",
        };
      });
      setStage("review");
      setStatus("準備去背…");
      arm();
      const raw = await removeBg(input, (text, downloading) => {
        if (!alive()) return;
        setStatus(text);
        if (downloading) arm(); else clearTimeout(watchdogRef.current);
      });
      if (!alive()) return;
      clearTimeout(watchdogRef.current);
      setStatus("修邊…");
      cutRef.current = { input, raw, outer, region, strokes: [CENTER] };   // 去背點的是框的正中央(cutout.js),點一下修從這一點接著加
      const { blob, color, secondaryColor } = await finishCutout(cutRef.current, false);
      if (!alive()) return;
      setDraft((current) => {
        if (!current) return current;
        if (current.preview) URL.revokeObjectURL(current.preview);
        return { ...current, blob, preview: URL.createObjectURL(blob), color, secondaryColor, pending: false, filled: false };
      });
      setStatus("");
    } catch (cause) {
      if (!alive()) return;
      console.error(cause);
      fail(cutoutErrorText(cause));
      if (stageRef.current !== "review") setStage("crop");
    }
  };
  /* 模型給的結果 → 補洞補實(白衣服白底被吃掉的,cutoutFix.js)→ 補條紋縫 → 裁回原本的框 → 去掉透明邊、縮小 → 抓顏色。
     strong = 按了「補滿」:更白的衣服模型連一大塊都很有把握地判成背景,自動補不了,交給人看預覽決定 */
  const finishCutout = async ({ input, raw, outer, region }, strong) => {
    let clean = await refillGaps(input, await fixCutout(input, raw, { part: partRef.current, strong }));
    if (outer !== FULL) {
      clean = await cropBlob(clean, {
        x: (region.x - outer.x) / outer.w, y: (region.y - outer.y) / outer.h,
        w: region.w / outer.w, h: region.h / outer.h,
      });
    }
    const blob = await shrinkImage((await trimTransparent(clean)).blob);
    return { blob, ...(await garmentColors(blob)) };
  };
  // 「補滿」和「還原」:同一份模型結果重做後半段
  const toggleFill = async () => {
    const saved = cutRef.current;
    if (!saved || !draft?.blob || refilling) return;
    const run = runRef.current;
    const strong = !draft.filled;
    setRefilling(true);
    setError("");
    try {
      const { blob: fresh, color, secondaryColor } = await finishCutout(saved, strong);
      const blob = await keepTurn(fresh, draft.blob);
      if (run !== runRef.current) return;
      setDraft((current) => {
        if (!current) return current;
        if (current.preview) URL.revokeObjectURL(current.preview);
        return { ...current, blob, preview: URL.createObjectURL(blob), color, secondaryColor, filled: strong };
      });
    } catch (cause) {
      console.error(cause);
      if (run === runRef.current) setError(`補滿沒有成功:${cause?.message || cause}`);
    } finally {
      setRefilling(false);
    }
  };
  // 「補滿」只給淺色的(2026-10-25 新訪客實測:深咖啡裙也跳「白色衣服被去掉一塊?補滿」)。看去背後抓到的主色、副色,
  // 亮度 150 以上才出現(170 太緊:暗光拍的白襯衫被吃掉一塊後只剩 178–181,驗收);已經補過的照樣留著,才按得到「還原」
  const isLight = (hex) => { if (!hex) return false; const n = parseInt(hex.slice(1), 16); return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) >= 150; };
  const fillToggle = () => draft?.blob && cutRef.current && (draft.filled || isLight(draft.color) || isLight(draft.secondaryColor)) && (
    <div className="add-fill">
      <button type="button" className="add-fill-button" onClick={toggleFill} disabled={refilling} aria-pressed={Boolean(draft.filled)}>
        {refilling ? "補滿中…" : draft.filled ? "還原成原本的去背" : "白色衣服被去掉一塊?補滿"}
      </button>
      <small className="add-hint">
        {draft.filled ? "包包背帶、手把圈起來的空隙也一起補上了;不對就還原。" : "衣服跟背景都很白時用。包包背帶圈起來的空隙也會被補上,看預覽決定。"}
      </small>
    </div>
  );

  /* 轉照片(2026-11-30 本人「可以加入反轉照片的功能」,附橫放的褲子截圖:以前只能重拍)。
     每次都從沒轉過的那張(base)轉,轉幾次都只重取樣一次。「補滿」「點一下修」是拿模型那份重做,做完照轉過的角度再轉一次(keepTurn);
     擦掉是在轉過的圖上擦,擦完那張就是新的 base。shown 對不上(別的路徑換了圖)就從現在這張重新算。
     放歪了(tilt)時一次轉到直立:左右各轉多少度照主軸算(localWardrobe tiltFromMask turn);沒歪就是 90 度 */
  const turnRef = useRef({ base: null, angle: 0, shown: null });
  const keepTurn = async (fresh, shownNow) => {
    const turn = turnRef.current;
    if (!turn.angle || turn.shown !== shownNow) { turnRef.current = { base: fresh, angle: 0, shown: fresh }; return fresh; }
    const blob = await rotateBlob(fresh, turn.angle);
    turnRef.current = { base: fresh, angle: turn.angle, shown: blob };
    return blob;
  };
  // delta:轉幾度(正的順時針)。"straight" = 放歪了按「轉直」:往右、往左轉到直立兩個都試,
  // 挑褲管朝下的那個(驗收 2026-11-30:橫放的長褲只照角度往右轉,褲管朝上,形狀猜成「短袖上衣」,名字跟常用名稱全錯)。
  // 兩個都不像下身(上衣、外套)就往右;選了上衣、外套也往右,不挑褲子的方向
  const rotate = async (delta) => {
    const now = draft?.blob;
    if (!now || refilling) return;
    const run = runRef.current;
    const turn = turnRef.current.shown === now ? turnRef.current : { base: now, angle: 0, shown: now };
    setRefilling(true);
    setError("");
    try {
      let angle, blob;
      if (delta === "straight" && tilt?.turn) {
        const tries = [];
        for (const step of [tilt.turn.right, tilt.turn.left]) {
          const out = await rotateBlob(turn.base, turn.angle + step);
          let part = null, bitmap = null;
          try { bitmap = await createImageBitmap(out); part = guessPart(bitmap); } catch { /* 讀不到就不挑 */ } finally { bitmap?.close?.(); }
          tries.push({ angle: turn.angle + step, blob: out, part });
        }
        const legsDown = tries.filter((option) => option.part === "lowerbody");
        const pick = legsDown.length === 1 && (!draft.part || draft.part === "lowerbody") ? legsDown[0] : tries[0];
        ({ angle, blob } = pick);
      } else {
        angle = turn.angle + (Number(delta) || 0);
        blob = await rotateBlob(turn.base, angle);
      }
      if (run !== runRef.current) return;
      turnRef.current = { base: turn.base, angle, shown: blob };
      setDraft((current) => {
        if (!current) return current;
        if (current.preview) URL.revokeObjectURL(current.preview);
        return { ...current, blob, preview: URL.createObjectURL(blob) };
      });
    } catch (cause) {
      console.error(cause);
      if (run === runRef.current) setError(`沒有轉成功:${cause?.message || cause}`);
    } finally {
      setRefilling(false);
    }
  };
  const rotateButtons = () => draft?.blob && !draft.pending && (
    <div className="add-fill add-rotate">
      <div className="add-rotate-buttons">
        {tilt?.turn && (
          <button type="button" className="add-fill-button add-straighten" onClick={() => rotate("straight")} disabled={refilling}>
            轉直
          </button>
        )}
        <button type="button" className="add-fill-button" onClick={() => rotate(-90)} disabled={refilling}>
          <ArrowCounterClockwise size={15} aria-hidden="true" /> 向左轉
        </button>
        <button type="button" className="add-fill-button" onClick={() => rotate(90)} disabled={refilling}>
          <ArrowClockwise size={15} aria-hidden="true" /> 向右轉
        </button>
      </div>
      <small className="add-hint">{tilt?.turn ? "放歪了按「轉直」。" : ""}領口、褲頭朝上；上下反了，同一邊再按兩下。</small>
    </div>
  );

  /* 點一下修正(2026-10-27,換成 MagicTouch 之後):漏掉的加進來、多的拿掉(CutoutPicker.jsx)。
     改的是模型那份結果(cutRef 的 raw),所以改完照樣走補洞、裁框、抓顏色,「補滿」也還能按。擦過的圖不是模型那份了,不給點選 */
  const [picking, setPicking] = useState(false);
  const applyPick = async (raw, strokes) => {
    const saved = cutRef.current;
    const run = runRef.current;
    setPicking(false);
    if (!saved) return;
    // 後半段(補洞、裁框、抓顏色)算完之前,補滿、擦掉、存都先鎖住:不然後寫回來的會蓋掉前一個(審查抓到)
    setRefilling(true);
    setError("");
    try {
      const next = { ...saved, raw, strokes };
      const { blob: fresh, color, secondaryColor } = await finishCutout(next, false);
      const blob = await keepTurn(fresh, draft.blob);
      if (run !== runRef.current) return;
      cutRef.current = next;   // 成功了才換;失敗的話照舊是上一份
      setDraft((current) => {
        if (!current) return current;
        if (current.preview) URL.revokeObjectURL(current.preview);
        return { ...current, blob, preview: URL.createObjectURL(blob), color, secondaryColor, filled: false };
      });
    } catch (cause) {
      console.error(cause);
      if (run === runRef.current) setError(`沒有改成功:${cause?.message || cause}`);
    } finally {
      setRefilling(false);
    }
  };
  const pickButton = () => draft?.blob && !draft.pending && cutRef.current && (
    <div className="add-fill add-erase">
      <button type="button" className="add-fill-button" onClick={() => { setError(""); setPicking(true); }} disabled={refilling}>
        <HandTap size={15} aria-hidden="true" /> 少了一塊、多了一塊?點一下修
      </button>
      <small className="add-hint">成雙的鞋只留下一隻、床單沙發被留下來的時候用。</small>
    </div>
  );

  /* 換色(2026-11-30 本人附 UNIQLO 商品頁截圖:「網站本身只有這個顏色,但是我想改色」)。衣櫃裡每件本來就能換色(單品頁圖上的「換色」,
     Recolor.jsx,2026-10-30),這裡是存之前就換:商品圖只有官方那個顏色,自己買的是另一色。
     換色是照這張圖重畫:連換幾次都從第一次換之前那張換(recolorRef.source),深色換回淺色明暗才不會糊掉。
     換過色就不是模型那份了,「補滿」「點一下修」會把顏色蓋回去,所以收掉(cutRef 清掉,同擦掉);要修先修再換。
     品名是常用名稱點出來的(「卡其色短袖T恤」)就跟著換顏色字;自己打的不動。色碼換成點的那個,副色清掉 */
  const recolorRef = useRef({ source: null, shown: null });
  const openRecolor = () => {
    if (!draft?.blob || refilling) return;
    const source = recolorRef.current.shown === draft.blob ? recolorRef.current.source : draft.blob;
    const url = URL.createObjectURL(source);
    setError("");
    setRecoloring({ url, source, item: { image: url, name: draft.name.trim() || nameFor(draft, seen) || "這件", color: draft.color } });
  };
  const closeRecolor = () => {
    setRecoloring((current) => { if (current) URL.revokeObjectURL(current.url); return null; });
  };
  const applyRecolor = async (blob, hex, colorKey) => {
    const source = recoloring?.source;
    recolorRef.current = { source, shown: blob };
    cutRef.current = null;
    setDraft((current) => {
      if (!current) return current;
      if (current.preview) URL.revokeObjectURL(current.preview);
      // 品名寫了顏色就跟著換(常用名稱點的、自己打的、商品頁帶來的都一樣,2026-11-30);色票用色票的字(「酒紅」),自選用 colorName
      const name = current.name.trim() ? swapNameColor(current.name, colorKey ? STAND_IN_COLORS[colorKey].label : colorName(hex)) : current.name;
      // 名字是點常用名稱來的:顏色字換了還是算點的那一行(不然換色後被退回「照形狀猜」,驗收)
      const chip = current.chip && current.chip.value === current.name ? { ...current.chip, value: name } : current.chip;
      return { ...current, blob, preview: URL.createObjectURL(blob), color: hex, secondaryColor: null, filled: false, name, chip };
    });
    closeRecolor();
  };
  const recolorButton = () => draft?.blob && !draft.pending && (
    <div className="add-fill add-erase">
      <button type="button" className="add-fill-button" onClick={openRecolor} disabled={refilling}>
        <PaintBucket size={15} aria-hidden="true" /> 不是這個顏色？換色
      </button>
      <small className="add-hint">商品圖只有一個顏色、你買的是另一色時用。{cutRef.current ? "換過色就不能「補滿」「點一下修」，要修先修。" : ""}</small>
    </div>
  );

  /* 擦掉多餘的(2026-10-25 新訪客實測:自己拍的衣服去背後衣架、床單還在,以前只能重拍)。
     在 CutoutEraser 用手指塗掉,塗到的變透明;回來重裁透明邊、重抓顏色(床單擦掉,副色才不會是床單的白)。
     擦過的圖不是模型那份了:「補滿」是拿模型的結果重做後半段,會把擦掉的補回來,所以擦過就收掉補滿(cutRef 清掉) */
  const [erasing, setErasing] = useState(false);
  const applyErase = async (erased) => {
    const run = runRef.current;
    try {
      const blob = await shrinkImage((await trimTransparent(erased)).blob);
      const colors = await garmentColors(blob);
      if (run !== runRef.current) return;
      cutRef.current = null;
      setDraft((current) => {
        if (!current) return current;
        if (current.preview) URL.revokeObjectURL(current.preview);
        return { ...current, blob, preview: URL.createObjectURL(blob), ...colors, filled: false };
      });
    } catch (cause) {
      console.error(cause);
      if (run === runRef.current) setError(`沒有擦成功:${cause?.message || cause}`);
    } finally {
      setErasing(false);
    }
  };
  const eraseButton = () => draft?.blob && !draft.pending && (
    <div className="add-fill add-erase">
      <button type="button" className="add-fill-button" onClick={() => { setError(""); setErasing(true); }} disabled={refilling}>
        <Eraser size={15} aria-hidden="true" /> 還留著衣架、床單或手?擦掉
      </button>
      <small className="add-hint">用手指塗過去,塗到的地方會變透明。{fillToggle() ? "要「補滿」先補,擦過就不能補了。" : ""}</small>
    </div>
  );

  // 失敗後:同一個框再算一次(填好的字留著),或回去重新框
  const retryCutout = () => { if (draft?.region) cutout(draft.region); };
  const backToCrop = () => {
    runRef.current += 1;
    clearTimeout(watchdogRef.current);
    cutRef.current = null;
    setError("");
    setStatus("");
    setDraft((current) => current && { ...current, pending: false });
    setStage("crop");
  };

  /* 皺摺提醒(2026-10-22,本人看示範衣櫃截圖:皺的衣服去背後還是皺,掛上人台很難看)。
     不做偵測:瀏覽器裡沒有皺摺模型,土法會把針織紋路、印花當成皺,誤判一次就把人擋在最煩的那一步。
     只在自己拍的照片上提醒;商品圖、商品頁截圖、店裡比一下不提 */
  const ownPhoto = !store && !source?.fromBrand && !link?.url;
  const brandPick = !store && Boolean(source?.fromBrand);   // 從商品頁挑的商品圖(不是截圖、不是自己拍的)
  const retake = () => { retakeRef.current = true; inputRef.current?.click(); };

  // 照片放歪了(2026-11-02 本人):去背好就看一次,上衣、外套、下身斜了 25° 以上才講。分類還沒選就照形狀猜那一類來判
  const [tilt, setTilt] = useState(null);
  useEffect(() => {
    setTilt(null);
    if (!draft?.blob || store) return undefined;
    let alive = true;
    (async () => {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(draft.blob);
        const result = TILT_PARTS.includes(draft.part || guessPart(bitmap)) ? looksTilted(bitmap) : null;
        if (alive && result?.tilted) setTilt(result);
      } catch { /* 讀不到就不講 */ } finally { bitmap?.close?.(); }
    })();
    return () => { alive = false; };
  }, [draft?.blob, draft?.part, store]);

  // 看照片認是哪一種(2026-12-23,garmentSort.js):有把握就直接當那一類,沒把握的在名稱上面問一句。
  // 店裡比一下(store)自己選種類,不走這裡。sortRef 留著那次的結果,按存的時候還沒算完就等它
  const [sorted, setSorted] = useState(null);
  const [askRest, setAskRest] = useState(false);   // 三顆按鈕按了「都不是」
  const sortRef = useRef(null);
  useEffect(() => {
    setSorted(null);
    setAskRest(false);
    sortRef.current = null;
    if (!draft?.blob || store) return undefined;
    let alive = true;
    const attempt = sortGarment(draft.blob).catch((cause) => { console.warn(cause); return null; });
    sortRef.current = attempt;
    attempt.then((result) => { if (alive) setSorted(result); });
    return () => { alive = false; };
  }, [draft?.blob, store]);

  /* 這件算哪一類:自己選的 → 打的名字(「牛仔褲」) → 看照片認的。cut 是那一類裡的長短、厚薄:
     按鈕點的(draft.picked)優先,再來是照片在「那一類」裡最像的那種(選了外套就只在外套裡挑) */
  const read = (now, result) => {
    const named = partFromName((now?.name || "").trim());
    const seen = result ? KINDS[result.kind].part : null;
    const part = now?.part || named || seen;
    const picked = now?.picked && KINDS[now.picked].part === part ? now.picked : null;
    const kind = picked || result?.ranked.find((id) => KINDS[id].part === part) || null;
    return {
      part, kind, cut: kind ? KINDS[kind].cut : null,
      // 照片有把握、類別也對得上才算確定;其他都還是猜的
      sure: Boolean(picked) || Boolean(result?.sure && kind === result.kind),
      partSure: Boolean(picked) || (!now?.part && Boolean(named)) || Boolean(result?.partSure && kind === result.kind),
      unsure: !picked && !named && Boolean(result?.unsure && kind === result.kind),
      noun: picked ? KINDS[picked].noun : result && kind === result.kind ? result.noun : null,
    };
  };
  const seen = read(draft, draft ? sorted : null);   // 存完 draft 先清空,sorted 晚一拍才清
  const nameFor = (now, info) => autoName(now.color, info.part, info.cut, info.noun);

  /* 常用名稱(2026-11-30 本人「加入常用的命名服裝名稱,選擇會根據短褲袖列出」):點一個,名稱變成「顏色＋那個字」。
     看照片認的那一組排第一行,標「看照片認的」;選了分類就照選的。字都對過推薦認得的冷熱(garmentCut.js NAME_CHOICES) */
  const nameRows = () => {
    const { part, cut } = seen;
    const groups = draft && !draft.pending ? nameChoices(part, cut) : [];
    if (!groups.length) return null;
    const color = colorName(draft.color) || "";
    return (
      <div className="add-name-choices" role="group" aria-label="常用名稱，點一下填進去">
        {groups.map((group) => (
          <div key={group.label || part} className="add-name-row">
            {group.label && <span className="add-name-group">{group.label}{cut && (group.cut === cut || group.also === cut) && !draft.picked ? <small>看照片認的</small> : null}</span>}
            <span className="add-name-items">
              {group.nouns.map((noun) => {
                const value = `${color}${noun}`;
                return (
                  <button key={noun} type="button" aria-pressed={draft.name === value} aria-label={`名稱填「${value}」`} onClick={() => setDraft((current) => ({ ...current, name: value, chip: { value, cut: group.cut, part } }))}>
                    {noun}
                  </button>
                );
              })}
            </span>
          </div>
        ))}
      </div>
    );
  };

  // 名字沒寫袖長、褲長、厚薄時,存之前就講會照照片當成什麼(存檔那段同一套條件)
  const cutNote = () => {
    if (!draft || draft.pending || !seen.cut || draft.picked) return null;
    const { part, cut, kind, sure } = seen;
    const name = draft.name.trim();
    if (!name || NAME_SAYS_CUT[part].test(name) || (draft.chip?.cut && draft.chip.value === name && draft.chip.part === part)) return null;
    if (part === "wholebody_up" && cut === "mid") return null;   // 一般外套本來就是這樣算,不用講
    return <small className="add-hint add-cut-note">名字沒寫{CUT_TOPIC[part]}，看照片先當{KINDS[kind].label}{sure ? "" : "（猜的）"}。不對的話，存了之後點開那件改。</small>;
  };

  // 照片正下方講認成哪一種(2026-12-23):分類欄在很下面,直接按「加入衣櫃」的人看不到。
  // 有把握就一句話帶過;沒把握才問,最像的三種點一個,點了還留著,點錯可以換
  const kindAsk = () => {
    if (!draft?.blob || !sorted || (draft.part && !draft.picked) || partFromName(draft.name.trim())) return null;
    if (sorted.sure) return <p className="add-kind-ask is-sure" role="status">自動分好了：<b>{KINDS[sorted.kind].label}</b>。不對的話，往下改分類。</p>;
    return (
      <div className="add-kind-ask" role="group" aria-label="這件是哪一種">
        <p role="status">{sorted.ask}</p>
        <span>
          {(askRest ? REST_KINDS : sorted.options).map((id) => (
            <button key={id} type="button" aria-pressed={draft.picked === id} onClick={() => setDraft((current) => ({ ...current, part: KINDS[id].part, picked: id }))}>{KINDS[id].label}</button>
          ))}
          {!sorted.onlyCut && !askRest && <button type="button" onClick={() => setAskRest(true)}>都不是</button>}
        </span>
        <small className="add-hint">都不是就往下選分類；不選也能存，之後再改。</small>
      </div>
    );
  };

  const tooSmall = box.w < 0.05 || box.h < 0.05;
  const urlError = draft ? productUrlProblem(draft.sourceUrl) : "";
  const urlInvalid = Boolean(urlError);

  // 防呆:同一個商品連結貼第二次,或櫃裡已經有同款同色的,存之前先講(不擋,按鈕改成「還是要存」)
  const draftUrl = draft?.wishlist ? findUrl(draft.sourceUrl) : null;
  const sameLink = useMemo(
    () => (draftUrl ? existing.find((item) => item.sourceUrl && sameProduct(item.sourceUrl, draftUrl)) : null),
    [draftUrl, existing],
  );
  // 沒選分類也比得出「櫃裡已經有」:照片有把握就用認出來的那一類(2026-12-23 以前要自己選了才會提醒)
  const surePart = draft ? draft.part || (seen.partSure ? seen.part : null) : null;
  const similar = useMemo(
    () => (surePart ? findSimilar({ part: surePart, name: draft.name, color: draft.color }, existing) : []),
    [surePart, draft?.name, draft?.color, existing],
  );
  const dupes = sameLink ? [sameLink] : similar;
  // 「數量 +1」只給真的同一款(同連結,或品名、品牌、細節、顏色都對得上);只是「很像」的照樣提醒,但不給 +1(2026-10-08)
  const sameStyle = useMemo(
    () => (surePart ? findSameStyle({ id: null, part: surePart, name: draft.name, color: draft.color, brand: draft.brand || undefined, sourceUrl: draftUrl }, existing, { brandOf, sameProduct }) : []),
    [surePart, draft?.name, draft?.color, draft?.brand, draftUrl, existing],
  );
  // 很像的分成已經有的、想買的:只比到想買的那件,舊版還是寫「櫃裡已經有 1 件」(審查 F57)
  const similarText = () => {
    const kind = kindLabel({ part: surePart, name: draft.name });
    const owned = similar.filter((item) => !item.wishlist).length;
    const wished = similar.length - owned;
    if (owned && wished) return `櫃裡已經有 ${owned} 件同色的${kind},想買的裡還有 ${wished} 件,確定還要再加?`;
    if (owned) return `櫃裡已經有 ${owned} 件同色的${kind},確定還要再加?`;
    return `想買的裡已經有 ${wished} 件同色的${kind},確定還要再加?`;
  };

  const replace = () => {
    if (!draft?.blob || !replacing) return;
    onReplaced?.(replacing, draft.blob);
    reset();
  };

  const draftState = draft;
  // over:店裡比一下的「放進想買的」「買了」直接帶著選擇存,不用先改 draft 再存
  const save = async (over = {}) => {
    const draft = { ...draftState, ...over };
    const typed = draft.name.trim();
    setError("");
    // 分類選填(2026-10-21):沒選就先看打的名字(「襯衫」「牛仔褲」),再看照片(garmentSort.js);還沒算完等一下,最多 6 秒。
    // 照片有把握的不標「猜的」;沒把握又沒點的標 partGuessed,衣櫃格子會提醒點一下改
    const result = sorted || (sortRef.current ? await Promise.race([sortRef.current, new Promise((resolve) => { setTimeout(() => resolve(null), 6000); })]) : null);
    const info = read(draft, result);
    let partGuessed = false, kindUnsure = false;
    if (!draft.part) {
      if (!info.part && draft.blob) {
        let bitmap = null;
        try { bitmap = await createImageBitmap(draft.blob); info.part = guessPart(bitmap); } catch { /* 讀不到就當上衣 */ } finally { bitmap?.close?.(); }
      }
      draft.part = info.part || "upperbody";
      partGuessed = !info.partSure;
      kindUnsure = partGuessed && Boolean(info.unsure);
    }
    const name = typed || nameFor(draft, { ...info, part: draft.part }) || (draft.wishlist ? "想買的單品" : "新單品");
    // 名字沒寫袖長、褲長、厚薄就照照片認的存(2026-11-30 本人衣櫃:貼連結的「寬鬆版PK布Polo衫(GAP)」是長袖,名字沒寫,當短袖)。
    // 存成單品頁那一欄(cut),點開可以改回「照名字猜」。
    // ①在「短袖」那行點了「Polo衫」就是短袖,照點的那一行;②按鈕點的(draft.picked)照點的;③照片認的,沒把握才標 cutGuessed
    const cutFree = CUT_PARTS.includes(draft.part) && (!typed || !NAME_SAYS_CUT[draft.part].test(name));
    const pickedCut = cutFree && draft.chip?.cut && draft.chip.value === name && draft.chip.part === draft.part ? draft.chip.cut : null;
    const cut = pickedCut || (cutFree ? info.cut : null);
    const guessedCut = Boolean(cut) && !pickedCut && !info.sure && !partGuessed;
    // 存不進去要講(2026-10-21 iPad 無痕實測:舊版沒接這個錯,按了「加入衣櫃」什麼都沒發生,表單也不關)
    try {
      await saveLocalItem({
        id: draft.id,
        name,
        ...(cut ? { cut, cutGuessed: guessedCut } : {}),
        part: draft.part,
        color: draft.color,
        secondaryColor: draft.secondaryColor,
        tags: [],
        blob: draft.blob,
        wishlist: draft.wishlist,
        dream: draft.wishlist && Boolean(draft.dream),
        sourceUrl: draft.wishlist ? findUrl(draft.sourceUrl) : null,
        price: parsePrice(draft.price),
        priceCurrency: draft.priceCurrency || "TWD",
        // 填了才存;沒填之後看品名、網址猜。已經有的不存網址,所以商品連結的網域讀到的品牌要現在存
        brand: canonicalBrand(draft.brand) || brandInUrl(link?.url) || undefined,
        partGuessed,
        kindUnsure,
      });
    } catch (cause) {
      console.error(cause);
      setError(/quota/i.test(`${cause?.name} ${cause?.message}`)
        ? "這台裝置的空間不夠,存不下這張圖。清一點空間再按一次。"
        : "這個瀏覽器不讓網站存衣服,無痕/私密分頁最常見。換一般分頁打開再加一次。");
      return;
    }
    try { navigator.storage?.persist?.(); } catch { /* 不支援就算了 */ }
    track("加衣服", { 種類: draft.wishlist ? (draft.dream ? "夢幻逸品" : "想買") : "已經有" });
    // 漏斗(2026-10-21):自己加的、已經有的,加到第 1 件和第 5 件各記一次(existing 是存之前的清單)
    if (!draft.wishlist) {
      // 代表款(2026-10-29,src/standIns.js)不算:這兩個數字要量的是自己拍、自己貼連結加的(驗收:4 件代表款＋1 張照片會被記成第 5 件)
      const owned = existing.filter((item) => item.isLocal && !item.wishlist && !item.trashedAt && !item.standIn).length + 1;
      if (owned === 1) track("第 1 件");
      if (owned === 5) track("第 5 件");
    }
    onAdded(draft.wishlist, name, draft.wishlist && Boolean(draft.dream), draft.id);
    reset();
  };

  const closeButton = (label = "取消") => (
    <button type="button" className="add-close" onClick={requestClose} aria-label={label}>
      <X size={20} weight="light" aria-hidden="true" />
    </button>
  );

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(event) => { const keepDraft = retakeRef.current; retakeRef.current = false; pick(event.target.files?.[0], { keepDraft }); event.target.value = ""; }}
      />
      <input
        ref={multiRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files || [])];
          event.target.value = "";
          if (files.length < 2) { pick(files[0]); return; }
          // 新增視窗收掉(history 那筆留著:BatchAdd 開著時返回手勢只吃掉那一筆、不離開網站),換成一次加好幾件
          clear();
          setBatchNote(files.length > BATCH_MAX ? `一次最多 ${BATCH_MAX} 張，先處理前 ${BATCH_MAX} 張，其他的再選一次。` : "");
          setBatch({ files: files.slice(0, BATCH_MAX) });
        }}
      />
      {batch && (
        <BatchAdd
          files={batch.files}
          existing={existing}
          cut={cutoutWhole}
          errorText={cutoutErrorText}
          note={batchNote}
          onDone={(saved) => {
            setBatch(null);
            setBatchNote("");
            if (historyRef.current) { historyRef.current = false; window.history.back(); }
            onBatchAdded?.(saved);
          }}
        />
      )}
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={(event) => { pick(event.target.files?.[0]); event.target.value = ""; }}
      />

      {!hideButton && (
        <button
          type="button"
          className="add-garment-button"
          onClick={open}
          disabled={stage === "working"}
        >
          {stage === "working"
            ? <><SpinnerGap size={14} className="add-spinner" aria-hidden="true" /> 處理中</>
            : <><Plus size={14} weight="bold" aria-hidden="true" /> 新增</>}
        </button>
      )}

      {stage === "store" && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="在店裡比一下" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton()}
            <p className="add-step">在店裡比一下</p>
            <small className="add-hint">拍一張正在看的衣服,框出來、點分類,就看到家裡有幾件像的、買了能跟哪些配。不存也可以。</small>
            <small className="add-hint">
              {modelReady()
                ? "照片在這台裝置上處理,不會上傳。"
                : preloadsEarly()
                  ? `第一次要下載約 ${MODEL_MB}MB 的去背模型,打開這一頁就開始下載了;建議先在家用 Wi-Fi 打開這一頁一次。照片在這台裝置上處理,不會上傳。`
                  : `第一次要下載約 ${MODEL_MB}MB 的去背模型,去背時才開始下載;建議先在家用 Wi-Fi 試一次。照片在這台裝置上處理,不會上傳。`}
            </small>
            <div className="add-actions">
              <button type="button" className="secondary-button" onClick={() => inputRef.current?.click()}>從相簿選</button>
              <button type="button" className="primary-button" onClick={() => cameraRef.current?.click()}>拍一張</button>
            </div>
          </div>
        </div>
      )}

      {stage === "source" && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label={replacing ? "換一張圖" : "新增衣物"} ref={dialogRef}>
          <form
            className="add-panel add-panel-review"
            onSubmit={(event) => { event.preventDefault(); if (parsedLink && !parsedLink.notProduct && !pageLoading) applyLink(); }}
          >
            {closeButton()}
            <p className="add-step">{replacing ? `換一張圖:${replacing.name || "這件"}` : "新增一件"}</p>
            {!replacing && <InAppTip />}
            {/* 代表款換圖會重抓顏色(App.jsx replaceImage):舊版這裡照樣寫「顏色都不會變」,跟下一步的提示打架(2026-10-29 驗收) */}
            {replacing && <small className="add-hint">{replacing.standIn
              ? "選一張照片或貼商品連結,框出衣服、去背之後換上。換上之後就不是代表款了,顏色照新圖重抓。"
              : "選一張照片或貼商品連結,框出衣服、去背之後換上。名稱、分類、顏色都不會變。"}</small>}
            {/* 2026-11-06 本人「修好」:這頁原本七、八段說明。貼連結放大門(2026-10-21)的意思放進輸入框,其他併成按鈕下面一行 */}
            <label className="add-field">
              <span>{replacing ? "貼商品連結" : "貼商品連結（商品頁按分享，拷貝連結）"}</span>
              {/* type="text" 不是 "url":App「分享」拷出來的是「快來看看【品名】… https://…」整段,
                  type="url" 會被瀏覽器當成不合法網址擋下來,按了沒反應(2026-10-03 WebKit 實測)。網址在 findUrl 裡挑出來 */}
              <input
                type="text"
                inputMode="url"
                autoComplete="off"
                value={linkText}
                onChange={(event) => setLinkText(event.target.value)}
                placeholder={replacing ? "https://" : "網購過的，貼商品網址就好"}
                aria-invalid={Boolean(linkProblem)}
              />
              {linkProblem && <small className="add-field-error">{linkProblem}</small>}
            </label>
            {(linkText.trim() || replacing) && (
            <small className="add-hint" role="status">
              {parsedLink?.notProduct
                ? `這是 ${parsedLink.brand} 的網址,但不是單一商品頁。打開那件商品,按分享、拷貝連結再貼。`
                : pageLoading
                  ? "讀取商品頁…"
                  : effectiveLink?.images.length
                    ? `${effectiveLink.brand} 的商品圖抓得到${effectiveLink.page ? `(${effectiveLink.images.length} 張)` : ""}。下一步挑一張平拍的。`
                    : page?.status === "gone"
                      ? "這個商品頁打不開，可能已經下架。網址會存起來，接著選截圖。"
                      : page?.status === "blocked"
                      ? `這個網站擋住了自動讀取(大品牌和蝦皮常這樣),網址會存起來,接著選截圖${effectiveLink?.name ? `;品名先填「${effectiveLink.name}」` : ""}。`
                      : effectiveLink?.name
                        ? `${effectiveLink.brand || "這個網站"}的圖抓不到,品名先填「${effectiveLink.name}」,接著選截圖。`
                        : parsedLink
                          ? "這頁讀不到商品圖,網址會存起來,接著選截圖。"
                          : "貼品牌官網或購物網站的商品連結,讀得到就能直接挑圖;讀不到的(像蝦皮、Zara)用截圖。"}
            </small>
            )}
            {linkDupe && (
              <small className="add-hint add-dupe-early" role="status">
                這件加過了:「{linkDupe.name}」{linkDupe.wishlist ? ",在想買的裡" : ",已經在衣櫃裡"}。還是可以再加一次。
              </small>
            )}
            <div className="add-actions">
              <button type="button" className="secondary-button key-button" onClick={() => { setLink(parsedLink?.notProduct ? null : effectiveLink ? { ...effectiveLink, images: [] } : null); (parsedLink || replacing || !onBatchAdded ? inputRef : multiRef).current?.click(); }}>
                {parsedLink ? "改用照片" : "沒有連結，拍照或選照片"}
              </button>
              {parsedLink && (
                <button type="submit" className="primary-button" disabled={parsedLink.notProduct || pageLoading}>
                  {pageLoading ? "讀取中…" : effectiveLink?.images.length ? "列出商品圖" : "選截圖"}
                </button>
              )}
            </div>
            {/* 模型大小要在這頁講(2026-10-24 取捨):打開這頁就開始下載;開了省流量或 2G、內建瀏覽器不先載(preloadsEarly),去背時才下載 */}
            <small className="add-hint">
              {!replacing && !parsedLink && onBatchAdded ? "可以一次選好幾張，自動去背放進衣櫃。皺的也可以，配色只看顏色。" : ""}照片在這台裝置上處理，不會上傳。
              {!modelReady() && (preloadsEarly() ? `第一次要下載約 ${MODEL_MB}MB，打開這一頁就開始下載。` : `第一次去背要下載約 ${MODEL_MB}MB，去背時才開始下載；行動網路建議連 Wi-Fi。`)}
            </small>
            {/* 店裡比一下不存,代表款不用拍(2026-11-02、2026-10-30):收成並排兩顆,換圖時不出現 */}
            {!replacing && (renderCheck || onQuickStart) && (
              <p className="add-alt">
                {renderCheck && <button type="button" onClick={() => { setLink(null); setLinkText(""); openStore(); }}>在店裡比一下（不存）</button>}
                {onQuickStart && <button type="button" onClick={() => { reset(); onQuickStart(); }}>不想拍？點幾件代表款</button>}
              </p>
            )}
          </form>
        </div>
      )}

      {stage === "pick" && link && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="挑一張商品圖" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton()}
            <p className="add-step">挑一張平拍的</p>
            {link.name && <small className="add-hint">{link.name}</small>}
            <small className="add-hint">
              衣服單獨擺著的那張去背最乾淨{link.lookup ? ",通常在最後幾張" : ""}。模特兒穿著的,人會一起留下來。
            </small>
            <ImagePicker images={link.images} onPick={pickBrandImage} />
            <div className="add-actions">
              <button type="button" className="secondary-button" onClick={() => inputRef.current?.click()}>改用截圖</button>
            </div>
          </div>
        </div>
      )}

      {stage === "crop" && source && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="框出衣服" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton()}
            {/* 挑好的商品圖(2026-10-25 新訪客實測):原本跟截圖共用「截圖的話…」那句,「去背框起來的」又灰著,以為非框不可。
                商品圖多半整張去背就好:主按鈕換成「整張去背」,框是選用的 */}
            <p className="add-step">{brandPick ? "去背這張商品圖" : "用手指框出衣服"}</p>
            <small className="add-hint">
              {store
                ? "衣架、旁邊的衣服、你的手框在外面,比出來的顏色才準。"
                : brandPick
                  ? "商品圖直接按「整張去背」就好。圖裡有標誌或別的東西,再用手指框出衣服。"
                  : ownPhoto
                    ? "衣服掛起來或攤平、拉開皺摺再拍,去背會乾淨很多。截圖的話,把狀態列、價格框在外面。"
                    : "截圖的話,把狀態列、價格、按鈕框在外面。模特兒穿著的圖去背後人也會留下,盡量挑平拍那張。"}
              {ownPhoto && <> <button type="button" className="add-text-button" onClick={retake}>重拍一張</button></>}
            </small>
            <CropBox src={source.url} box={box} onChange={setBox} hint={brandPick ? "要框的話,在照片上拖出一個框" : "在照片上拖出一個框"} />
            {box !== FULL && tooSmall && <small className="add-field-error" role="status">框太小了,重新拖一個。</small>}
            <div className="add-actions">
              {brandPick ? (
                <>
                  <button type="button" className="secondary-button" onClick={() => cutout(box)} disabled={box === FULL || tooSmall}>去背框起來的</button>
                  <button type="button" className="primary-button" onClick={() => cutout(FULL)}>整張去背</button>
                </>
              ) : (
                <>
                  <button type="button" className="secondary-button" onClick={() => cutout(FULL)}>整張去背</button>
                  <button type="button" className="primary-button" onClick={() => cutout(box)} disabled={box === FULL || tooSmall}>
                    去背框起來的
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {stage === "working" && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="處理中" ref={dialogRef}>
          <div className="add-panel">
            <SpinnerGap size={30} className="add-spinner" aria-hidden="true" />
            <p role="status" aria-live="polite">{status}</p>
            <small>
              {modelReady() ? "" : `第一次使用要下載約 ${MODEL_MB}MB 的去背模型,之後會快很多。`}
              照片在這台裝置上處理,不會上傳。
            </small>
            <button type="button" className="secondary-button add-cancel" onClick={cancelWork}>取消</button>
          </div>
        </div>
      )}

      {stage === "review" && draft && replacing && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="確認換圖" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton()}
            <p className="add-step">換掉「{replacing.name || "這件"}」的圖</p>
            <div className="add-replace-compare">
              <figure>
                <img src={replacing.thumbnail || replacing.image} alt="" />
                <figcaption>現在的</figcaption>
              </figure>
              <figure className={draft.blob ? "" : "is-pending"}>
                <img src={draft.preview} alt={draft.blob ? "新的圖" : "框起來的照片,還沒去背"} />
                <figcaption>{draft.blob ? "新的" : "去背中"}</figcaption>
              </figure>
            </div>
            {fillToggle()}
            {draft.pending && (
              <p className="add-preview-status" role="status" aria-live="polite">
                <SpinnerGap size={16} className="add-spinner" aria-hidden="true" />{status}
              </p>
            )}
            {!draft.pending && !draft.blob && (
              <div className="add-retry" role="alert">
                <p>{error || "去背沒有完成。"}</p>
                <div className="add-actions">
                  <button type="button" className="secondary-button" onClick={backToCrop}>重新框</button>
                  <button type="button" className="primary-button" onClick={retryCutout}>再試一次</button>
                </div>
              </div>
            )}
            {/* 代表款換圖會重抓顏色、拿掉品名裡的顏色字(App.jsx replaceImage,2026-10-29)。
                自己改過的品名(「我的白T」)不動,舊版這句照樣說「品名拿掉顏色字」(驗收抓到) */}
            <small className="add-hint">{!replacing.standIn
              ? "名稱、分類、顏色都不變;顏色要跟著新圖改的話,換好後在編輯裡按吸色。"
              : autoNamedKind(replacing.name)
                ? "換上之後就不是代表款了:顏色照這張重抓,品名拿掉顏色字;分類不變。"
                : "換上之後就不是代表款了:顏色照這張重抓;名稱、分類不變。"}</small>
            <div className="add-actions">
              <button type="button" className="secondary-button" onClick={requestClose}>取消</button>
              <button type="button" className="primary-button" onClick={replace} disabled={!draft.blob}>
                {draft.blob ? "換上這張" : "去背好就能換"}
              </button>
            </div>
          </div>
        </div>
      )}

      {stage === "review" && draft && store && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="在店裡比一下:結果" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton("不用了")}
            <div className={draft.blob ? "add-preview-wrap add-store-preview" : "add-preview-wrap add-store-preview is-pending"}>
              <img className="add-preview" src={draft.preview} alt={draft.blob ? "去背結果" : "框起來的照片,還沒去背"} />
              {draft.pending && (
                <p className="add-preview-status" role="status" aria-live="polite">
                  <SpinnerGap size={16} className="add-spinner" aria-hidden="true" />{status}
                </p>
              )}
            </div>
            {!draft.pending && !draft.blob && (
              <div className="add-retry" role="alert">
                <p>{error || "去背沒有完成。"}</p>
                <div className="add-actions">
                  <button type="button" className="secondary-button" onClick={backToCrop}>重新框</button>
                  <button type="button" className="primary-button" onClick={retryCutout}>再試一次</button>
                </div>
              </div>
            )}

            <fieldset className="add-store-parts">
              <legend>這件是</legend>
              {STORE_PARTS.map((part) => (
                <label key={part}>
                  <input
                    type="radio"
                    name="store-part"
                    checked={draft.part === part}
                    onChange={() => setDraft((current) => ({ ...current, part, kind: "", fit: "" }))}
                  />
                  <span>{PARTS[part].label}</span>
                </label>
              ))}
              <select
                value={STORE_PARTS.includes(draft.part) ? "" : draft.part}
                onChange={(event) => setDraft((current) => ({ ...current, part: event.target.value, kind: "", fit: "" }))}
                aria-label="其他分類"
              >
                <option value="">其他…</option>
                {PART_ORDER.filter((part) => !STORE_PARTS.includes(part)).map((part) => (
                  <option key={part} value={part}>{PARTS[part].label}</option>
                ))}
              </select>
            </fieldset>

            {kindChoices(draft.part).length > 0 && (
              <fieldset className="add-store-parts">
                <legend>款式(點了比得準很多,不點就只看分類和顏色)</legend>
                {kindChoices(draft.part).map((kind) => (
                  <label key={kind}>
                    <input type="radio" name="store-kind" checked={draft.kind === kind} onChange={() => setDraft((current) => ({ ...current, kind }))} />
                    <span>{kind}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {fitChoices(draft.part).length > 0 && (
              <fieldset className="add-store-parts">
                <legend>版型</legend>
                {["", ...fitChoices(draft.part)].map((fit) => (
                  <label key={fit || "none"}>
                    <input type="radio" name="store-fit" checked={(draft.fit || "") === fit} onChange={() => setDraft((current) => ({ ...current, fit }))} />
                    <span>{fit || "看不出來"}</span>
                  </label>
                ))}
              </fieldset>
            )}

            <label className="add-field">
              <span>品牌或備註(選填)</span>
              <input
                value={draft.name}
                onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
                placeholder="例:UNIQLO 牛津"
              />
            </label>

            <div className="add-store-result" aria-live="polite">
              {!draft.part
                ? <p className="add-hint">點上面的分類,就開始比。</p>
                : !draft.blob
                  ? <p className="add-hint">{draft.pending ? "去背好就開始比:顏色要看去背後的衣服,不看背景。" : "去背沒有完成,比不了顏色。"}</p>
                  : (
                    <>
                      {renderCheck({
                        id: "store-check", part: draft.part, name: storeName(draft), color: draft.color, secondaryColor: draft.secondaryColor,
                        tags: [], image: draft.preview, thumbnail: draft.preview, wishlist: true,
                      }, existing.filter((item) => !item.wishlist))}
                      <small className="add-hint">店裡的燈光、明暗跟在家拍的不一樣,所以這裡比的是「顏色相近」:深藍和黑、米白和白可能一起出現,看縮圖判斷。</small>
                    </>
                  )}
            </div>

            {/* 比一下本身不存,底下這兩顆才存:提醒放在這裡,不擋只想比的人 */}
            <InAppTip />
            <div className="add-actions add-store-actions">
              <button type="button" className="secondary-button" onClick={reset}>不用了</button>
              <button type="button" className="primary-button" onClick={() => save({ wishlist: true, dream: false, name: storeName(draft) })} disabled={!draft.part || !draft.blob}>放進想買的</button>
            </div>
            <button type="button" className="add-store-bought" onClick={() => save({ wishlist: false, dream: false, name: storeName(draft) })} disabled={!draft.part || !draft.blob}>
              買了,直接加進衣櫃
            </button>
          </div>
        </div>
      )}

      {stage === "review" && draft && !replacing && !store && (
        <div className="add-overlay" role="dialog" aria-modal="true" aria-label="確認新增的衣物" ref={dialogRef}>
          <div className="add-panel add-panel-review">
            {closeButton()}
            {recoloring && draft.blob ? (
              <Recolor inline item={recoloring.item} onClose={closeRecolor} onApply={applyRecolor} hint="換上之後要回原本的顏色，得重新選照片或貼連結。" />
            ) : erasing && draft.blob ? (
              <CutoutEraser src={draft.preview} onDone={applyErase} onCancel={() => setErasing(false)} />
            ) : picking && draft.blob && cutRef.current ? (
              <CutoutPicker input={cutRef.current.input} cut={cutRef.current.raw} strokes={cutRef.current.strokes} onDone={applyPick} onCancel={() => setPicking(false)} />
            ) : (<>
            <div className={draft.blob ? "add-preview-wrap" : "add-preview-wrap is-pending"}>
              <img className="add-preview" src={draft.preview} alt={draft.blob ? "去背結果預覽" : "框起來的照片,還沒去背"} />
              {draft.pending && (
                <p className="add-preview-status" role="status" aria-live="polite">
                  <SpinnerGap size={16} className="add-spinner" aria-hidden="true" />{status}
                </p>
              )}
            </div>
            {kindAsk()}
            {rotateButtons()}
            {recolorButton()}
            {fillToggle()}
            {pickButton()}
            {eraseButton()}
            {tilt && draft.blob && (
              <p className="add-tilt" role="status">
                <b>照片好像放歪了</b>（斜了約 {tilt.degrees}°）。歪著存，人台上也會斜，分類也常猜錯：橫放的褲子會被當成上衣。按上面的「轉直」，或直直平放再拍一張。
                {ownPhoto && <>{" "}<button type="button" className="add-text-button" onClick={retake}>重拍一張</button></>}
              </p>
            )}
            {ownPhoto && draft.blob && !tilt && (
              <small className="add-hint add-retake">
                看起來皺皺的?掛起來或拉平再拍一張,名稱和分類會留著。{" "}
                <button type="button" className="add-text-button" onClick={retake}>重拍一張</button>
              </small>
            )}
            {draft.pending && (
              <small className="add-hint">
                {modelReady() ? "去背中,趁這段時間先填名稱和分類。" : `第一次要下載約 ${MODEL_MB}MB 的去背模型,趁這段時間先填名稱和分類。`}
                照片在這台裝置上處理,不會上傳。
              </small>
            )}
            {!draft.pending && !draft.blob && (
              <div className="add-retry" role="alert">
                <p>{error || "去背沒有完成。"}</p>
                <div className="add-actions">
                  <button type="button" className="secondary-button" onClick={backToCrop}>重新框</button>
                  <button type="button" className="primary-button" onClick={retryCutout}>再試一次</button>
                </div>
              </div>
            )}

            {/* 「已經有了」排第一(2026-10-25 新訪客實測:排最後、窄螢幕掉到第二行還縮排不同,預設選中的那個反而最難看到)。
                順序 = 有了 → 想買 → 夢幻逸品;「這件」自己一行 */}
            <fieldset className="add-owned">
              <legend>這件</legend>
              <label>
                <input
                  type="radio"
                  name="owned"
                  checked={!draft.wishlist}
                  onChange={() => setDraft((current) => ({ ...current, wishlist: false, dream: false }))}
                />
                已經有了
              </label>
              <label>
                <input
                  type="radio"
                  name="owned"
                  checked={draft.wishlist && !draft.dream}
                  onChange={() => setDraft((current) => ({ ...current, wishlist: true, dream: false }))}
                />
                想買
              </label>
              <label>
                <input
                  type="radio"
                  name="owned"
                  checked={draft.wishlist && Boolean(draft.dream)}
                  onChange={() => setDraft((current) => ({ ...current, wishlist: true, dream: true }))}
                />
                夢幻逸品
              </label>
            </fieldset>

            <label className="add-field">
              <span>名稱</span>
              <input
                value={draft.name}
                onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
                placeholder={nameFor(draft, seen) ? `沒填就叫「${nameFor(draft, seen)}」` : draft.wishlist ? "例:GU 寬版牛仔褲" : "例:白色帆布鞋"}
              />
            </label>
            {nameRows()}
            {cutNote()}

            <label className="add-field">
              <span>品牌</span>
              <input
                value={draft.brand || ""}
                list="add-brand-options"
                autoComplete="off"
                onChange={(event) => setDraft((current) => ({ ...current, brand: event.target.value }))}
                placeholder={brandOf({ name: draft.name }) ? `看品名是 ${brandOf({ name: draft.name })},不用填` : "選填,例:UNIQLO"}
              />
              <datalist id="add-brand-options">{brandSuggestions(existing).map((brand) => <option key={brand} value={brand} />)}</datalist>
            </label>

            <PriceField
              value={draft.price}
              currency={draft.priceCurrency}
              onChange={(price, priceCurrency) => setDraft((current) => ({ ...current, price, priceCurrency }))}
              hint={link?.price ? "從商品頁讀到的,可以改" : link?.url ? "商品頁讀不到價錢,知道的話自己填" : "選填"}
            />

            <label className="add-field">
              <span>分類</span>
              <select
                value={draft.part}
                onChange={(event) => setDraft((current) => ({ ...current, part: event.target.value, picked: null }))}
              >
                <option value="">{seen.part && !draft.part ? `自動：${seen.kind ? KINDS[seen.kind].label : PARTS[seen.part].singular}` : "自動分類"}</option>
                {PART_GROUPS.map((group) => (
                  <optgroup key={group.id} label={group.label}>
                    {group.parts.map((part) => (
                      <option key={part} value={part}>{PARTS[part].label}{PARTS[part].hint ? `(${PARTS[part].hint})` : ""}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
              {!draft.part && <small className="add-hint">{!sorted ? "不用選，去背好會自己分。" : seen.sure ? "看照片分的，不對就在這裡改。" : "不太確定，選一下比較準；不選也能存。"}</small>}
            </label>

            {draft.wishlist && (
              <label className="add-field">
                <span>商品網址(選填,之後點得回去買)</span>
                <input
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  value={draft.sourceUrl}
                  onChange={(event) => setDraft((current) => ({ ...current, sourceUrl: event.target.value }))}
                  placeholder="https://"
                  aria-invalid={urlInvalid}
                />
                {urlInvalid && <small className="add-field-error">{urlError}</small>}
              </label>
            )}

            {draft.wishlist && link?.url && (
              <small className="add-hint">品牌的照片不會出現在公開的衣櫃。</small>
            )}

            {dupes.length > 0 && (
              <div className="add-dupe" role="status">
                <p>
                  {sameLink
                    ? `這個連結已經加過了:「${sameLink.name}」${sameLink.wishlist ? ",在想買的裡" : ",已經在衣櫃裡"}。`
                    : similarText()}
                </p>
                <div className="add-dupe-thumbs">
                  {dupes.slice(0, 4).map((item) => (
                    <img key={item.id} src={item.thumbnail || item.image} alt={item.name} title={item.name} />
                  ))}
                  {dupes.length > 4 && <span>還有 {dupes.length - 4} 件</span>}
                </div>
                {/* 同一款又買了一件(2026-10-06):不另存一格,原本那件數量 +1 */}
                {onAddOne && !draft.wishlist && (sameLink && !sameLink.wishlist ? [sameLink] : sameStyle).some((item) => !item.wishlist) && (() => {
                  const target = (sameLink && !sameLink.wishlist ? [sameLink] : sameStyle).find((item) => !item.wishlist);   // 同一個連結、或同一款的那件(已經有的,不是想買的)
                  return (
                    <button type="button" className="add-dupe-one" onClick={() => { onAddOne(target); reset(); }}>
                      是同一款:不另存,「{target.name || "那件"}」數量 +1
                    </button>
                  );
                })()}
              </div>
            )}

            {/* 釘在視窗底(2026-10-25 新訪客實測:表單比手機一屏長,「加入衣櫃」要捲到底才看得到) */}
            <div className="add-actions add-actions-sticky">
              <button type="button" className="secondary-button" onClick={requestClose}>取消</button>
              <button type="button" className="primary-button" onClick={() => save()} disabled={urlInvalid || !draft.blob || refilling}>
                {!draft.blob ? "去背好就能存" : dupes.length ? "還是要存" : draft.wishlist ? (draft.dream ? "放進夢幻逸品" : "放進想買的") : "加入衣櫃"}
              </button>
            </div>
            </>)}
          </div>
        </div>
      )}

      {showing && <ScrollRail target={dialogRef} watch={stage} />}
      {error && !(stage === "review" && draft && !draft.blob) && <p className="add-error" role="alert">{error}</p>}
    </>
  );
}

export { deleteLocalItem };
