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
manager.onProgress = (_url, loaded, total) => ($("loading-pct").textContent = `${Math.round((loaded / total) * 100)}%`);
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
      varying vec2 vUv; varying vec3 vN; varying vec3 vP;
      void main() {
        vec3 n = normalize(vN);
        vec3 v = normalize(cameraPosition - vP);
        float mu = dot(n, sunDir);

        vec3 day = texture2D(dayMap, vUv).rgb;
        float ocean = texture2D(oceanMap, vUv).r;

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
        float city = max(texture2D(nightMap, vUv).r - 0.01, 0.0);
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
  return { L, deg, cols, col0, row0, totalCols, key: `${L}/${col0}/${row0}/${cols}` };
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
  const day = make(), mask = make();
  const dctx = day.getContext("2d"), mctx = mask.getContext("2d");
  const jobs = [];
  for (let i = 0; i < t.cols; i++)
    for (let j = 0; j < ROWS; j++) {
      const col = (t.col0 + i) % t.totalCols, row = t.row0 + j;
      // 某塊載入失敗就留透明，著色器會在那裡改用原本的貼圖
      jobs.push(tileImage(`${GIBS}/BlueMarble_NextGeneration/default/500m/${t.L}/${row}/${col}.jpeg`).then((img) => dctx.drawImage(img, i * TILE, j * TILE), () => {}));
      jobs.push(tileImage(`${GIBS}/OSM_Land_Water_Map/default/250m/${t.L}/${row}/${col}.png`).then((img) => mctx.drawImage(img, i * TILE, j * TILE), () => {}));
    }
  Promise.all(jobs).then(() => {
    if (id !== detail.reqId) return; // 已經換到別的地方了
    const tex = (c, srgb) => {
      const x = new THREE.CanvasTexture(c);
      x.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      x.anisotropy = aniso;
      return x;
    };
    const old = [eu.detailDay.value, eu.detailMask.value];
    eu.detailDay.value = tex(day, true);
    eu.detailMask.value = tex(mask, false);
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

// ---------- 太陽 ----------
// 以畫面高度的一半為 1，維持固定視角大小
const SUN_RADIUS = 0.014;
const SUN_HALO = 0.48;

const sunGeometry = new THREE.PlaneGeometry(2, 2);

function makeSunLayer(depthTest, renderOrder) {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      uCenter: { value: new THREE.Vector2() },
      uAspect: { value: 1 },
      uDepth: { value: 1 },
      uRadius: { value: SUN_RADIUS },
      uHalo: { value: SUN_HALO },
      uEarth: { value: 1 },
      uOpacity: { value: 0 },
      uEdge: { value: 0 },
      uEclipse: { value: 1 },
    },
    vertexShader: `
      uniform vec2 uCenter;
      uniform float uAspect;
      uniform float uDepth;
      uniform float uHalo;

      varying vec2 vOffset;
      varying vec2 vScreen;

      void main() {
        vOffset = position.xy * uHalo;
        vScreen = uCenter + vOffset;

        vec2 ndc = vec2(vScreen.x / uAspect, vScreen.y);

        // 直接定位於畫面，保留正確的深度
        vec4 clip = projectionMatrix * vec4(0.0, 0.0, -uDepth, 1.0);
        clip.xy = ndc * clip.w;
        gl_Position = clip;
      }
    `,
    fragmentShader: `
      uniform float uRadius;
      uniform float uHalo;
      uniform float uEarth;
      uniform float uOpacity;
      uniform float uEdge;
      uniform float uEclipse;

      varying vec2 vOffset;
      varying vec2 vScreen;

      // 固定於感光面的微量抖色，減少暗部色階
      float dither(vec2 p) {
        return fract(52.9829189 * fract(dot(
          p, vec2(0.06711056, 0.00583715)
        )));
      }

      void main() {
        float r = length(vOffset);
        if (r >= uHalo) discard;

        float x = r / uRadius;
        float aa = max(fwidth(x), 0.025);

        // 過曝的太陽圓盤與柔和邊緣
        float disk = 1.0 - smoothstep(
          0.93 - aa, 1.07 + aa, x
        );

        // 鏡頭散射：近端柔光與遠端低強度光暈
        float nearGlow = 0.68 * exp(-0.88 * x);
        float bloom = 0.32 / (1.0 + 0.22 * x * x);
        float veil = 0.075 / (1.0 + 0.018 * x * x);

        // 微弱的光圈繞射，固定於鏡頭方向
        vec2 p = vOffset / uRadius;
        vec2 q = mat2(
           0.978148, 0.207912,
          -0.207912, 0.978148
        ) * p;

        float axis = min(abs(q.x), abs(q.y));
        float width = 0.095 + 0.012 * x;
        float diffraction = 0.055
          * exp(-axis / width)
          * exp(-0.24 * x)
          * smoothstep(0.8, 1.6, x);

        // 僅在外圍帶一點暖色
        vec3 white = vec3(1.0);
        vec3 warm = vec3(1.0, 0.944, 0.858);
        vec3 tint = mix(white, warm, smoothstep(2.0, 13.0, x));

        float falloff = 1.0 - smoothstep(0.62, 1.0, r / uHalo);

        vec3 core = white * (1.38 * disk);
        vec3 glare = (
          white * nearGlow +
          tint * (bloom + veil) +
          white * diffraction
        ) * falloff;

        // 避免光暈覆蓋地表
        float limb = length(vScreen) - uEarth;
        float outside = smoothstep(-0.002, 0.018, limb);

        // 手機滿版時，只保留靠近光源的局部亮光
        float edgeCore = 1.0 - smoothstep(1.2, 2.8, x);
        float edgeGlow = exp(-0.48 * x);

        float coreMask = mix(outside, 1.0, uEdge * edgeCore);
        float glowMask = mix(outside, 1.0, uEdge * edgeGlow);

        // 日食時，隨可見光源面積減弱鏡頭散射
        vec3 light = core * coreMask
          + glare * glowMask * uEclipse;

        // 直接輸出顯示亮度，不經 AgX 壓縮
        light = min(light, vec3(1.0)) * uOpacity;

        float noise = (dither(gl_FragCoord.xy) - 0.5) / 255.0;
        float strength = smoothstep(0.0, 0.012, light.r);
        light += vec3(noise * strength);

        gl_FragColor = vec4(max(light, vec3(0.0)), 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(sunGeometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = renderOrder;
  mesh.visible = false;
  scene.add(mesh);

  return mesh;
}

// 前層處理畫面邊緣，後層由地球遮擋
const sunFront = makeSunLayer(false, 10);
const sunBack = makeSunLayer(true, 0);

const sunTmp = {
  v: new THREE.Vector3(),
  right: new THREE.Vector3(),
  up: new THREE.Vector3(),
  ux: 1,
  uy: 0,
};

function updateSunSprite(dt) {
  const { v, right, up } = sunTmp;
  const C = camera.position.length();

  v.copy(camera.position).divideScalar(C);

  const cosG = THREE.MathUtils.clamp(sunDir.dot(v), -1, 1);
  const g = Math.acos(cosG);
  const sinG = Math.sqrt(Math.max(0, 1 - cosG * cosG));

  // 太陽在畫面上的方向
  right.set(1, 0, 0).applyQuaternion(camera.quaternion);
  up.set(0, 1, 0).applyQuaternion(camera.quaternion);

  const ux = sunDir.dot(right);
  const uy = sunDir.dot(up);
  const ul = Math.hypot(ux, uy);

  if (ul > 1e-4) {
    sunTmp.ux = ux / ul;
    sunTmp.uy = uy / ul;
  }

  const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
  const a = camera.aspect;

  // 地球輪廓的實際投影半徑
  const earth = R / (Math.sqrt(Math.max(C * C - R * R, 1e-6)) * tanHalf);

  // 光源位於大氣層外側，轉到背面時逐漸進入地球輪廓
  const limb = 1.04 * R / (
    Math.sqrt(Math.max(C * C - 1.04 * 1.04 * R * R, 1e-6)) * tanHalf
  );

  const distance = 1.3 * limb * (cosG < 0 ? sinG : 1);

  let x = sunTmp.ux * distance;
  let y = sunTmp.uy * distance;

  // 窄螢幕保留完整的光源中心
  const inset = SUN_RADIUS * 1.65;
  const fit = Math.min(
    1,
    Math.max(a - inset, inset) / Math.max(Math.abs(x), 1e-6),
    (1 - inset) / Math.max(Math.abs(y), 1e-6)
  );

  x *= fit;
  y *= fit;

  const projected = Math.hypot(x, y);

  // 正對白晝面時淡出
  const vis = cosG > 0
    ? THREE.MathUtils.smoothstep(sinG, 0.15, 0.4)
    : 1;

  const back = THREE.MathUtils.smoothstep(g, 1.75, 2.05);

  // 畫面容不下地球時，允許光源停在邊緣
  const edge = THREE.MathUtils.smoothstep(1 - fit, 0, 0.045);

  // 依太陽圓盤露出比例估算散射亮度
  const separation = (projected - earth) / SUN_RADIUS;
  const t = THREE.MathUtils.clamp(separation, -1, 1);
  const visibleDisk = (
    Math.acos(-t) + t * Math.sqrt(Math.max(0, 1 - t * t))
  ) / Math.PI;

  // 全食附近僅留少量繞過地球邊緣的光
  const leak = 0.045 * Math.exp(-Math.max(0, -separation) * 0.32);
  const eclipse = Math.min(1, Math.sqrt(visibleDisk) + leak);

  const frontWeight = vis * (1 - back);
  const backWeight = vis * back;

  sunFront.visible = frontWeight > 0.001;
  sunBack.visible = backWeight > 0.001 && projected + SUN_HALO > earth;

  if (sunFront.visible) {
    const u = sunFront.material.uniforms;
    u.uCenter.value.set(x, y);
    u.uAspect.value = a;
    u.uDepth.value = C + 3;
    u.uEarth.value = earth;
    u.uOpacity.value = frontWeight;
    u.uEdge.value = edge;
    u.uEclipse.value = 1;
  }

  if (sunBack.visible) {
    const u = sunBack.material.uniforms;
    u.uCenter.value.set(x, y);
    u.uAspect.value = a;
    u.uDepth.value = C + 3;
    u.uEarth.value = earth;
    u.uOpacity.value = backWeight;
    u.uEdge.value = 0;
    u.uEclipse.value = eclipse;
  }
}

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
    g.visible = true;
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
  return raycaster.intersectObjects([earth, ...activeHits], false)[0] || null;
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
  updateSunSprite(dt);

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
function toast(msg, ms = 3200) {
  const el = $("toast");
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
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); }); // 點背景關閉
  d.querySelector("[data-close-dialog]")?.addEventListener("click", () => d.close());
}

// ----- 帳號（Google 登入） -----
function renderAccount() {
  if (!store?.requiresLogin) return;
  $("account").hidden = false;
  const u = store.user;
  $("btn-signin").hidden = !!u;
  $("me-chip").hidden = !u;
  if (u) {
    $("me-name").textContent = u.name;
    $("me-avatar").src = u.avatar || "favicon.svg";
  }
  if (viewer.open) {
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
$("btn-profile").addEventListener("click", () => {
  const u = store?.user;
  if (!u) return;
  // 以前的版本把顯示名稱存在這台瀏覽器；還沒設暱稱的話先帶入它
  $("nickname").value = u.nickname || localStorage.getItem("fanterra.author") || "";
  $("profile-error").hidden = true;
  profileDialog.showModal();
});
$("profile-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("profile-save");
  const nickname = $("nickname").value.trim().slice(0, 40);
  btn.disabled = true;
  try {
    await store.setNickname(nickname);
    localStorage.removeItem("fanterra.author");
    profileDialog.close();
    toast(nickname ? `暱稱已設為「${nickname}」` : "已清除暱稱");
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
  viewing = photo;
  // 先藏起上一張，等新照片載入後淡入
  viewerImg.classList.remove("loaded");
  viewerImg.parentElement.classList.add("loading");
  viewerImg.src = photo.url;
  $("viewer-caption").textContent = photo.caption || "（沒有說明）";
  $("viewer-author").textContent = photo.author || "匿名";
  $("viewer-avatar").hidden = !photo.avatar;
  if (photo.avatar) $("viewer-avatar").src = photo.avatar;
  $("viewer-date").textContent = new Date(photo.createdAt).toLocaleString("zh-TW", { dateStyle: "medium", timeStyle: "short" });
  $("viewer-loc").textContent = fmtLatLon(photo);
  $("viewer-delete").hidden = !store?.canDelete(photo);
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
$("viewer-delete").addEventListener("click", async () => {
  const others = viewing && store?.user && viewing.userId && viewing.userId !== store.user.id;
  if (!viewing || !confirm(others ? "這不是你的照片。確定要刪除嗎？" : "確定要刪除這張照片嗎？")) return;
  try {
    await store.remove(viewing);
    removePhoto(viewing.id);
    viewer.close();
    toast("已刪除");
  } catch (e) {
    toast("刪除失敗：" + (e.message || e), 6000);
  }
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
      head.append(name, timeAgo(c.createdAt));
      const text = document.createElement("p");
      text.className = "c-text";
      text.textContent = c.body;
      main.append(head, text);
      li.append(img, main);
      if (photo && store?.canDeleteComment(c, photo)) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "icon-btn c-del";
        del.title = "刪除留言";
        del.setAttribute("aria-label", "刪除留言");
        del.innerHTML = '<svg class="ic"><use href="#i-trash"/></svg>';
        del.addEventListener("click", async () => {
          if (!confirm("確定要刪除這則留言嗎？")) return;
          try {
            await store.removeComment(c);
            comments = comments.filter((x) => x.id !== c.id);
            renderComments();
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
  $("comment-input").placeholder = nick ? `以「${nick}」留言…` : store?.user ? "匿名留言…" : "留言…";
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

// ----- 照片列表 -----
let galleryOnly = null; // 只列出某個地點的照片時：那些照片的 id
function renderGallery() {
  let list = galleryOnly ? photos.filter((p) => galleryOnly.has(p.id)) : photos;
  if (galleryOnly && !list.length) {
    galleryOnly = null;
    list = photos;
  }
  const here = !!galleryOnly;
  $("photo-count").textContent = photos.length;
  const title = $("gallery-title"); // ?. ：舊版快取的 index.html 沒有這個 id
  if (title) title.textContent = here ? `這裡有 ${list.length} 張照片` : "最新照片";
  $("gallery-empty").hidden = list.length > 0;
  $("gallery-list").replaceChildren(
    ...list.slice(0, 100).map((p) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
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
      m.textContent = `${p.author || "匿名"} · ${new Date(p.createdAt).toLocaleDateString("zh-TW")}`;
      box.append(c, m);
      b.append(img, box);
      b.addEventListener("click", () => {
        if (here) return openViewer(p); // 已經在那個地點了
        flyTo(p, 1.6);
        if (matchMedia("(max-width: 600px)").matches) $("gallery").hidden = true;
        setTimeout(() => openViewer(p), 1500);
      });
      li.append(b);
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
function removePhoto(id) {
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

// ----- 上傳 -----
const dialog = $("upload-dialog");
let file = null;
let loc = null;

function setLoc(l, source) {
  loc = l ? { lat: round2(l.lat), lon: round2(l.lon) } : null;
  const el = $("loc-text");
  el.textContent = loc ? `${fmtLatLon(loc)}（${source}）` : "尚未選擇位置";
  el.classList.toggle("ok", !!loc);
  if (loc) placePick(loc);
  else pickMarker.visible = false;
}

function resetUpload() {
  file = null;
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
  if (store.requiresLogin && !store.user) return $("login-dialog").showModal();
  const nick = store.user?.nickname || "";
  $("author").value = "";
  $("author").placeholder = nick || "匿名";
  $("author-hint").textContent = nick ? `沒填的話會用你的暱稱「${nick}」` : store.user ? "沒填就顯示「匿名」。點右上角的頭像可以設定暱稱" : "沒填就顯示「匿名」";
  dialog.showModal();
});
dialog.addEventListener("close", () => { if (!picking) pickMarker.visible = false; });

async function chooseFile(f) {
  if (!f || !f.type.startsWith("image/")) return toast("請選擇圖片檔");
  file = f;
  const prev = $("preview");
  if (prev.src) URL.revokeObjectURL(prev.src);
  prev.src = URL.createObjectURL(f);
  prev.hidden = false;
  $("dropzone-text").hidden = true;
  const gps = await readGps(f);
  if (gps) setLoc(gps, "照片內的 GPS");
}
$("file-input").addEventListener("change", (e) => chooseFile(e.target.files[0]));
const dz = $("dropzone");
dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  dz.classList.remove("drag");
  chooseFile(e.dataTransfer.files[0]);
});

$("loc-gps").addEventListener("click", async () => {
  try {
    const l = await getPosition();
    setLoc(l, "目前位置");
    placeMe(l);
  } catch (e) {
    toast(e.message);
  }
});

$("loc-pick").addEventListener("click", () => {
  picking = true;
  dialog.close();
  document.body.classList.add("picking");
  $("pick-hint").hidden = false;
});
function endPick() {
  picking = false;
  document.body.classList.remove("picking");
  $("pick-hint").hidden = true;
  dialog.showModal();
}
function finishPick(l) {
  setLoc(l, "在地球上點選");
  endPick();
}
$("pick-cancel").addEventListener("click", endPick);
addEventListener("keydown", (e) => { if (e.key === "Escape" && picking) endPick(); });

$("upload-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("upload-error");
  err.hidden = true;
  if (!file) { err.textContent = "請先選擇一張照片"; err.hidden = false; return; }
  if (!loc) { err.textContent = "請選擇照片的位置"; err.hidden = false; return; }
  const btn = $("upload-submit");
  btn.disabled = true;
  btn.textContent = "壓縮中…";
  try {
    const blob = await compressImage(file, store.shared ? {} : { maxEdge: 1280, quality: 0.8 }); // 示範模式空間很小
    const thumb = store.shared ? await makeThumb(blob).catch(() => null) : null;
    btn.textContent = "上傳中…";
    // 顯示名稱沒填 → 用暱稱 → 都沒有就是匿名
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
    store.subscribe({ onInsert: (p) => addPhoto(p, true), onDelete: (id) => removePhoto(id) });
  } catch (e) {
    console.error(e);
    toast("讀取照片失敗：" + (e.message || e), 8000);
  }
})();
