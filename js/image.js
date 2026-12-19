// 上傳前壓縮照片：縮到合理大小，但盡量保留清晰度。
// - 長邊最大 2560px（手機/桌機全螢幕看都夠清楚）
// - 逐步減半縮小 + 高品質平滑，避免一次縮太多產生鋸齒、摩爾紋
// - 優先輸出 WebP（同畫質檔案小約 25–35%），不支援就用 JPEG
// - 照片本來就夠小，就用更高品質編碼，避免畫質變差
// - 重新編碼會去掉 EXIF（包含 GPS），保護隱私

const MAX_EDGE = 2560;
const QUALITY = 0.86;
const KEEP_ORIGINAL_BYTES = 1.2 * 1024 * 1024;

export async function compressImage(file, { maxEdge = MAX_EDGE, quality = QUALITY } = {}) {
  const img = await loadImage(file);
  const w0 = img.naturalWidth, h0 = img.naturalHeight;
  const scale = Math.min(1, maxEdge / Math.max(w0, h0));
  const w = Math.round(w0 * scale), h = Math.round(h0 * scale);

  // 原檔含 EXIF（可能有精確 GPS），所以一律重新編碼；本來就小的照片用更高品質，避免變糊。
  const q = scale === 1 && file.size < KEEP_ORIGINAL_BYTES ? Math.max(quality, 0.92) : quality;

  // 逐步減半，每次最多縮一半，畫質比一次縮到底好很多
  let src = img, sw = w0, sh = h0;
  while (sw / 2 >= w && sh / 2 >= h) {
    const c = makeCanvas(Math.round(sw / 2), Math.round(sh / 2));
    draw(c, src);
    src = c; sw = c.width; sh = c.height;
  }
  const out = makeCanvas(w, h);
  draw(out, src);

  const webp = await toBlob(out, "image/webp", q);
  if (webp && webp.type === "image/webp") return webp;
  return toBlob(out, "image/jpeg", q);
}

// 照片清單用的小縮圖（清單上只顯示 56px，原圖要 0.5 MB，縮圖只要幾十 KB，省很多流量）
// 短邊縮到 200px（手機高解析螢幕也夠清楚），一律存 JPEG，所有瀏覽器都能產生
const THUMB_SHORT = 200;
const THUMB_LONG_MAX = 480;
export async function makeThumb(src) {
  const img = src instanceof Blob ? await loadImage(src) : src;
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  const scale = Math.min(1, THUMB_SHORT / Math.min(w0, h0), THUMB_LONG_MAX / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
  let cur = img, sw = w0, sh = h0;
  while (sw / 2 >= w && sh / 2 >= h) {
    const c = makeCanvas(Math.round(sw / 2), Math.round(sh / 2));
    draw(c, cur);
    cur = c; sw = c.width; sh = c.height;
  }
  const out = makeCanvas(w, h);
  draw(out, cur);
  return toBlob(out, "image/jpeg", 0.8);
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("無法讀取這張照片（格式不支援？）")); };
    img.src = url; // 瀏覽器會自動依 EXIF 轉正方向
  });
}

function makeCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  return c;
}

function draw(canvas, src) {
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

// 嘗試從照片 EXIF 讀 GPS（拍照時有開定位的話）
export async function readGps(file) {
  try {
    const exifr = await import("https://cdn.jsdelivr.net/npm/exifr@7/dist/lite.esm.mjs");
    const gps = await (exifr.gps || exifr.default.gps)(file);
    if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude) && (gps.latitude || gps.longitude)) { // 0, 0 是沒定位到的相機寫的
      return { lat: gps.latitude, lon: gps.longitude };
    }
  } catch { /* 沒有 GPS 或讀取失敗就算了 */ }
  return null;
}
