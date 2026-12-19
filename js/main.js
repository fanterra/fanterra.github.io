import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { createStore } from "./store.js";
import { compressImage, makeThumb, readGps } from "./image.js";
import { subsolarPoint } from "./sun.js";

const R = 1;
const $ = (id) => document.getElementById(id);

// ---------- 座標 ----------
// 與 three.js SphereGeometry 的 UV 對齊（等距長方投影貼圖，經度 -180 在貼圖左邊）
function latLonToVec(lat, lon, r = R) {
  const phi = (lon + 180) * THREE.MathUtils.DEG2RAD;
  const theta = (90 - lat) * THREE.MathUtils.DEG2RAD;
  return new THREE.Vector3(-Math.sin(theta) * Math.cos(phi), Math.cos(theta), Math.sin(theta) * Math.sin(phi)).multiplyScalar(r);
}
function vecToLatLon(v) {
  const n = v.clone().normalize();
  const lat = 90 - Math.acos(THREE.MathUtils.clamp(n.y, -1, 1)) * THREE.MathUtils.RAD2DEG;
  let lon = Math.atan2(n.z, -n.x) * THREE.MathUtils.RAD2DEG - 180;
  lon = ((lon + 540) % 360) - 180;
  return { lat, lon };
}
const round2 = (x) => Math.round(x * 100) / 100;
const fmtWhen = (iso) => {
  const at = new Date(iso);
  return `${at.toLocaleDateString("zh-TW")} · ${at.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`;
};
const fmtLatLon = ({ lat, lon }) =>
  `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;

// ---------- 場景 ----------
const canvas = $("globe");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.15;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x010207);
const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.01, 200);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.enablePan = false;
controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_ROTATE }; // 雙指：捏合縮放，同時拖著走也會轉動地球
controls.minDistance = 1.12;
controls.maxDistance = 7;
controls.zoomSpeed = 0.8;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.25;

// 真實太陽方向（每秒更新）
const sunDir = new THREE.Vector3(1, 0, 0);
function updateSun() {
  const s = subsolarPoint(new Date());
  sunDir.copy(latLonToVec(s.lat, s.lon, 1));
  return s;
}
const sun0 = updateSun();
// 一開始看向下午的半球，晨昏線跟夜晚燈火都看得到
camera.position.copy(latLonToVec(18, sun0.lon - 55, 3.4));
camera.lookAt(0, 0, 0);

// ---------- 貼圖 ----------
const manager = new THREE.LoadingManager();
manager.onProgress = (_url, loaded, total) => {
  const progress = loaded / total;
  $("loading-pct").textContent = `${Math.round(progress * 100)}%`;
  $("loading").style.setProperty("--progress", progress);
};
const loadedAll = new Promise((resolve, reject) => {
  manager.onLoad = resolve;
  manager.onError = (url) => reject(new Error("貼圖載入失敗：" + url));
});
const loader = new THREE.TextureLoader(manager);
const aniso = renderer.capabilities.getMaxAnisotropy();
function tex(file, srgb) {
  const t = loader.load(`textures/${file}`);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = aniso;
  return t;
}
const dayMap = tex("day.jpg", true);
const nightMap = tex("night.jpg", true);
const oceanMap = tex("ocean.jpg", false);
const cloudMap = tex("clouds.jpg", false);

// ---------- 地球 ----------
const sharedVert = /* glsl */ `
  varying vec2 vUv; varying vec3 vN; varying vec3 vP;
  void main() {
    vUv = uv;
    vN = normalize(mat3(modelMatrix) * normal);
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vP = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;

const earth = new THREE.Mesh(
  new THREE.SphereGeometry(R, 256, 128),
  new THREE.ShaderMaterial({
    uniforms: {
      dayMap: { value: dayMap }, nightMap: { value: nightMap }, oceanMap: { value: oceanMap }, sunDir: { value: sunDir },
      // 放大時的高解析影像（見下方「高解析影像」）
      detailDay: { value: null }, detailMask: { value: null },
      detailNight: { value: null }, detailNightOn: { value: 0 }, // 夜景（城市燈火）的高解析圖磚，只在這一區有天黑的地方時下載
      detailBox: { value: new THREE.Vector4(0, 0, 1, 1) }, // 這塊影像在全球貼圖上的範圍：u 起點、v 起點、u 寬、v 高
      detailMix: { value: 0 }, detailLod: { value: 0 },
      // 這一區的整體調色（在 CPU 上比較兩張圖算出來；算不出來時 detailOk 對應的那項是 0）
      detailWater: { value: null }, // 水面：原本貼圖 − NASA 的色差，每一小格各算一次（小圖，會平滑內插）
      detailLand: { value: new THREE.Vector3() }, // 陸地：原本貼圖 ÷ NASA 的平均比
      detailOk: { value: new THREE.Vector2() }, // x = 水面可用、y = 陸地可用
    },
    vertexShader: sharedVert,
    fragmentShader: /* glsl */ `
      uniform sampler2D dayMap, nightMap, oceanMap; uniform vec3 sunDir;
      uniform sampler2D detailDay, detailMask; uniform vec4 detailBox; uniform float detailMix, detailLod; uniform sampler2D detailWater; uniform vec3 detailLand; uniform vec2 detailOk;
      uniform sampler2D detailNight; uniform float detailNightOn;
      varying vec2 vUv; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 n = normalize(vN);
        vec3 v = normalize(cameraPosition - vP);
        float mu = dot(n, sunDir);

        vec3 day = texture2D(dayMap, vUv).rgb;
        float ocean = texture2D(oceanMap, vUv).r;
        float lights = texture2D(nightMap, vUv).r;

        // 拉近時疊上 NASA 的高解析影像：顏色沿用原本的貼圖，只借用它的細節，兩者才接得起來
        if (detailMix > 0.001) {
          vec2 d = vec2(fract(vUv.x - detailBox.x) / detailBox.z, (vUv.y - detailBox.y) / detailBox.w);
          if (d.x < 1.0 && d.y > 0.0 && d.y < 1.0) {
            vec4 hi = texture(detailDay, d);
            vec3 lo = textureLod(detailDay, d, detailLod).rgb; // 模糊到跟原本貼圖一樣的程度
            // 陸地：依「原本貼圖 ÷ 同樣模糊程度的 NASA 影像」逐點調色，大範圍顏色跟原本一樣、細節來自 NASA。
            //   原本貼圖上看不到的小島，改用這一區陸地的平均調色（不然會被當成海水染成深藍）。
            // 水面：NASA 影像加上附近海面的色差（在 CPU 上一小格一小格算好）。
            //   用乘的會把混濁的近岸海水放大成一圈白邊；用「減掉模糊版」取細節的話，小島周圍會暗一圈。
            vec4 m = texture(detailMask, d); // NASA 陸地/水域圖：水 ≈ 0.5、陸地 ≈ 0.29
            // 陸地/水域圖會把很小的島畫得比實際大，衛星影像上那裡其實是海（很暗、偏藍），以影像為準
            float lum = dot(hi.rgb, vec3(0.2126, 0.7152, 0.0722));
            float bluish = smoothstep(1.6, 2.4, hi.b / max(max(hi.r, hi.g), 0.0005));
            float looksSea = max(bluish, 1.0 - smoothstep(0.0015, 0.004, lum)) * (1.0 - smoothstep(0.015, 0.04, lum));
            float water = max(smoothstep(0.36, 0.44, m.r) * m.a, looksSea * hi.a);
            vec3 ratio = clamp((day + 0.01) / (lo + 0.01), 0.35, 20.0);
            vec3 land = hi.rgb * ratio;
            if (detailOk.y > 0.5) land = mix(land, hi.rgb * detailLand, smoothstep(0.2, 0.7, ocean));
            vec3 sea = detailOk.x > 0.5
              ? max(hi.rgb + texture(detailWater, d).rgb, 0.0)
              : max(day + (hi.rgb - lo) * min(ratio, vec3(2.0)), 0.0);
            vec3 matched = mix(land, sea, water);
            float edge = smoothstep(0.0, 0.05, min(min(d.x, 1.0 - d.x), min(d.y, 1.0 - d.y)));
            float w = detailMix * edge * hi.a;
            day = mix(day, matched, w);
            ocean = mix(ocean, water, w);
            // 夜景：跟陸地一樣，大範圍亮度沿用原本的夜景貼圖，細節來自 NASA 的城市燈火圖
            if (detailNightOn > 0.5) {
              vec4 nh = texture(detailNight, d);
              float nl = textureLod(detailNight, d, detailLod).r;
              float nr = clamp((lights + 0.02) / (nl + 0.02), 0.5, 2.0);
              // 原本的夜景是一團團光暈、NASA 的是清楚的光點，差很多：邊緣用比較寬的範圍慢慢換過去，才不會看到一條直線
              float nEdge = smoothstep(0.0, 0.14, min(min(d.x, 1.0 - d.x), min(d.y, 1.0 - d.y)));
              lights = mix(lights, nh.r * nr, detailMix * nEdge * nh.a);
            }
          }
        }
        vec3 albedo = mix(day * vec3(1.05, 1.03, 1.0), day * vec3(0.62, 0.84, 1.0), ocean);
        float twilight = 1.0 - smoothstep(0.0, 0.32, mu);
        albedo *= mix(vec3(1.0), vec3(1.36, 0.64, 0.39), twilight * 0.85);

        float diffuse = max(mu, 0.0) * 0.92 + smoothstep(-0.08, 0.12, mu) * 0.08;
        vec3 col = albedo * (diffuse * 2.1 + 0.006);

        // 海面反光
        vec3 h = normalize(sunDir + v);
        float spec = pow(max(dot(n, h), 0.0), 60.0) * ocean * smoothstep(0.0, 0.12, mu);
        col += vec3(1.0, 0.92, 0.80) * spec * 0.75;

        // 夜晚城市燈火：太陽下山後才亮
        float dark = 1.0 - smoothstep(-0.16, -0.015, mu);
        float city = max(lights - 0.01, 0.0);
        col += city * vec3(2.4, 1.25, 0.42) * dark;
        col += vec3(0.002, 0.005, 0.014);

        // 邊緣大氣
        float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0);
        col += fres * vec3(0.22, 0.52, 1.0) * smoothstep(-0.25, 0.5, mu) * 0.7;

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  })
);
scene.add(earth);

// ---------- 高解析影像（放大時） ----------
// 平常用上面那張 4096×2048 的全球貼圖（約 10 公里/像素）。拉近後只下載畫面那一區的
// NASA GIBS 圖磚（Blue Marble，最細約 500 公尺/像素），外加陸地/水域圖讓海岸線和海面反光變清楚。
// 這一區有天黑的地方時，另外下載同樣細的城市燈火圖（Earth at Night 2012，跟原本的夜景貼圖同一份資料）。
// 圖磚可以被瀏覽器快取 3 天。
const GIBS = "https://gibs.earthdata.nasa.gov/wmts/epsg4326/best";
const TILE = 512, ROWS = 4;
const eu = earth.material.uniforms;
const detail = { timer: 0, want: false, candidate: "", stable: 0, pendingKey: "", shownKey: "", reqId: 0 };

// 依目前鏡頭決定要哪一層、哪幾塊圖磚；不需要（原本的貼圖就夠清楚）時回傳 null
function detailTarget() {
  const dist = camera.position.length();
  const V = 2 * (dist - R) * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * THREE.MathUtils.RAD2DEG; // 畫面高度約涵蓋幾度
  const H = innerHeight * renderer.getPixelRatio();
  if (H / V < (4096 / 360) * 1.6) return null;
  const L = Math.min(7, Math.floor(Math.log2(288 / (V / 2.6)))); // GIBS 第 L 層一塊圖磚 = 288/2^L 度
  if (L < 4) return null;
  const deg = 288 / 2 ** L;
  const totalCols = Math.round(360 / deg), totalRows = Math.round(180 / deg);
  const { lat, lon } = vecToLatLon(camera.position);
  const vLon = (V * camera.aspect) / Math.max(Math.cos(lat * THREE.MathUtils.DEG2RAD), 0.2);
  const cols = THREE.MathUtils.clamp(Math.ceil((vLon * 1.15) / deg + 1), 4, 6);
  const col0 = (((Math.round((lon + 180) / deg - cols / 2)) % totalCols) + totalCols) % totalCols;
  const row0 = THREE.MathUtils.clamp(Math.round((90 - lat) / deg - ROWS / 2), 0, totalRows - ROWS);
  // 這一區有沒有天黑（城市燈火看得到）的地方：在範圍內取幾個點看太陽高度
  let night = false;
  for (let i = 0; i <= 6 && !night; i++)
    for (let j = 0; j <= 4 && !night; j++) {
      const p = latLonToVec(90 - (row0 + (j / 4) * ROWS) * deg, -180 + (col0 + (i / 6) * cols) * deg, 1);
      if (p.dot(sunDir) < 0.05) night = true;
    }
  return { L, deg, cols, col0, row0, totalCols, night, key: `${L}/${col0}/${row0}/${cols}/${night ? "n" : "d"}` };
}

const tileImage = (url) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });

// 比較這一區「原本貼圖」和「NASA 影像」的顏色：
//   水面 → 每一小格各算色差（離岸太近的格子不算，原本貼圖的海岸是糊的），沒有水的格子用附近的補
//   陸地 → 整區一個平均比例
const srgbToLinear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
// 每次只縮一半，才是真正的平均（一次縮很多倍的話，瀏覽器只會挑幾個點）
function shrink(src, sx, sy, sw, sh, W, H) {
  for (;;) {
    const half = sw / 2 >= W && sh / 2 >= H;
    const w = half ? Math.ceil(sw / 2) : W, h = half ? Math.ceil(sh / 2) : H;
    const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
    const x = c.getContext("2d", { willReadFrequently: !half });
    x.imageSmoothingQuality = "high";
    x.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
    if (!half) return x.getImageData(0, 0, w, h).data;
    [src, sx, sy, sw, sh] = [c, 0, 0, w, h];
  }
}
// 沒有值的格子用附近的平均補上：先一層層縮小取平均，再從粗的那層往回填
function fillGaps(v, has, W, H) {
  const levels = [{ v, has, w: W, h: H }];
  while (levels.at(-1).w > 1 || levels.at(-1).h > 1) {
    const c = levels.at(-1), w = Math.ceil(c.w / 2), h = Math.ceil(c.h / 2);
    const n = { v: new Float32Array(w * h * 3), has: new Uint8Array(w * h), w, h };
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const sum = [0, 0, 0];
        let cnt = 0;
        for (let yy = y * 2; yy < Math.min(y * 2 + 2, c.h); yy++)
          for (let xx = x * 2; xx < Math.min(x * 2 + 2, c.w); xx++) {
            const q = yy * c.w + xx;
            if (!c.has[q]) continue;
            for (let k = 0; k < 3; k++) sum[k] += c.v[q * 3 + k];
            cnt++;
          }
        if (!cnt) continue;
        const p = y * w + x;
        for (let k = 0; k < 3; k++) n.v[p * 3 + k] = sum[k] / cnt;
        n.has[p] = 1;
      }
    levels.push(n);
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const c = levels[l], up = levels[l + 1];
    for (let y = 0; y < c.h; y++)
      for (let x = 0; x < c.w; x++) {
        const p = y * c.w + x;
        if (c.has[p]) continue;
        const q = (y >> 1) * up.w + (x >> 1);
        for (let k = 0; k < 3; k++) c.v[p * 3 + k] = up.v[q * 3 + k];
        c.has[p] = up.has[q];
      }
  }
}

function patchColors(t, day, mask) {
  const img = dayMap.image;
  const sx = ((t.col0 * t.deg) / 360) * img.width, sw = ((t.cols * t.deg) / 360) * img.width;
  const sy = ((t.row0 * t.deg) / 180) * img.height, sh = ((ROWS * t.deg) / 180) * img.height;
  if (sx + sw > img.width) return { water: null, land: null }; // 跨過換日線的少見情況就不算了
  const W = t.cols * 32, H = ROWS * 32;
  const base = shrink(img, sx, sy, sw, sh, W, H);
  const det = shrink(day, 0, 0, day.width, day.height, W, H);
  const msk = shrink(mask, 0, 0, mask.width, mask.height, W, H);
  const ok = (p) => msk[p * 4 + 3] >= 250 && det[p * 4 + 3] >= 250;
  const wet = (p) => ok(p) && msk[p * 4] >= 124; // 這格（幾乎）都是水
  const off = new Float32Array(W * H * 3);
  const has = new Uint8Array(W * H);
  let nWater = 0;
  const lb = [0, 0, 0], ld = [0, 0, 0];
  let nLand = 0;
  for (let p = 0; p < W * H; p++) {
    const i = p * 4, x = p % W, y = (p / W) | 0;
    if (!ok(p)) continue;
    let open = wet(p); // 自己和周圍 8 格都是水才算
    for (let dy = -1; open && dy <= 1; dy++)
      for (let dx = -1; open && dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < W && yy < H && !wet(yy * W + xx)) open = false;
      }
    if (open) {
      for (let k = 0; k < 3; k++) off[p * 3 + k] = srgbToLinear(base[i + k]) - srgbToLinear(det[i + k]);
      has[p] = 1;
      nWater++;
    } else if (msk[i] <= 80) { // 整格都是陸地
      for (let k = 0; k < 3; k++) {
        lb[k] += srgbToLinear(base[i + k]);
        ld[k] += srgbToLinear(det[i + k]);
      }
      nLand++;
    }
  }
  let water = null;
  if (nWater >= 8) {
    fillGaps(off, has, W, H);
    // 存成半精度浮點小圖（色差可能是負的）；圖的第 0 列在南邊，canvas 的第 0 列在北邊，所以上下顛倒
    const data = new Uint16Array(W * H * 4);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const p = y * W + x, o = ((H - 1 - y) * W + x) * 4;
        for (let k = 0; k < 3; k++) data[o + k] = THREE.DataUtils.toHalfFloat(off[p * 3 + k]);
        data[o + 3] = THREE.DataUtils.toHalfFloat(1);
      }
    water = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.HalfFloatType);
    water.magFilter = water.minFilter = THREE.LinearFilter;
    water.needsUpdate = true;
  }
  return {
    water,
    land: nLand >= 8 ? lb.map((b, k) => THREE.MathUtils.clamp(b / Math.max(ld[k], 1e-4), 0.35, 6)) : null,
  };
}

function loadDetail(t) {
  const id = ++detail.reqId;
  detail.pendingKey = t.key;
  const make = () => Object.assign(document.createElement("canvas"), { width: t.cols * TILE, height: ROWS * TILE });
  const day = make(), mask = make(), night = t.night ? make() : null;
  const dctx = day.getContext("2d"), mctx = mask.getContext("2d"), nctx = night?.getContext("2d");
  const jobs = [];
  for (let i = 0; i < t.cols; i++)
    for (let j = 0; j < ROWS; j++) {
      const col = (t.col0 + i) % t.totalCols, row = t.row0 + j;
      // 某塊載入失敗就留透明，著色器會在那裡改用原本的貼圖
      jobs.push(tileImage(`${GIBS}/BlueMarble_NextGeneration/default/500m/${t.L}/${row}/${col}.jpeg`).then((img) => dctx.drawImage(img, i * TILE, j * TILE), () => {}));
      jobs.push(tileImage(`${GIBS}/OSM_Land_Water_Map/default/250m/${t.L}/${row}/${col}.png`).then((img) => mctx.drawImage(img, i * TILE, j * TILE), () => {}));
      if (nctx) jobs.push(tileImage(`${GIBS}/VIIRS_CityLights_2012/default/500m/${t.L}/${row}/${col}.jpeg`).then((img) => nctx.drawImage(img, i * TILE, j * TILE), () => {}));
    }
  Promise.all(jobs).then(() => {
    if (id !== detail.reqId) return; // 已經換到別的地方了
    const tex = (c, srgb) => {
      const x = new THREE.CanvasTexture(c);
      x.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      x.anisotropy = aniso;
      return x;
    };
    const old = [eu.detailDay.value, eu.detailMask.value, eu.detailNight.value];
    eu.detailDay.value = tex(day, true);
    eu.detailMask.value = tex(mask, false);
    eu.detailNight.value = night ? tex(night, true) : null;
    eu.detailNightOn.value = night ? 1 : 0;
    old.forEach((x) => x?.dispose());
    eu.detailBox.value.set((t.col0 * t.deg) / 360, (180 - (t.row0 + ROWS) * t.deg) / 180, (t.cols * t.deg) / 360, (ROWS * t.deg) / 180);
    eu.detailLod.value = Math.max(0, Math.log2(TILE / t.deg / (4096 / 360)));
    const pc = patchColors(t, day, mask);
    eu.detailWater.value?.dispose();
    eu.detailWater.value = pc.water;
    eu.detailLand.value.set(...(pc.land || [1, 1, 1]));
    eu.detailOk.value.set(pc.water ? 1 : 0, pc.land ? 1 : 0);
    detail.shownKey = t.key;
  });
}

function updateDetail(dt) {
  detail.timer += dt;
  if (detail.timer > 0.25) {
    detail.timer = 0;
    const t = detailTarget();
    detail.want = !!t;
    // 鏡頭停下來（連續兩次檢查都要同一組圖磚）才下載，飛行途中不浪費流量
    if (t && t.key !== detail.shownKey && t.key !== detail.pendingKey) {
      if (t.key === detail.candidate) {
        if (++detail.stable >= 2) loadDetail(t);
      } else {
        detail.candidate = t.key;
        detail.stable = 0;
      }
    }
  }
  const target = detail.want && detail.shownKey ? 1 : 0;
  eu.detailMix.value += (target - eu.detailMix.value) * Math.min(1, dt * 4);
}

// 雲：白天有一層淡淡的雲；晚上幾乎透明，讓城市燈火透出來
const clouds = new THREE.Mesh(
  new THREE.SphereGeometry(R * 1.006, 192, 96),
  new THREE.ShaderMaterial({
    uniforms: { cloudMap: { value: cloudMap }, sunDir: { value: sunDir } },
    vertexShader: sharedVert,
    fragmentShader: /* glsl */ `
      uniform sampler2D cloudMap; uniform vec3 sunDir;
      varying vec2 vUv; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 n = normalize(vN);
        float mu = dot(n, sunDir);
        float d = texture2D(cloudMap, vUv).r;
        float daylight = smoothstep(-0.12, 0.15, mu);
        float alpha = smoothstep(0.12, 0.85, d) * mix(0.08, 0.72, daylight);
        alpha *= mix(0.3, 1.0, smoothstep(1.12, 1.9, length(cameraPosition))); // 拉近時雲變淡，看得到地面
        float lit = max(mu, 0.0) * 0.9 + smoothstep(-0.1, 0.1, mu) * 0.1;
        vec3 col = vec3(0.88, 0.93, 1.0) * (lit * 2.0 + 0.01);
        col *= mix(vec3(1.0), vec3(1.3, 0.72, 0.48), (1.0 - smoothstep(0.0, 0.3, mu)) * 0.8);
        gl_FragColor = vec4(col, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
  })
);
scene.add(clouds);

// 拉近台灣時的縣市界線和名稱（另外載入：就算這個檔案出問題，地球還是能用）
let taiwan = null;
import("./taiwan.js").then((m) => (taiwan = m.createTaiwan({ scene, camera, toVec: latLonToVec })), console.error);

// 大氣光暈：依視線離地心最近的高度做指數衰減（跟 Blender 版本同樣的想法）
const ATMO = 1.1;
const atmosphere = new THREE.Mesh(
  new THREE.SphereGeometry(R * ATMO, 128, 64),
  new THREE.ShaderMaterial({
    uniforms: { sunDir: { value: sunDir } },
    vertexShader: /* glsl */ `
      varying vec3 vP;
      void main() {
        vP = (modelMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * viewMatrix * vec4(vP, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 sunDir; varying vec3 vP;
      void main() {
        vec3 ray = normalize(vP - cameraPosition);
        vec3 closest = cameraPosition - ray * dot(cameraPosition, ray); // 視線上最接近地心的點
        float b = length(closest);
        float glow = exp(-(b - 1.0) * 42.0) * (1.0 - smoothstep(1.03, ${ATMO.toFixed(2)}, b));
        float mu = dot(closest / b, sunDir);
        vec3 col = vec3(0.28, 0.6, 1.0) * smoothstep(-0.3, 0.4, mu)
                 + vec3(1.0, 0.45, 0.15) * (1.0 - smoothstep(0.0, 0.22, abs(mu + 0.04))) * 0.5;
        gl_FragColor = vec4(col * glow * 1.6, 1.0);
      }`,
    side: THREE.BackSide,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthWrite: false,
  })
);
scene.add(atmosphere);

// 星空
{
  const N = 5000, pos = new Float32Array(N * 3), col = new Float32Array(N * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    v.randomDirection().multiplyScalar(80);
    pos.set([v.x, v.y, v.z], i * 3);
    const b = Math.pow(Math.random(), 3) * 0.9 + 0.1;
    const warm = Math.random();
    col.set([b * (0.85 + warm * 0.15), b * 0.9, b * (1.0 - warm * 0.15)], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.BufferAttribute(col, 3));
  scene.add(new THREE.Points(g, new THREE.PointsMaterial({ size: 1.6, sizeAttenuation: false, vertexColors: true, toneMapped: false })));
}

// ---------- 標記 ----------
const markerRoot = new THREE.Group();
scene.add(markerRoot);
const pinGeo = new THREE.CylinderGeometry(0.0018, 0.0018, 0.032, 6).translate(0, 0.016, 0);
const headGeo = new THREE.SphereGeometry(0.0105, 20, 14).translate(0, 0.034, 0);
const hitGeo = new THREE.SphereGeometry(0.03, 8, 6).translate(0, 0.026, 0);
const pinMat = new THREE.MeshBasicMaterial({ color: 0xffd59a, toneMapped: false });
const headMat = new THREE.MeshBasicMaterial({ color: 0xffb547, toneMapped: false });
const hoverMat = new THREE.MeshBasicMaterial({ color: 0xfff1c9, toneMapped: false });
const hitMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, colorWrite: false });
const UP = new THREE.Vector3(0, 1, 0);
const markers = new Map(); // id -> group
let activeHits = []; // 目前畫面上點得到的標記（單張或合併的）

function orient(obj, lat, lon) {
  const n = latLonToVec(lat, lon, 1);
  obj.position.copy(n).multiplyScalar(R);
  obj.quaternion.setFromUnitVectors(UP, n);
}

function addMarker(photo, pop = false) {
  if (markers.has(photo.id)) return;
  const g = new THREE.Group();
  orient(g, photo.lat, photo.lon);
  const head = new THREE.Mesh(headGeo, headMat);
  const hit = new THREE.Mesh(hitGeo, hitMat);
  hit.userData.photo = photo;
  hit.userData.head = head;
  g.add(new THREE.Mesh(pinGeo, pinMat), head, hit);
  g.userData.pop = pop ? 0 : 1;
  g.userData.hit = hit;
  markerRoot.add(g);
  markers.set(photo.id, g);
}
function removeMarker(id) {
  const g = markers.get(id);
  if (!g) return;
  markerRoot.remove(g);
  markers.delete(id);
  if (hovered === g.userData.hit) hovered = null;
}

// ---------- 合併太近的標記 ----------
// 在螢幕上靠太近的照片合成一個帶數字的點；拉近後會自動分開。
const clusterRoot = new THREE.Group();
scene.add(clusterRoot);
const clusterHitGeo = new THREE.SphereGeometry(0.035, 8, 6).translate(0, 0.035, 0);
const badgeTextures = new Map();
function badgeTexture(n) {
  const label = n > 99 ? "99+" : String(n);
  let t = badgeTextures.get(label);
  if (t) return t;
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const x = c.getContext("2d");
  x.beginPath();
  x.arc(64, 64, 57, 0, Math.PI * 2);
  x.fillStyle = "#ffb547";
  x.fill();
  x.lineWidth = 7;
  x.strokeStyle = "rgba(255,255,255,.92)";
  x.stroke();
  x.fillStyle = "#2b1700";
  x.font = `700 ${label.length > 2 ? 44 : 60}px system-ui, "Segoe UI", sans-serif`;
  x.textAlign = "center";
  x.textBaseline = "middle";
  x.fillText(label, 64, 68);
  t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  badgeTextures.set(label, t);
  return t;
}
const clusterPool = [];
function makeCluster() {
  const g = new THREE.Group();
  const badge = new THREE.Sprite(new THREE.SpriteMaterial({ toneMapped: false, depthWrite: false }));
  badge.position.y = 0.04;
  badge.scale.setScalar(0.042);
  badge.renderOrder = 2; // 蓋在縣市名稱上面
  const hit = new THREE.Mesh(clusterHitGeo, hitMat);
  hit.userData.cluster = g;
  g.add(new THREE.Mesh(pinGeo, pinMat), badge, hit);
  g.userData.badge = badge;
  g.userData.hit = hit;
  g.userData.photos = [];
  clusterRoot.add(g);
  return g;
}

// 標記大小跟著縮放，在螢幕上維持差不多大
const markerScale = (dist) => THREE.MathUtils.clamp((dist - R) * 0.6, 0.05, 1.5);
const pxPerUnit = () => innerHeight / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
// 兩個點在螢幕上距離小於這個（像素）就合併
const mergePx = (dist) => Math.max(18, ((0.0105 * markerScale(dist)) / Math.max(dist - R, 0.01)) * pxPerUnit() * 2.6);

const tmpV = new THREE.Vector3();
function recluster(s) {
  camera.updateMatrixWorld();
  const T = mergePx(camera.position.length());
  const cells = new Map();
  const groups = [];
  for (const g of markers.values()) {
    const photo = g.userData.hit.userData.photo;
    g.visible = matchesFilter(photo) && !(picking && editing?.id === photo.id);
    if (!g.visible) continue;
    if (g.position.dot(camera.position) <= R * R) continue; // 在地球背面
    tmpV.copy(g.position).multiplyScalar(1 + 0.034 * s).project(camera);
    const x = ((tmpV.x + 1) / 2) * innerWidth, y = ((1 - tmpV.y) / 2) * innerHeight;
    const cx = Math.floor(x / T), cy = Math.floor(y / T);
    let best = null, bd = T * T;
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (const c of cells.get(`${cx + i},${cy + j}`) || []) {
          const d = (c.x - x) ** 2 + (c.y - y) ** 2;
          if (d < bd) { bd = d; best = c; }
        }
    if (best) best.members.push(g);
    else {
      const c = { x, y, members: [g] };
      groups.push(c);
      const k = `${cx},${cy}`;
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(c);
    }
  }
  activeHits = [];
  let used = 0;
  for (const c of groups) {
    if (c.members.length === 1) {
      activeHits.push(c.members[0].userData.hit);
      continue;
    }
    const cg = clusterPool[used] || (clusterPool[used] = makeCluster());
    used++;
    tmpV.set(0, 0, 0);
    for (const g of c.members) {
      g.visible = false;
      tmpV.add(g.position);
    }
    tmpV.normalize();
    cg.position.copy(tmpV).multiplyScalar(R);
    cg.quaternion.setFromUnitVectors(UP, tmpV);
    cg.scale.setScalar(s);
    cg.visible = true;
    cg.userData.photos = c.members.map((g) => g.userData.hit.userData.photo);
    const n = c.members.length;
    if (cg.userData.n !== n) {
      cg.userData.n = n;
      cg.userData.badge.material.map = badgeTexture(n);
      cg.userData.badge.material.needsUpdate = true;
    }
    activeHits.push(cg.userData.hit);
  }
  for (let i = used; i < clusterPool.length; i++) clusterPool[i].visible = false;
  if (hovered && !activeHits.includes(hovered)) {
    if (hovered.userData.head) hovered.userData.head.material = headMat;
    hovered = null;
    pendingMove = lastMove;
  }
}

// 點合併的點：拉得開就飛近一點；近到怎麼拉都分不開就列出那裡的照片
function openCluster(list) {
  const dirs = list.map((p) => latLonToVec(p.lat, p.lon, 1));
  const center = dirs.reduce((a, v) => a.add(v), new THREE.Vector3()).normalize();
  const spread = 2 * Math.max(...dirs.map((v) => v.angleTo(center)));
  const K = pxPerUnit();
  const minGap = controls.minDistance - R;
  const cur = camera.position.length() - R;
  const splittable = (gap) => (spread / gap) * K > mergePx(R + gap) * 1.4;
  if (splittable(minGap) && cur > minGap * 1.15) {
    let gap = cur * 0.5;
    while (gap > minGap && !splittable(gap)) gap *= 0.8;
    flyTo(vecToLatLon(center), R + Math.max(gap, minGap));
  } else {
    showGallery(new Set(list.map((p) => p.id)));
  }
}

// 「我的位置」標記（藍色脈衝）
const me = new THREE.Group();
me.visible = false;
{
  const dot = new THREE.Mesh(new THREE.CircleGeometry(0.008, 24).rotateX(-Math.PI / 2).translate(0, 0.002, 0),
    new THREE.MeshBasicMaterial({ color: 0x5fd0ff, toneMapped: false }));
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.011, 0.014, 32).rotateX(-Math.PI / 2).translate(0, 0.002, 0),
    new THREE.MeshBasicMaterial({ color: 0x5fd0ff, transparent: true, toneMapped: false, side: THREE.DoubleSide }));
  me.add(dot, ring);
  me.userData.ring = ring;
}
scene.add(me);
function placeMe({ lat, lon }) {
  orient(me, lat, lon);
  me.visible = true;
}

