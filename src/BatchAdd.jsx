// [本 fork 新增] 一次加好幾件(2026-11-02 本人:「買了幾件衣服也懶得放進去」,懶的是拍完之後一件件加)。
// 新增視窗「拍照或選照片」一次選 2 張以上就走這裡:每張整張去背、自動認是哪一種(garmentSort.js)、照顏色取名,好了就放進衣櫃,
// 不框、不填。一次只算一張(cutout.js 本來就排隊),一張失敗跳下一張。
// 2026-12-23 起(本人:「讓網站在自動化一點」):外套、裙子、洋裝、鞋也會自己分,有把握的直接分好、不標「猜的」;
// 沒把握的那幾件才問,最像的三種排成按鈕,點一下就好。以前每一件都標「分類是猜的」,外套全當上衣,要一件件到衣櫃改。
// 每一列右邊都有完整的種類選單,分錯了在這裡就改得掉。
// 限制:不框就整張去背,背景亂、兩件入鏡的照片會比單張流程差;包、襪子、首飾模型沒看過,會落在「沒把握」。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";
import { useDialog } from "./useDialog.js";
import { rotateBlob, saveLocalItem, updateLocalItem } from "./localWardrobe.js";
import { KIND_GROUPS, KINDS, REST_KINDS, sortGarment } from "./garmentSort.js";
import { abandonCutout } from "./cutout.js";
import { colorName } from "./recommend.js";
import { track } from "./analytics.js";

export const BATCH_MAX = 20;   // 一次最多幾張:再多手機記憶體、等待都撐不住,多的請他分兩次

const STALL_MS = 60000;   // 跟單張流程同一條:下載模型 60 秒沒進度就停

/**
 * @param files 選的照片(最多 BATCH_MAX 張,多的呼叫端已經切掉)
 * @param existing 這個衣櫃已經有的(取名避開重複、算第 1、第 5 件)
 * @param cut (file, onProgress) → { blob, color, secondaryColor }:整張去背(AddGarment 的 cutoutWhole)
 * @param errorText (錯誤) → 給人看的原因(AddGarment 的 cutoutErrorText)
 * @param note 選超過 BATCH_MAX 張時講一句(呼叫端寫好)
 * @param onDone(saved) 關掉;saved 是放進去的件數
 */
