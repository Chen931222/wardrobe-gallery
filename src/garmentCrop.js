// [本 fork 新增] 去背圖只留主體(2026-12-23)。去背常留下床單邊、小碎塊,外框一被撐大,衣服在 224 像素裡就縮小、歪到一邊,
// 自動認種類時會認錯。這裡只給「認衣服」看,不動使用者存的圖。訓練和網站都用這一支(work/autosort-2026-12-23/embed3.mjs),改了要重新訓練。
// 沒有任何 import,去背的 Worker 和訓練腳本都直接用。
const SIDE = 160;        // 縮到長邊 160 找連在一起的塊,夠細又快
const SOLID = 128;       // 半透明的邊不算
const KEEP = 0.15;       // 比最大塊小於 15% 的當碎屑;一雙鞋、上下兩件式的第二塊留得住

/** bitmap → { canvas, box }:canvas 跟原圖一樣大,碎屑挖掉;box 是主體外框 [左, 上, 寬, 高]。找不到主體回傳整張 */
export function mainBody(bitmap) {
  const scale = Math.min(1, SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
  const small = new OffscreenCanvas(w, h);
  const context = small.getContext("2d", { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0, w, h);
  const pixels = context.getImageData(0, 0, w, h);
  const label = new Int32Array(w * h), queue = new Int32Array(w * h), blobs = [];
  for (let start = 0; start < label.length; start += 1) {
    if (label[start] || pixels.data[start * 4 + 3] < SOLID) continue;
    const id = blobs.length + 1;
    let head = 0, tail = 0, left = w, right = 0, top = h, bottom = 0;
    queue[tail++] = start; label[start] = id;
    while (head < tail) {
      const at = queue[head++], x = at % w, y = (at - x) / w;
      if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
      for (const next of [x > 0 ? at - 1 : -1, x < w - 1 ? at + 1 : -1, y > 0 ? at - w : -1, y < h - 1 ? at + w : -1]) {
        if (next >= 0 && !label[next] && pixels.data[next * 4 + 3] >= SOLID) { label[next] = id; queue[tail++] = next; }
      }
    }
    blobs.push({ id, area: tail, left, right, top, bottom });
  }
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const full = canvas.getContext("2d");
  full.drawImage(bitmap, 0, 0);
  const biggest = blobs.reduce((max, blob) => Math.max(max, blob.area), 0);
  if (!biggest) return { canvas, box: [0, 0, bitmap.width, bitmap.height] };
  const kept = blobs.filter((blob) => blob.area >= biggest * KEEP), keep = new Set(kept.map((blob) => blob.id));
  if (kept.length < blobs.length) {
    // 碎屑挖掉:縮小圖做成遮罩放大蓋回去;主體往外多留一圈,邊才不會被削掉
    for (let at = 0; at < label.length; at += 1) {
      const x = at % w;
      const near = keep.has(label[at]) || (x > 0 && keep.has(label[at - 1])) || (x < w - 1 && keep.has(label[at + 1])) || (at >= w && keep.has(label[at - w])) || (at + w < label.length && keep.has(label[at + w]));
      pixels.data[at * 4 + 3] = near ? 255 : 0;
    }
    context.putImageData(pixels, 0, 0);
    full.globalCompositeOperation = "destination-in";
    full.drawImage(small, 0, 0, bitmap.width, bitmap.height);
  }
  const min = (key) => kept.reduce((value, blob) => Math.min(value, blob[key]), Infinity), max = (key) => kept.reduce((value, blob) => Math.max(value, blob[key]), 0);
  const left = Math.max(0, Math.floor(min("left") / scale)), top = Math.max(0, Math.floor(min("top") / scale));
  const right = Math.min(bitmap.width, Math.ceil((max("right") + 1) / scale)), bottom = Math.min(bitmap.height, Math.ceil((max("bottom") + 1) / scale));
  return { canvas, box: [left, top, Math.max(8, right - left), Math.max(8, bottom - top)] };
}