// 選位置時的暫時標記
const pickMarker = new THREE.Group();
pickMarker.add(new THREE.Mesh(pinGeo, new THREE.MeshBasicMaterial({ color: 0xbfefff, toneMapped: false })),
  new THREE.Mesh(headGeo, new THREE.MeshBasicMaterial({ color: 0x5fd0ff, toneMapped: false })));
pickMarker.visible = false;
scene.add(pickMarker);
function placePick({ lat, lon }) {
  orient(pickMarker, lat, lon);
  pickMarker.visible = true;
}

// ---------- 鏡頭飛行 ----------
let fly = null;
function flyTo({ lat, lon }, dist) {
  const fromDir = camera.position.clone().normalize();
  fly = {
    fromDir,
    q: new THREE.Quaternion().setFromUnitVectors(fromDir, latLonToVec(lat, lon, 1)),
    fromDist: camera.position.length(),
    toDist: dist ?? Math.min(camera.position.length(), 2.2),
    t: 0,
  };
  controls.autoRotate = false;
}
controls.addEventListener("start", () => {
  fly = null;
  controls.autoRotate = false;
});

// ---------- 點擊 / 滑鼠 ----------
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
function hitTest(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return raycaster.intersectObjects(picking ? [earth] : [earth, ...activeHits], false)[0] || null;
}

