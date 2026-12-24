// [本 fork 新增] 準備去背要用的檔案(2026-10-27):MagicTouch v2 模型、MediaPipe 的運算程式,放到 public/cutout/。
// 2026-12-23 多一個認衣服的小模型(MobileNet V3,10.9MB),同一種做法。
// 這幾樣都很大(30.5MB、13MB)又不是自己寫的,不進 git(.gitignore 擋 public/cutout/):
//   模型從 Google 的固定版本網址下載一次,大小對不上就停;運算程式從 node_modules 裡裝的那份複製。
// npm run dev / build 之前自動跑(package.json 的 predev、prebuild);已經準備好就什麼都不做。
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_BYTES, MODEL_FILE, MODEL_SHA256, MODEL_SOURCE, SORT_BYTES, SORT_FILE, SORT_SHA256, SORT_SOURCE, TASKS_VISION_VERSION, WASM_DIR } from "../src/cutoutAssets.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC = join(ROOT, "public");
// 一般版(頁面上)、nosimd(舊瀏覽器)、module 版(Worker 裡,importScripts 不能用)
const WASM_FILES = ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "vision_wasm_nosimd_internal.js", "vision_wasm_nosimd_internal.wasm", "vision_wasm_module_internal.js", "vision_wasm_module_internal.wasm"];

const installed = JSON.parse(await readFile(join(ROOT, "node_modules", "@mediapipe", "tasks-vision", "package.json"), "utf8")).version;
if (installed !== TASKS_VISION_VERSION) throw new Error(`裝的 @mediapipe/tasks-vision 是 ${installed},src/cutoutAssets.js 寫 ${TASKS_VISION_VERSION}:兩邊要一樣`);

const sizeOf = async (path) => (existsSync(path) ? (await stat(path)).size : -1);

// 運算程式
const wasmOut = join(PUBLIC, ...WASM_DIR.split("/").filter(Boolean));
await mkdir(wasmOut, { recursive: true });
for (const file of WASM_FILES) {
  const from = join(ROOT, "node_modules", "@mediapipe", "tasks-vision", "wasm", file);
  const to = join(wasmOut, file);
  if ((await sizeOf(to)) !== (await sizeOf(from))) await copyFile(from, to);
}

// 模型:去背一個、認衣服一個。大小或雜湊對不上就停:Google 那邊換了檔案,人工確認後再改 src/cutoutAssets.js
for (const [label, file, source, size, hash] of [
  ["去背模型", MODEL_FILE, MODEL_SOURCE, MODEL_BYTES, MODEL_SHA256],
  ["認衣服的模型", SORT_FILE, SORT_SOURCE, SORT_BYTES, SORT_SHA256],
]) {
  const out = join(PUBLIC, "cutout", file);
  if ((await sizeOf(out)) === size) continue;
  console.log(`下載${label} ${source}`);
  const response = await fetch(source);
  if (!response.ok) throw new Error(`${label}下載失敗:HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== size || sha256 !== hash) throw new Error(`${label}對不上:${bytes.length} bytes、sha256 ${sha256};應該是 ${size}、${hash}`);
  const partial = `${out}.part`;
  await writeFile(partial, bytes);
  await rename(partial, out);
  console.log(`${label} ${bytes.length} bytes,sha256 對得上`);
}
console.log(`public${WASM_DIR}/、public/cutout/${MODEL_FILE}、${SORT_FILE} 準備好了`);