export function BatchAdd({ files, existing, cut, errorText, note = "", onDone }) {
  const dialogRef = useRef(null);
  const [rows, setRows] = useState(() => files.map((_, index) => ({ index, state: "wait", text: "", preview: null, name: "" })));
  const [running, setRunning] = useState(true);
  const [stopped, setStopped] = useState("");   // 整批停下來的原因(模型下載停住)
  const stopRef = useRef(false);
  const previewsRef = useRef([]);
  const takenRef = useRef(null);   // 用掉的品名:一張張取名、選單改名都要避開
  const rowsRef = useRef([]);       // 選單排隊存的時候讀最新的那一列(連按方向鍵,前一次還沒存完)
  const savingRef = useRef(new Map());   // 每一列正在存的那一次:同一列一次存一個,照順序
  if (!takenRef.current) takenRef.current = new Set(existing.map((item) => item.name));

  const saved = rows.filter((row) => row.state === "saved").length;
  const left = rows.filter((row) => row.state === "wait" || row.state === "work").length;
  rowsRef.current = rows;
  const update = (index, patch) => setRows((current) => current.map((row) => (row.index === index ? { ...row, ...patch } : row)));

  useEffect(() => {
    let alive = true;
    (async () => {
      const taken = takenRef.current;
      const stamp = Date.now();
      let owned = existing.filter((item) => item.isLocal && !item.wishlist && !item.trashedAt && !item.standIn).length;
      let count = 0;
      for (const [index, file] of files.entries()) {
        if (!alive || stopRef.current) break;
        update(index, { state: "work", text: "準備去背…" });
        try {
          const result = await new Promise((resolve, reject) => {
            let timer = null;
            const arm = () => {
              clearTimeout(timer);
              timer = setTimeout(() => { abandonCutout(); reject(Object.assign(new Error("模型下載停住了"), { stalled: true })); }, STALL_MS);
            };
            arm();
            cut(file, (text, downloading) => {
              if (alive) update(index, { text });
              if (downloading) arm(); else clearTimeout(timer);
            }).then((value) => { clearTimeout(timer); resolve(value); }, (cause) => { clearTimeout(timer); reject(cause); });
          });
          if (!alive || stopRef.current) break;   // 算到一半按了停:這張不存
          if (alive) update(index, { text: "看看是哪一種…" });
          const sorted = await sortGarment(result.blob).catch((cause) => { console.warn(cause); return { kind: "short", noun: "上衣", sure: false, partSure: false, ask: "這件是哪一種？", options: ["short", "outer", "pants"], tilted: null }; });
          const info = KINDS[sorted.kind];
          const blob = sorted.straight || result.blob;   // 橫放的褲子有把握就直接存轉直的
          const base = `${colorName(result.color).replace("混色", "")}${sorted.noun}`;
          let name = base;
          for (let n = 2; taken.has(name); n += 1) name = `${base} ${n}`;
          taken.add(name);
          if (!alive || stopRef.current) break;   // 認種類的時候按了停,也不存(驗收抓到)
          const id = `local-${stamp}-${index}`;
          await saveLocalItem({
            id, name, part: info.part, color: result.color, secondaryColor: result.secondaryColor,
            tags: [], blob, wishlist: false, dream: false, sourceUrl: null, price: null, priceCurrency: "TWD",
            brand: undefined, partGuessed: !sorted.partSure, kindUnsure: Boolean(sorted.unsure),
            ...(info.cut ? { cut: info.cut, cutGuessed: sorted.partSure && !sorted.sure } : {}),   // 已經標「分類是猜的」就不再多標一個長短是猜的
          });
          count += 1;
          owned += 1;
          track("加衣服", { 種類: "已經有" });
          if (owned === 1) track("第 1 件");
          if (owned === 5) track("第 5 件");
          const preview = URL.createObjectURL(blob);
          previewsRef.current.push(preview);
          if (alive) update(index, { state: "saved", text: "", preview, name, id, kind: sorted.kind, noun: sorted.noun, blob, tilted: Boolean(sorted.tilted) && !sorted.straight, turned: Boolean(sorted.straight), turnBy: sorted.tilted?.turn?.right || 90, ask: sorted.sure ? "" : sorted.ask, options: sorted.options, open: !sorted.sure && !sorted.onlyCut });
        } catch (cause) {
          console.error(cause);
          if (!alive) break;
          if (cause?.stalled) {
            update(index, { state: "fail", text: "沒放進去" });
            setStopped("去背模型下載停住了，後面的先停下來。連上 Wi-Fi 再選一次沒放進去的那幾張。");
            break;
          }
          // 存不進去(無痕、空間滿)後面也一樣存不進去,整批停
          if (/quota|indexeddb|transaction|database/i.test(`${cause?.name} ${cause?.message}`)) {
            update(index, { state: "fail", text: "存不進去" });
            setStopped(/quota/i.test(`${cause?.name} ${cause?.message}`)
              ? "這台裝置的空間不夠，存不下了。清一點空間再選一次沒放進去的那幾張。"
              : "這個瀏覽器不讓網站存衣服，無痕／私密分頁最常見。換一般分頁打開再加。");
            break;
          }
          // 單張流程的句子有「再按一次」「框小一點」,這裡沒有重試鈕也沒有框:只講原因,叫他用單張再加
          update(index, { state: "fail", text: `沒放進去:${errorText(cause).replace(/[,，。].*$/, "")}。這張之後用「新增」一張一張加。` });
        }
      }
      if (alive) {
        setRows((current) => current.map((row) => (row.state === "wait" || row.state === "work" ? { ...row, state: "skip", text: "" } : row)));
        setRunning(false);
        track("一次加好幾張", { 張數: files.length, 放進去: count });
      }
    })();
    return () => {
      alive = false;
      for (const url of previewsRef.current) URL.revokeObjectURL(url);
    };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // 選了哪一種:品名尾巴換掉(「灰色短袖上衣」→「灰色外套」)、分類和長短厚薄跟著改、不再標「分類是猜的」。
  // 點到本來那一種也算確認過。存不進去就退回原樣、在那一列講。
  // 存檔中不鎖選單(驗收 2026-11-29:Windows 上方向鍵一按就改值,鎖住選單游標就掉到整頁,之後按不動),同一列照順序存
  const setKind = (index, kind) => {
    const before = savingRef.current.get(index) || Promise.resolve();
    const next = before.then(() => applyKind(index, kind));
    savingRef.current.set(index, next);
  };
  const applyKind = async (index, kind) => {
    const row = rowsRef.current.find((item) => item.index === index);
    const info = KINDS[kind];
    if (!row || !info || (kind === row.kind && !row.ask)) return;
    const plain = row.name.replace(/ \d+$/, "");
    const same = kind === row.kind;   // 猜對了、只是來確認:名字(例如「長袖襯衫」)照留
    const base = !same && plain.endsWith(row.noun) ? `${plain.slice(0, -row.noun.length)}${info.noun}` : plain;
    const taken = takenRef.current;
    let name = same ? row.name : base;
    if (!same) for (let n = 2; taken.has(name); n += 1) name = `${base} ${n}`;
    taken.add(name);
    const before = { kind: row.kind, name: row.name, noun: row.noun, ask: row.ask, picked: row.picked };
    update(row.index, { kind, name, noun: same ? row.noun : info.noun, ask: "", picked: true, busy: true, fixFailed: false });
    try {
      await updateLocalItem(row.id, { name, part: info.part, cut: info.cut, cutGuessed: false, partGuessed: false, kindUnsure: false });
      if (before.name !== name) taken.delete(before.name);
      update(row.index, { busy: false });
    } catch (cause) {
      console.error(cause);
      if (before.name !== name) taken.delete(name);
      update(row.index, { ...before, busy: false, fixFailed: true });
    }
  };

  // 放歪的:按「轉直」轉到直立(往右);轉完上下反了(自動轉的也算)按「上下反了」翻 180°。跟改種類排同一個隊,存檔不會互蓋
  const turn = (index) => {
    const before = savingRef.current.get(index) || Promise.resolve();
    savingRef.current.set(index, before.then(async () => {
      const row = rowsRef.current.find((item) => item.index === index);
      if (!row?.blob) return;
      update(index, { busy: true, turnFailed: false });
      try {
        const blob = await rotateBlob(row.blob, row.turned ? 180 : row.turnBy);
        await updateLocalItem(row.id, { blob });
        const preview = URL.createObjectURL(blob);
        previewsRef.current.push(preview);
        update(index, { blob, preview, turned: true, tilted: false, busy: false });
      } catch (cause) {
        console.error(cause);
        update(index, { busy: false, turnFailed: true });
      }
    }));
  };

  // 算到一半關掉:先問,放進去的留著,後面的不算了
  const close = () => {
    if (running && left && !window.confirm(`還有 ${left} 張還沒好，要停下來嗎？已經放進衣櫃的會留著。`)) return;
    stopRef.current = true;
    onDone(saved);
  };
  useDialog(dialogRef, close);

  const failed = rows.filter((row) => row.state === "fail").length;
  const asking = rows.filter((row) => row.state === "saved" && row.ask).length;
  const tilted = rows.filter((row) => row.tilted).length;
  const skipped = rows.filter((row) => row.state === "skip").length;
  const status = running
    ? `${saved} / ${files.length} 放進衣櫃了${asking ? `，${asking} 件等你點一下` : ""}`
    : [`放進衣櫃 ${saved} 件`, asking ? `${asking} 件等你點是哪一種` : saved ? "都分好了" : "", tilted ? `${tilted} 張照片放歪了` : "", failed ? `${failed} 張沒成功` : "", skipped ? `${skipped} 張沒處理` : ""].filter(Boolean).join("，");

  return createPortal(
    <div className="add-overlay" role="presentation">
      <div className="add-panel add-panel-review batch-panel" role="dialog" aria-modal="true" aria-labelledby="batch-title" ref={dialogRef}>
        <button type="button" className="add-close" onClick={close} aria-label={running ? "停下來" : "關閉"}>
          <X size={20} weight="light" aria-hidden="true" />
        </button>
        <h2 id="batch-title" className="add-step">一次加 {files.length} 件</h2>
        {note && <small className="add-hint">{note}</small>}
        <small className="add-hint">每張自動去背、分好是哪一種，直接放進衣櫃。沒把握的會問你，點一下就好；認不太出來的，點之前盡量不拿來配。分錯的用右邊選單改。照片不會上傳。</small>
        <ol className="batch-list">
          {rows.map((row) => (
            <li key={row.index} className={`batch-row is-${row.state}${row.ask ? " is-ask" : ""}${row.turned || row.tilted ? " is-turn" : ""}`}>
              {row.preview ? <img src={row.preview} alt="" /> : <span className="batch-blank" aria-hidden="true">{row.index + 1}</span>}
              <span className="batch-text">
                <b>{row.state === "saved" ? row.name : `第 ${row.index + 1} 張`}</b>
                <small>
                  {row.state === "saved" ? `${row.ask ? row.ask : row.picked ? "改好了" : "放進衣櫃了"}${row.turned ? "・照片轉直了" : row.tilted ? "・照片放歪了" : ""}${row.turnFailed ? "・沒轉成，再按一次" : ""}${row.fixFailed ? "・沒改到，再點一次" : ""}`
                    : row.state === "work" ? row.text || "去背中…"
                      : row.state === "fail" ? row.text
                        : row.state === "skip" ? "沒處理"
                          : "排隊中"}
                </small>
              </span>
              {row.state === "saved" && (
                <select className="batch-kind" value={row.kind} aria-busy={row.busy || undefined}
                  aria-label={`「${row.name}」是哪一種`} onChange={(event) => setKind(row.index, event.target.value)}>
                  {KIND_GROUPS.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.kinds.map((key) => <option key={key} value={key}>{KINDS[key].label}</option>)}
                    </optgroup>
                  ))}
                </select>
              )}
              {row.state === "saved" && row.ask && (
                <span className="batch-ask" role="group" aria-label={`「${row.name}」是哪一種`}>
                  {row.options.map((key) => <button key={key} type="button" onClick={() => setKind(row.index, key)}>{KINDS[key].label}</button>)}
                  {row.open && <button type="button" onClick={() => update(row.index, { options: REST_KINDS, open: false })}>都不是</button>}
                </span>
              )}
              {row.state === "saved" && (row.turned || row.tilted) && (
                <span className="batch-ask" role="group" aria-label={`「${row.name}」的方向`}>
                  <button type="button" onClick={() => turn(row.index)}>{row.turned ? "上下反了，翻過來" : "轉直"}</button>
                </span>
              )}
            </li>
          ))}
        </ol>
        {stopped && <p className="add-field-error" role="alert">{stopped}</p>}
        <div className="add-actions batch-actions">
          <span className="quick-status" aria-live="polite">{status}</span>
          <button type="button" className="primary-button" onClick={close}>{running ? "停下來" : saved ? "看衣櫃" : "關閉"}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