let picking = false;
let down = null;
canvas.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }));
// 用 click 而不是 pointerup：在手指離開的瞬間就打開列表或照片的話，手機緊接著送出的「點擊」
// 會落在剛出現的東西上（例如直接點開列表裡的第一張照片，或點到背景把照片關掉）。
canvas.addEventListener("click", (e) => {
  if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
  down = null;
  const hit = hitTest(e.clientX, e.clientY);
  if (picking) {
    if (hit && hit.object === earth) finishPick(vecToLatLon(hit.point));
    return;
  }
  if (hit?.object.userData.photo) openViewer(hit.object.userData.photo);
  else if (hit?.object.userData.cluster) openCluster(hit.object.userData.cluster.userData.photos);
});

let hovered = null;
let pendingMove = null;
let lastMove = null;
canvas.addEventListener("pointermove", (e) => {
  if (e.pointerType === "mouse") pendingMove = lastMove = e;
});
function updateHover() {
  if (!pendingMove) return;
  const hit = hitTest(pendingMove.clientX, pendingMove.clientY);
  pendingMove = null;
  const h = hit?.object.userData.photo || hit?.object.userData.cluster ? hit.object : null;
  if (h !== hovered) {
    if (hovered?.userData.head) hovered.userData.head.material = headMat;
    hovered = h;
    if (hovered?.userData.head) hovered.userData.head.material = hoverMat;
  }
  canvas.style.cursor = hovered ? "pointer" : picking ? "crosshair" : "grab";
}

// ---------- 主迴圈 ----------
const clock = new THREE.Clock();
let sunTimer = 0;
function frame() {
  const dt = Math.min(clock.getDelta(), 0.1);
  const t = clock.elapsedTime;

  sunTimer += dt;
  if (sunTimer > 1) { sunTimer = 0; updateSun(); }

  if (fly) {
    fly.t = Math.min(1, fly.t + dt / 1.6);
    const k = fly.t < 0.5 ? 4 * fly.t ** 3 : 1 - (-2 * fly.t + 2) ** 3 / 2;
    const q = new THREE.Quaternion().slerp(fly.q, k);
    const dist = THREE.MathUtils.lerp(fly.fromDist, fly.toDist, k);
    camera.position.copy(fly.fromDir).applyQuaternion(q).multiplyScalar(dist);
    camera.lookAt(0, 0, 0);
    if (fly.t >= 1) fly = null;
  }

  const dist = camera.position.length();
  controls.rotateSpeed = THREE.MathUtils.clamp((dist - R) * 0.45, 0.06, 1);
  controls.update();

  const s = markerScale(dist);
  for (const g of markerRoot.children) {
    if (g.userData.pop < 1) g.userData.pop = Math.min(1, g.userData.pop + dt * 2.5);
    const p = g.userData.pop;
    g.scale.setScalar(s * p * (p < 1 ? 1 + Math.sin(p * Math.PI) * 0.8 : 1));
  }
  recluster(s);
  pickMarker.scale.setScalar(s);
  if (me.visible) {
    me.scale.setScalar(s);
    const ph = (t * 0.8) % 1;
    me.userData.ring.scale.setScalar(1 + ph * 1.8);
    me.userData.ring.material.opacity = 1 - ph;
  }
  clouds.rotation.y += dt * 0.0035;
  updateDetail(dt);
  taiwan?.update(dt);

  updateHover();
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ---------- UI ----------
let store = null;
let photos = [];

let toastTimer;
function placeToast() {
  // 原生視窗在最上層，單靠 z-index 蓋不過去。關掉子視窗後也要跟著回到父視窗。
  const parent = document.activeElement?.closest("dialog[open]") || document.querySelector("dialog[open]") || document.body;
  if ($("toast").parentElement !== parent) parent.append($("toast"));
}
function toast(msg, ms = 3200) {
  const el = $("toast");
  placeToast();
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("這個瀏覽器不支援定位"));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      (err) => reject(new Error(err.code === 1 ? "你拒絕了定位權限，可以在網址列旁邊重新允許" : "無法取得位置，請稍後再試")),
      { enableHighAccuracy: false, timeout: 12000, maximumAge: 300000 }
    );
  });
}

$("btn-locate").addEventListener("click", async () => {
  const btn = $("btn-locate");
  btn.disabled = true;
  try {
    const loc = await getPosition();
    placeMe(loc);
    flyTo(loc, 1.7);
    toast(`你在 ${fmtLatLon(loc)} 附近`);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
});

for (const d of document.querySelectorAll("dialog")) {
  d.addEventListener("close", placeToast);
  d.addEventListener("focusin", () => { if (!$("toast").hidden) placeToast(); });
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); }); // 點背景關閉
  d.querySelector("[data-close-dialog]")?.addEventListener("click", () => d.close());
}

// ----- 刪除前的確認視窗（取代瀏覽器內建的） -----
// 按「刪除」才會得到 true；取消、按返回、點外面都是 false
function askDelete(title, text = "刪除後無法復原。") {
  const d = $("confirm-dialog");
  if (!d) return Promise.resolve(confirm(title)); // 快取到舊版 index.html 時
  if (d.open) return Promise.resolve(false);
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  d.showModal();
  return new Promise((resolve) => {
    // close 事件會晚一個畫格才來，所以「刪除」直接看點擊；晚到的上一次 close 也不能算在這一次
    $("confirm-ok").onclick = () => resolve(true);
    d.onclose = () => { if (!d.open) resolve(false); };
  });
}

// ----- 帳號（Google 登入） -----
function askLogin(action) {
  const login = $("login-dialog");
  login.querySelector("h2").textContent = `登入後才能${action}`;
  login.querySelector("p").hidden = action !== "上傳";
  login.showModal();
}
function renderAccount() {
  // 登入回呼裡先讓 Supabase 結束這次工作，再讀取個人資料。
  setTimeout(refreshLiked, 0);
  if ($("btn-reports")) {
    $("btn-reports").hidden = !store?.user || !store.isAdmin;
    if (!$("btn-reports").hidden) setTimeout(refreshReports, 0);
    else {
      reportsRequest++;
      $("reports-dialog")?.close();
      $("reports-list")?.replaceChildren();
      $("reports-count").hidden = true;
    }
  }
  if (!store?.requiresLogin) return;
  $("account").hidden = false;
  const u = store.user;
  $("btn-signin").hidden = !!u;
  $("me-chip").hidden = !u;
  if (u) {
    $("me-name").textContent = u.name;
    $("me-avatar").src = u.avatar || "favicon.svg";
  }
  if (viewing) {
    renderViewerMeta(viewing);
    renderCommentForm();
    renderComments();
  }
}
async function signIn() {
  try {
    await store.signIn(); // 會跳轉到 Google
  } catch (e) {
    toast("登入失敗：" + (e.message || e), 6000);
  }
}
$("btn-signin").addEventListener("click", signIn);
$("login-google").addEventListener("click", signIn);
$("btn-signout").addEventListener("click", async () => {
  await store.signOut();
  toast("已登出");
});

// 點頭像設定暱稱
const profileDialog = $("profile-dialog");
// 以前的版本把名字存在這台裝置上，會被同一台裝置的其他帳號看到：清掉，名字只存在各自的帳號裡
localStorage.removeItem("fanterra.author");
const AVATARS = ["astronaut", "planet", "moon", "rocket", "alien", "cat", "earth", "star"].map((n) => `avatars/${n}.svg`);
let avatarPick = "";
function renderAvatarGrid(u) {
  const grid = $("avatar-grid");
  const options = [...(u.googleAvatar ? [""] : []), ...AVATARS]; // "" = Google 大頭貼
  grid.replaceChildren(
    ...options.map((a) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "avatar-opt";
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(a === avatarPick));
      b.setAttribute("aria-label", a ? "預設頭像" : "Google 大頭貼");
      const img = document.createElement("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.src = a || u.googleAvatar;
      b.append(img);
      b.addEventListener("click", () => {
        avatarPick = a;
        for (const x of grid.children) x.setAttribute("aria-checked", String(x === b));
      });
      return b;
    })
  );
}
function openProfile() {
  const u = store?.user;
  if (!u) return;
  $("nickname").value = u.nickname;
  avatarPick = u.avatarChoice;
  renderAvatarGrid(u);
  $("profile-error").hidden = true;
  profileDialog.showModal();
}
$("btn-profile").addEventListener("click", openProfile);
// 留言、上傳前還沒有暱稱：先請他設定，設好才繼續
let nicknameWait = null;
function ensureNickname() {
  if (!store?.shared || !store.user || store.user.nickname) return Promise.resolve(true);
  openProfile();
  return new Promise((resolve) => (nicknameWait = resolve));
}
profileDialog.addEventListener("close", () => {
  nicknameWait?.(!!store?.user?.nickname);
  nicknameWait = null;
});
// 換暱稱、頭像後，畫面上自己的照片、留言跟著換（名字只換沒填的或用舊暱稱的）
function updateMine(before) {
  const u = store?.user;
  if (!u) return;
  const mine = (x) => x.userId === u.id;
  for (const x of [...photos, ...comments]) {
    if (!mine(x)) continue;
    if (u.nickname !== before.nickname && (!x.author || x.author === before.nickname)) x.author = u.nickname;
    if (u.avatar !== before.avatar) x.avatar = u.avatar;
  }
  renderGallery();
  if (viewer.open && viewing) {
    renderViewerMeta(viewing);
    renderComments();
  }
}
$("profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("profile-save");
  const nickname = $("nickname").value.trim().slice(0, 40);
  btn.disabled = true;
  try {
    const before = { ...store.user };
    await store.setProfile({ nickname, avatar: avatarPick });
    updateMine(before);
    profileDialog.close();
    toast("已儲存");
  } catch (e2) {
    $("profile-error").textContent = "儲存失敗：" + (e2.message || e2);
    $("profile-error").hidden = false;
  } finally {
    btn.disabled = false;
  }
});

// ----- 相片檢視 -----
const viewer = $("viewer");
let viewing = null;
const viewerImg = $("viewer-img");
viewerImg.addEventListener("load", () => {
  viewerImg.classList.add("loaded");
  viewerImg.parentElement.classList.remove("loading");
});
async function openViewer(photo) {
  if (!matchesFilter(photo)) clearFilter();
  viewing = photo;
  // 先藏起上一張，等新照片載入後淡入
  viewerImg.classList.remove("loaded");
  viewerImg.parentElement.classList.add("loading");
  viewerImg.src = photo.url;
  renderViewerMeta(photo);
  loadComments(photo);
  if (viewer.open) return;
  // 照片通常很快就載好：稍等一下（最多 0.35 秒）讓視窗一打開就是完整的照片，不會先空白再跳動
  await Promise.race([viewerImg.decode().catch(() => {}), new Promise((r) => setTimeout(r, 350))]);
  if (viewing !== photo || viewer.open) return;
  if (viewerImg.complete && viewerImg.naturalWidth) {
    viewerImg.classList.add("loaded");
    viewerImg.parentElement.classList.remove("loading");
  }
  viewer.showModal();
}
function renderViewerMeta(photo) {
  $("viewer-caption").textContent = photo.caption || "（沒有說明）";
  $("viewer-author").textContent = photo.author || "匿名";
  $("viewer-avatar").hidden = !photo.avatar;
  if (photo.avatar) $("viewer-avatar").src = photo.avatar;
  $("viewer-date").textContent = ` · ${fmtWhen(photo.createdAt)}`;
  $("viewer-loc").textContent = fmtLatLon(photo);
  $("viewer-delete").hidden = !store?.canDelete(photo);
  if ($("viewer-person")) $("viewer-person").disabled = !canFilter(photo);
  renderEditButton(photo);
  if ($("viewer-report")) $("viewer-report").hidden = !store?.canReport?.(photo);
  renderLike();
}
// 編輯按鈕只在期限內出現；看著照片的時候到期也會自己收起來
let editTimer = 0;
function renderEditButton(photo) {
  clearTimeout(editTimer);
  const btn = $("viewer-edit");
  if (!btn) return;
  const ok = !!store?.canEdit?.(photo);
  btn.hidden = !ok;
  if (!ok) return;
  editTimer = setTimeout(() => viewing?.id === photo.id && renderEditButton(viewing), (store.editMsLeft?.(photo) || 0) + 1000);
}
$("viewer-delete").addEventListener("click", async () => {
  const photo = viewing, btn = $("viewer-delete");
  if (!photo || btn.disabled) return;
  const others = store?.user && photo.userId && photo.userId !== store.user.id;
  if (!(await askDelete("刪除這張照片？", others ? "這不是你的照片。刪除後無法復原。" : undefined))) return;
  btn.disabled = true;
  try {
    await store.remove(photo);
    removePhoto(photo.id);
    if (store.isAdmin) refreshReports();
    toast("已刪除");
  } catch (e) {
    toast("刪除失敗：" + (e.message || e), 6000);
  } finally {
    btn.disabled = false;
  }
});

// ----- 分享：複製照片的連結，打開連結會直接跳到那張照片 -----
const photoLink = (p) => `${location.origin}${location.pathname}?p=${encodeURIComponent(p.id)}`;
async function copyLink(p, labelEl) {
  const url = photoLink(p);
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // 不能用剪貼簿 API 時：用隱藏的文字框複製（視窗打開時要放在視窗裡面才選得到）
    const t = document.createElement("textarea");
    t.value = url;
    t.readOnly = true;
    t.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    (viewer.open ? viewer : document.body).append(t);
    t.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    t.remove();
    if (!ok) {
      // 還是不行（少數 App 內建瀏覽器）：改用系統分享選單，再不行就讓人自己複製
      try {
        if (navigator.share) return await navigator.share({ url });
      } catch (e) {
        if (e?.name === "AbortError") return;
      }
      const d = $("link-dialog");
      if (!d) return toast(url, 10000); // 快取到舊版 index.html 時
      $("link-text").value = url;
      if (!d.open) d.showModal();
      $("link-text").focus();
      $("link-text").select();
      return;
    }
  }
  // 手機上長文字會佔掉圖示的空間
  if (labelEl) {
    $("viewer-share").classList.add("copied");
    labelEl.textContent = "已複製連結";
    clearTimeout(labelEl._t);
    labelEl._t = setTimeout(() => {
      labelEl.textContent = "分享";
      $("viewer-share").classList.remove("copied");
    }, 1800);
  } else toast("已複製連結");
}
$("viewer-share").addEventListener("click", () => viewing && copyLink(viewing, $("viewer-share-label")));

// ----- 喜歡 -----
let liked = new Set(), likedRequest = 0, likedUser, loadingLikes = false;
const pendingLikes = new Map();
async function refreshLiked() {
  const request = ++likedRequest;
  if (request === 1 || likedUser !== store.user?.id) {
    likedUser = store.user?.id;
    loadingLikes = !!store.user || !store.requiresLogin;
    liked.clear();
    pendingLikes.clear();
    renderLike();
  }
  try {
    const ids = await store.listLiked?.();
    if (request !== likedRequest || !ids) return;
    liked = ids;
  } catch (e) {
    if (request === likedRequest) toast(e.message);
  } finally {
    if (request === likedRequest) {
      loadingLikes = false;
      renderLike();
    }
  }
}
function renderLike() {
  const btn = $("viewer-like");
  if (!btn || !viewing) return;
  btn.hidden = !store?.setLiked;
  btn.disabled = loadingLikes;
  const pending = pendingLikes.get(viewing.id);
  btn.setAttribute("aria-pressed", String(pending?.on ?? liked.has(viewing.id)));
  const count = pending?.count ?? viewing.likes ?? 0;
  $("like-count").textContent = count || "";
}
$("viewer-like")?.addEventListener("animationend", (e) => e.currentTarget.classList.remove("bounce"));
$("viewer-like")?.addEventListener("click", async () => {
  const photo = viewing;
  if (!photo || !store?.setLiked || loadingLikes || pendingLikes.has(photo.id)) return;
  if (store.requiresLogin && !store.user) return askLogin("按讚");
  const on = !liked.has(photo.id);
  // 暫時只改顯示值，避免即時通知比寫入回覆先到時又加一次。
  const pending = { on, count: Math.max(0, (photo.likes || 0) + (on ? 1 : -1)) };
  pendingLikes.set(photo.id, pending);
  $("viewer-like").classList.add("bounce");
  renderLike();
  try {
    await store.setLiked?.(photo, on);
    if (pendingLikes.get(photo.id) !== pending) return;
    if (on) liked.add(photo.id);
    else liked.delete(photo.id);
    photo.likes = pending.count;
    likedRequest++;
  } catch (e) {
    if (pendingLikes.get(photo.id) === pending) toast(e.message);
  } finally {
    if (pendingLikes.get(photo.id) === pending) pendingLikes.delete(photo.id);
    renderLike();
  }
});

// ----- 檢舉 -----
let reportTarget = null;
function openReport(photo, comment = null) {
  if (!$("report-dialog") || !store?.canReport?.(comment || photo)) return;
  if (!store.user) return askLogin("檢舉");
  reportTarget = { photo, comment };
  $("report-title").textContent = comment ? "檢舉留言" : "檢舉照片";
  $("report-form").reset();
  $("report-send").disabled = true;
  $("report-dialog").showModal();
}
$("viewer-report")?.addEventListener("click", () => viewing && openReport(viewing));
$("report-form")?.addEventListener("change", () => {
  $("report-send").disabled = !$("report-form").elements.reason.value || reportTarget.busy;
});
$("report-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const target = reportTarget;
  const reason = e.currentTarget.elements.reason.value;
  if (!reason || !target || target.busy || !store?.report) return;
  target.busy = $("report-send").disabled = true;
  try {
    const result = await store.report?.({ photo: target.photo, comment: target.comment, reason });
    if (reportTarget === target) $("report-dialog").close();
    toast(result === "already" ? "你已經檢舉過了" : "已檢舉");
  } catch (err) {
    if (reportTarget === target) target.busy = $("report-send").disabled = false;
    toast(err.message);
  }
});

let reportsRequest = 0;
async function refreshReports() {
  if (!store?.user || !store.isAdmin || !$("btn-reports")) return;
  const request = ++reportsRequest;
  try {
    const items = await store.listReports?.();
    if (!items || request !== reportsRequest || !store.isAdmin) return;
    const badge = $("reports-count");
    badge.hidden = !items.length;
    badge.textContent = items.length;
    const list = $("reports-list");
    list.replaceChildren(...items.map(reportRow));
    if (!items.length) list.textContent = "沒有檢舉";
  } catch (e) {
    if (request === reportsRequest && store.isAdmin) toast(e.message);
  }
}
function reportRow(item) {
  const { photo, comment, reasons } = item;
  const row = document.createElement("article");
  const img = document.createElement("img");
  img.alt = "";
  img.loading = "lazy";
  img.src = photo.thumb || photo.url;
  img.addEventListener("error", () => (img.src = photo.url), { once: true });
  const info = document.createElement("div");
  const who = document.createElement("p");
  who.textContent = `${comment ? "留言" : "照片"} · ${(comment || photo).author || "匿名"}`;
  const text = document.createElement("p");
  text.textContent = comment ? comment.body : photo.caption || "（沒有說明）";
  const why = document.createElement("p");
  why.className = "muted";
  why.textContent = reasons.map((r) => `${r.reason} ${r.count} 人`).join("、");
  info.append(who, text, why);
  const actions = document.createElement("div");
  actions.className = "row";
  for (const label of ["查看", "刪除", "忽略"]) {
    const btn = document.createElement("button");
    btn.className = label === "刪除" ? "btn small danger" : "btn small";
    btn.textContent = label;
    btn.addEventListener("click", async () => {
      if (!store.isAdmin) return;
      if (label === "查看") {
        $("reports-dialog").close();
        const current = photos.find((p) => p.id === photo.id) || photo;
        if (!matchesFilter(current)) clearFilter();
        $("gallery").hidden = true;
        flyTo(current, 1.6);
        setTimeout(() => {
          if (store.isAdmin && !picking && !document.querySelector("dialog[open]")) openViewer(current);
        }, 1500);
        return;
      }
      if (label === "刪除" && !(await askDelete(comment ? "刪除這則留言？" : "刪除這張照片？"))) return;
      for (const b of actions.children) b.disabled = true;
      try {
        if (label === "忽略") await store.dismissReports?.(item);
        else if (comment) {
          await store.removeComment(comment);
          removeCommentFromView(comment);
        } else {
          await store.remove(photo);
          removePhoto(photo.id);
        }
        await refreshReports();
      } catch (e) {
        toast(e.message);
      } finally {
        for (const b of actions.children) b.disabled = false;
      }
    });
    actions.append(btn);
  }
  row.append(img, info, actions);
  return row;
}
$("btn-reports")?.addEventListener("click", () => {
  if (!store?.isAdmin) return;
  $("reports-dialog")?.showModal();
  refreshReports();
});

// ----- 留言 -----
let comments = [];
let commentsFor = null;
function timeAgo(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return "剛剛";
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小時前`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} 天前`;
  return new Date(iso).toLocaleDateString("zh-TW");
}
function removeCommentFromView(c) {
  comments = comments.filter((x) => x.id !== c.id);
  renderComments();
}
function renderComments() {
  const photo = viewing;
  $("comment-count").textContent = comments.length ? ` · ${comments.length}` : "";
  $("comment-list").replaceChildren(
    ...comments.map((c) => {
      const li = document.createElement("li");
      li.className = "comment";
      const img = document.createElement("img");
      img.className = "c-avatar";
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.src = c.avatar || "favicon.svg";
      const main = document.createElement("div");
      main.className = "c-main";
      const head = document.createElement("p");
      head.className = "c-head";
      const name = document.createElement("b");
      name.textContent = c.author || "匿名";
      head.append(personButton(name, c), timeAgo(c.createdAt));
      const text = document.createElement("p");
      text.className = "c-text";
      text.textContent = c.body;
      main.append(head, text);
      li.append(personButton(img, c), main);
      if (photo && $("report-dialog") && store?.canReport?.(c)) {
        const flag = document.createElement("button");
        flag.type = "button";
        flag.className = "icon-btn c-del";
        flag.title = "檢舉留言";
        flag.setAttribute("aria-label", flag.title);
        flag.append($("viewer-report").firstElementChild.cloneNode(true));
        flag.addEventListener("click", () => openReport(photo, c));
        li.append(flag);
      }
      if (photo && store?.canDeleteComment(c, photo)) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "icon-btn c-del";
        del.title = "刪除留言";
        del.setAttribute("aria-label", "刪除留言");
        del.innerHTML = '<svg class="ic"><use href="#i-trash"/></svg>';
        del.addEventListener("click", async () => {
          if (!(await askDelete("刪除這則留言？"))) return;
          try {
            await store.removeComment(c);
            removeCommentFromView(c);
            if (store.isAdmin) refreshReports();
          } catch (e) {
            showCommentError("刪除失敗：" + (e.message || e));
          }
        });
        li.append(del);
      }
      return li;
    })
  );
}
function renderCommentForm() {
  const needLogin = !!store?.requiresLogin && !store.user;
  $("comment-form").hidden = needLogin;
  $("comment-login").hidden = !needLogin;
  const nick = store?.user?.nickname;
  $("comment-input").placeholder = nick ? `以「${nick}」留言…` : "留言…";
}
function showCommentError(msg) {
  $("comment-error").textContent = msg;
  $("comment-error").hidden = !msg;
}
async function loadComments(photo) {
  commentsFor = photo.id;
  comments = [];
  showCommentError("");
  renderComments();
  renderCommentForm();
  if (!store?.listComments) return;
  try {
    const list = await store.listComments(photo);
    if (commentsFor !== photo.id) return; // 已經換成別張照片了
    comments = list;
    renderComments();
  } catch (e) {
    console.error(e);
  }
}
$("comment-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("comment-input");
  const body = input.value.trim().slice(0, 300);
  const photo = viewing;
  if (!body || !photo) return;
  if (!(await ensureNickname())) return;
  const btn = $("comment-send");
  btn.disabled = true;
  showCommentError("");
  try {
    const c = await store.addComment(photo, body);
    input.value = "";
    if (commentsFor === photo.id) {
      comments.push(c);
      renderComments();
      $("comment-list").lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  } catch (e2) {
    showCommentError("留言失敗：" + (e2.message || e2));
  } finally {
    btn.disabled = false;
  }
});
$("comment-login").addEventListener("click", () => signIn());

// ----- 只看同一個顯示名稱的照片 -----
let authorFilter = null;
const canFilter = (x) => !!($("author-filter") && x.userId && x.author?.trim() && x.author !== "匿名");
const sameAuthor = (p, x) => p.userId === x.userId && p.author === x.author;
const matchesFilter = (p) => !authorFilter || sameAuthor(p, authorFilter);
function personButton(content, x) {
  if (!canFilter(x)) return content;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "person";
  btn.setAttribute("aria-label", `${x.author} 的照片`);
  btn.append(content);
  btn.addEventListener("click", () => filterBy(x));
  return btn;
}
function filterBy(x) {
  if (!x || !canFilter(x)) return;
  const latest = photos.find((p) => sameAuthor(p, x));
  if (!latest) return toast("這個人還沒有照片");
  // 只記下當下的名字，避免個人資料變動時把不同署名串在一起。
  authorFilter = { userId: x.userId, author: x.author };
  viewer.close();
  $("gallery").hidden = true;
  galleryOnly = null;
  renderGallery();
  flyTo(latest, 3.2);
}
function clearFilter() {
  authorFilter = galleryOnly = null;
  renderGallery();
}
$("viewer-person")?.addEventListener("click", () => filterBy(viewing));
$("filter-clear")?.addEventListener("click", clearFilter);

// ----- 照片列表 -----
let galleryOnly = null; // 只列出某個地點的照片時：那些照片的 id
function renderGallery() {
  let all = authorFilter ? photos.filter(matchesFilter) : photos;
  if (authorFilter && !all.length) {
    authorFilter = galleryOnly = null;
    all = photos;
  }
  if ($("author-filter")) $("author-filter").hidden = !authorFilter;
  if (authorFilter) {
    $("filter-name").textContent = authorFilter.author;
    $("filter-avatar").src = all[0].avatar || "favicon.svg";
    $("filter-count").textContent = `${all.length} 張`;
  }
  let list = galleryOnly ? all.filter((p) => galleryOnly.has(p.id)) : all;
  if (galleryOnly && !list.length) {
    galleryOnly = null;
    list = all;
  }
  const here = !!galleryOnly;
  $("photo-count").textContent = all.length;
  const title = $("gallery-title"); // ?. ：舊版快取的 index.html 沒有這個 id
  if (title && authorFilter) {
    const name = document.createElement("span"), count = document.createElement("b");
    name.textContent = authorFilter.author;
    count.textContent = ` 的 ${list.length} 張照片`;
    title.replaceChildren(name, count);
  } else if (title) title.textContent = here ? `這裡有 ${list.length} 張照片` : "最新照片";
  $("gallery-empty").hidden = list.length > 0;
  $("gallery-list").replaceChildren(
    ...list.slice(0, 100).map((p) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.className = "g-row";
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = "";
      if (p.thumb) {
        img.src = p.thumb; // 小縮圖，省流量
        img.addEventListener("error", () => {
          img.src = p.url; // 舊照片還沒有縮圖：先用原圖，本人或管理員看到時順手補一張
          store.fixThumb(p);
        }, { once: true });
      } else img.src = p.url;
      const box = document.createElement("div");
      box.className = "g-text";
      const c = document.createElement("p");
      c.className = "g-caption";
      c.textContent = p.caption || "（沒有說明）";
      const m = document.createElement("p");
      m.className = "g-meta";
      const who = document.createElement("span");
      who.className = "g-author"; // 名字太長時縮成「…」，日期和時間一定看得到
      who.textContent = p.author || "匿名";
      const when = document.createElement("span");
      when.className = "g-when";
      when.textContent = ` · ${fmtWhen(p.createdAt)}`;
      m.append(who, when);
      box.append(c, m);
      b.append(img, box);
      b.addEventListener("click", () => {
        if (here) return openViewer(p); // 已經在那個地點了
        flyTo(p, 1.6);
        if (matchMedia("(max-width: 600px)").matches) $("gallery").hidden = true;
        setTimeout(() => {
          if (!picking && matchesFilter(p) && markers.has(p.id) && !document.querySelector("dialog[open]")) openViewer(p);
        }, 1500);
      });
      const s = document.createElement("button");
      s.type = "button";
      s.className = "icon-btn g-share";
      s.title = "複製連結";
      s.setAttribute("aria-label", "分享");
      s.innerHTML = '<svg class="ic"><use href="#i-share"/></svg>';
      s.addEventListener("click", () => copyLink(p));
      li.append(b, s);
      return li;
    })
  );
}
function addPhoto(p, pop) {
  if (photos.some((x) => x.id === p.id)) return;
  photos.push(p);
  photos.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  addMarker(p, pop);
  renderGallery();
}
function applyPhoto(next) {
  // 標記、列表按鈕和視窗都持有原物件，保留參照就不必重載照片或留言。
  const marker = markers.get(next.id);
  const photo = marker?.userData.hit.userData.photo || (viewing?.id === next.id ? viewing : null);
  if (!photo) return;
  const moved = photo.lat !== next.lat || photo.lon !== next.lon;
  const changed = moved || photo.caption !== next.caption || photo.author !== next.author || photo.avatar !== next.avatar;
  const pending = pendingLikes.get(photo.id);
  if (pending && next.likes !== photo.likes) pending.count = next.likes;
  Object.assign(photo, next);
  if (marker && moved) orient(marker, photo.lat, photo.lon);
  if (changed) renderGallery();
  if (viewing?.id === photo.id) {
    viewing = photo;
    if (changed) renderViewerMeta(photo);
    else renderLike();
  }
}
function removePhoto(id) {
  if (viewing?.id === id) {
    viewing = null;
    $("confirm-dialog")?.close();
    $("report-dialog")?.close();
    $("edit-dialog")?.close();
    if (picking && pickDialog === $("edit-dialog")) endPick();
    viewer.close();
  }
  photos = photos.filter((p) => p.id !== id);
  removeMarker(id);
  renderGallery();
}
function showGallery(only = null) {
  galleryOnly = only;
  renderGallery();
  $("gallery").hidden = false;
  $("gallery-list").scrollTop = 0;
}
$("btn-gallery").addEventListener("click", () => {
  if ($("gallery").hidden || galleryOnly) showGallery();
  else $("gallery").hidden = true;
});
document.querySelector("[data-close='gallery']").addEventListener("click", () => {
  $("gallery").hidden = true;
  galleryOnly = null;
});

// ----- 重新整理 -----
// 用 ?. ：瀏覽器若還快取著舊版 index.html（沒有這顆按鈕），也不會讓整支程式出錯
// 只用 location.reload() 的話，瀏覽器會沿用快取裡的 CSS/JS（GitHub Pages 讓檔案快取 10 分鐘），
// 所以先強制重新下載本站的網頁和程式檔，重新整理後一定是最新版。
$("btn-refresh")?.addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.classList.add("spinning");
  btn.disabled = true;
  const urls = new Set([location.pathname]);
  for (const r of performance.getEntriesByType("resource")) {
    const u = new URL(r.name);
    if (u.origin === location.origin && /\.(js|css|html)$/.test(u.pathname)) urls.add(u.pathname);
  }
  try {
    await Promise.race([
      Promise.all([...urls].map((u) => fetch(u, { cache: "reload" }))),
      new Promise((r) => setTimeout(r, 5000)), // 網路很慢也不要卡住
    ]);
  } catch {}
  location.reload();
});

// ----- 搜尋地點 -----
const searchDialog = $("search-dialog"), searchInput = $("search-input");
let searchRequest = 0, selectedPlace = -1, composing = false;
function sizeSearch() {
  if (!searchDialog?.open) return;
  // Android 的鍵盤通常只縮小可見區域，版面高度不會變。
  const height = window.visualViewport?.height || innerHeight;
  searchDialog.style.setProperty("--available", `${Math.max(60, height - 146)}px`);
}
window.visualViewport?.addEventListener("resize", sizeSearch);
$("btn-search")?.addEventListener("click", () => {
  if (!searchDialog) return;
  $("gallery").hidden = true;
  searchInput.value = "";
  searchDialog.showModal();
  searchInput.focus();
  sizeSearch();
  findPlaces(false);
});
searchDialog?.addEventListener("close", () => { searchRequest++; composing = false; });
function addPlace(place) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = place.name;
  if (place.detail) {
    const detail = document.createElement("small");
    detail.className = "muted";
    detail.textContent = place.detail;
    btn.append(detail);
  }
  btn.addEventListener("click", () => {
    searchDialog.close();
    flyTo(place, place.dist);
  });
  $("search-results").append(btn);
}
async function findPlaces(online) {
  const request = ++searchRequest;
  const q = searchInput.value.trim();
  selectedPlace = -1;
  $("search-results").replaceChildren();
  $("search-credit").hidden = true;
  const status = $("search-status");
  status.textContent = q ? "搜尋中…" : "";
  if (!q) return;
  try {
    // 延後載入，地名模組還沒部署好時，地球和照片仍可使用。
    const { searchPlaces, searchOnline } = await import("./places.js");
    if (request !== searchRequest) return;
    const places = await searchPlaces(q);
    if (request !== searchRequest) return;
    places.forEach(addPlace);
    if (online) {
      const more = await searchOnline(q);
      if (request !== searchRequest) return;
      for (const p of more) {
        // 內建清單已經有的不重複：同名又很近，或座標幾乎一樣
        const same = (x) => {
          const d = Math.max(Math.abs(x.lat - p.lat), Math.abs(x.lon - p.lon));
          return d < 0.001 || (d < 0.2 && x.name.replace(/臺/g, "台") === p.name.replace(/臺/g, "台"));
        };
        if (places.some(same)) continue;
        places.push(p);
        addPlace(p);
      }
      $("search-credit").hidden = !more.length;
    }
    status.textContent = places.length ? "" : "找不到";
  } catch (e) {
    if (request === searchRequest) status.textContent = e instanceof TypeError ? "搜尋失敗" : e.message;
  }
}
searchInput?.addEventListener("compositionstart", () => { composing = true; searchRequest++; });
searchInput?.addEventListener("compositionend", () => { composing = false; findPlaces(false); });
searchInput?.addEventListener("input", (e) => {
  if (!e.isComposing && !composing) findPlaces(false);
});
searchInput?.addEventListener("keydown", (e) => {
  if (e.isComposing || composing || e.keyCode === 229) return;
  const results = $("search-results").children;
  if (e.key === "Enter" && selectedPlace >= 0) {
    e.preventDefault();
    results[selectedPlace]?.click();
  }
  if (!results.length || !["ArrowDown", "ArrowUp"].includes(e.key)) return;
  e.preventDefault();
  results[selectedPlace]?.classList.remove("active");
  const down = e.key === "ArrowDown";
  selectedPlace = selectedPlace < 0 ? (down ? 0 : results.length - 1)
    : (selectedPlace + (down ? 1 : -1) + results.length) % results.length;
  results[selectedPlace].classList.add("active");
  results[selectedPlace].scrollIntoView({ block: "nearest" });
});
$("search-form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!composing) findPlaces(true);
});

// ----- 上傳 -----
const dialog = $("upload-dialog");
let file = null;
let loc = null;
let photoGps = null, fromFiles = false, retryGps = false, gpsRequest = 0;
let locationRequest = 0, photoSource = false;
function gpsNote(text = "") {
  const note = $("gps-note");
  if (!note) return;
  note.textContent = text;
  note.hidden = !text;
}

function setLoc(l, source) {
  locationRequest++;
  photoSource = source === "照片拍攝位置";
  gpsNote();
  loc = l ? { lat: round2(l.lat), lon: round2(l.lon) } : null;
  const el = $("loc-text");
  el.textContent = loc ? `${fmtLatLon(loc)}（${source}）` : "尚未選擇位置";
  el.classList.toggle("ok", !!loc);
  if (loc && (dialog.open || pickDialog === dialog)) placePick(loc);
  else pickMarker.visible = false;
}

function resetUpload() {
  file = null;
  gpsRequest++;
  photoGps = null;
  if ($("loc-photo")) $("loc-photo").disabled = false;
  setLoc(null);
  const prev = $("preview");
  if (prev.src) URL.revokeObjectURL(prev.src);
  prev.hidden = true;
  prev.removeAttribute("src");
  $("dropzone-text").hidden = false;
  $("caption").value = "";
  $("file-input").value = "";
  $("upload-error").hidden = true;
}

$("btn-upload").addEventListener("click", () => {
  if (!store) return toast("還在載入，請稍等一下");
  if (store.requiresLogin && !store.user) return askLogin("上傳");
  const nick = store.user?.nickname || "";
  $("author").value = "";
  $("author").placeholder = nick || (store.shared ? "" : "匿名");
  $("author-hint").textContent = nick ? `沒填的話會用你的暱稱「${nick}」` : store.shared ? "" : "沒填就顯示「匿名」";
  dialog.showModal();
  if (loc) placePick(loc);
});
dialog.addEventListener("close", () => { if (!picking && !dialog.open) pickMarker.visible = false; });

async function chooseFile(f, original = false, requestedGps = false) {
  if (!f || !f.type.startsWith("image/")) return toast("請選擇圖片檔");
  file = f;
  photoGps = null;
  fromFiles = original;
  retryGps = false;
  gpsNote();
  if (photoSource) setLoc(null);
  const request = ++gpsRequest, position = ++locationRequest;
  if ($("loc-photo")) $("loc-photo").disabled = true;
  const prev = $("preview");
  if (prev.src) URL.revokeObjectURL(prev.src);
  prev.src = URL.createObjectURL(f);
  prev.hidden = false;
  $("dropzone-text").hidden = true;
  const gps = await readGps(f).catch(() => null);
  if (request !== gpsRequest) return;
  if ($("loc-photo")) $("loc-photo").disabled = false;
  photoGps = gps;
  if (position !== locationRequest) return; // 等待期間可能已手動選了位置
  if (gps) setLoc(gps, "照片拍攝位置");
  else if (original || !/Android/i.test(navigator.userAgent)) gpsNote("這張照片沒有拍攝位置");
  else if (requestedGps) showAndroidHint();
}
function showAndroidHint() {
  retryGps = true;
  gpsNote("相簿選的照片會被 Android 拿掉位置。再按一次，從檔案裡選同一張");
}
let requestingGps = false;
$("file-input").addEventListener("cancel", () => (requestingGps = false));
$("dropzone").addEventListener("click", (e) => {
  if (e.target !== $("file-input")) requestingGps = false;
});
for (const id of ["file-input", "original-file"]) {
  $(id)?.addEventListener("change", (e) => {
    const f = e.target.files[0];
    e.target.value = ""; // 允許再選同一張
    if (f) chooseFile(f, id === "original-file", requestingGps);
    requestingGps = false;
  });
}
$("loc-photo")?.addEventListener("click", () => {
  if (!file) {
    requestingGps = true;
    return $("file-input").click();
  }
  if (photoGps) return setLoc(photoGps, "照片拍攝位置");
  if (/Android/i.test(navigator.userAgent) && !fromFiles) {
    if (retryGps) return $("original-file")?.click();
    return showAndroidHint();
  }
  gpsNote("這張照片沒有拍攝位置");
});
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  chooseFile(e.dataTransfer.files[0]);
});

// ----- 編輯和選位置 -----
const editDialog = $("edit-dialog");
let editing = null, editLoc = null, pickDialog = null;
function setEditLoc(l) {
  editLoc = { lat: round2(l.lat), lon: round2(l.lon) };
  $("edit-loc").textContent = fmtLatLon(editLoc);
  placePick(editLoc);
}
$("viewer-edit")?.addEventListener("click", () => {
  if (!viewing || !store?.canEdit?.(viewing) || !editDialog) return;
  editing = viewing;
  editLoc = { lat: editing.lat, lon: editing.lon };
  $("edit-caption").value = editing.caption || "";
  $("edit-loc").textContent = fmtLatLon(editLoc);
  editDialog.showModal();
});
editDialog?.addEventListener("close", () => {
  if (picking || editDialog.open) return;
  locationRequest++;
  editing = null;
  pickMarker.visible = false;
});
$("edit-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const photo = editing, btn = $("edit-save");
  if (!photo || btn.disabled) return;
  btn.disabled = true;
  try {
    const saved = await store.update?.(photo, { caption: $("edit-caption").value.trim().slice(0, 280), ...editLoc });
    if (!saved) return;
    applyPhoto(saved);
    if (photo === editing) editDialog.close();
    toast("已儲存");
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});
async function locateFor(target) {
  const request = ++locationRequest;
  try {
    const l = await getPosition();
    if (request !== locationRequest || !target.open) return;
    if (target === dialog) setLoc(l, "目前位置");
    else setEditLoc(l);
    placeMe(l);
  } catch (e) {
    if (request === locationRequest) toast(e.message);
  }
}
$("loc-gps").addEventListener("click", () => locateFor(dialog));
$("edit-gps")?.addEventListener("click", () => locateFor(editDialog));

function beginPick(target) {
  locationRequest++;
  picking = true;
  pickDialog = target;
  target.close();
  $("gallery").hidden = true;
  if (target === editDialog) {
    viewer.close();
    placePick(editLoc);
    flyTo(editLoc);
  }
  document.body.classList.add("picking");
  $("pick-hint").hidden = false;
}
$("loc-pick").addEventListener("click", () => beginPick(dialog));
$("edit-pick")?.addEventListener("click", () => beginPick(editDialog));
function endPick() {
  const target = pickDialog;
  pickDialog = null;
  picking = false;
  document.body.classList.remove("picking");
  $("pick-hint").hidden = true;
  if (target === editDialog) {
    if (!viewing) {
      pickMarker.visible = false;
      editing = null;
      return;
    }
    viewer.showModal();
  }
  target?.showModal();
}
function finishPick(l) {
  if (pickDialog === editDialog) setEditLoc(l);
  else setLoc(l, "在地球上點選");
  endPick();
}
$("pick-cancel").addEventListener("click", endPick);
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !picking || searchDialog?.open || e.isComposing) return;
  e.preventDefault();
  endPick();
});

$("upload-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("upload-error");
  err.hidden = true;
  if (!file) { err.textContent = "請先選擇一張照片"; err.hidden = false; return; }
  if (!loc) { err.textContent = "請選擇照片的位置"; err.hidden = false; return; }
  if (!$("author").value.trim() && !(await ensureNickname())) return;
  const btn = $("upload-submit");
  btn.disabled = true;
  btn.textContent = "壓縮中…";
  try {
    const blob = await compressImage(file, store.shared ? {} : { maxEdge: 1280, quality: 0.8 }); // 示範模式空間很小
    const thumb = store.shared ? await makeThumb(blob).catch(() => null) : null;
    btn.textContent = "上傳中…";
    // 顯示名稱沒填 → 用暱稱
    const author = ($("author").value.trim() || store.user?.nickname || "").slice(0, 40);
    const photo = await store.add({ blob, thumb, lat: loc.lat, lon: loc.lon, caption: $("caption").value.trim().slice(0, 280), author });
    addPhoto(photo, true);
    const at = { ...loc };
    dialog.close();
    resetUpload();
    flyTo(at, 1.7);
    toast(store.shared ? "上傳成功，大家都看得到了！" : "已加到地球上（示範模式：只有你看得到）");
  } catch (e2) {
    console.error(e2);
    err.textContent = "上傳失敗：" + (e2.message || e2);
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "上傳到地球";
  }
});

// ---------- 啟動 ----------
requestAnimationFrame(frame);
// 別人分享的連結（?p=照片 id）：載入後飛到那張照片並打開
const sharedId = new URLSearchParams(location.search).get("p");
if (sharedId) history.replaceState(null, "", location.pathname);
(async () => {
  try {
    await loadedAll;
  } catch (e) {
    toast(e.message, 8000);
  }
  $("loading").classList.add("done");
  try {
    store = await createStore();
    if (!store.shared) {
      const b = $("mode-banner");
      b.textContent = "示範模式：照片只存在這台裝置";
      b.title = "在 config.js 設定 Supabase 後，大家就能互相看到照片";
      b.hidden = false;
    }
    // Google 登入回來時網址會帶 ?code=…，處理完就清掉
    if (new URLSearchParams(location.search).has("code")) history.replaceState(null, "", location.pathname);
    store.onAuthChange(() => renderAccount());
    renderAccount();
    (await store.list()).forEach((p) => addPhoto(p, false));
    if (sharedId) {
      const p = photos.find((x) => x.id === sharedId);
      if (p) {
        flyTo(p, 1.6);
        setTimeout(() => {
          if (!picking && markers.has(p.id) && !document.querySelector("dialog[open]")) openViewer(p);
        }, 1500);
      } else toast("這張照片已經被刪除了");
    }
    store.subscribe({ onInsert: (p) => addPhoto(p, true), onDelete: removePhoto, onUpdate: applyPhoto });
  } catch (e) {
    console.error(e);
    toast("讀取照片失敗：" + (e.message || e), 8000);
  }
})();
