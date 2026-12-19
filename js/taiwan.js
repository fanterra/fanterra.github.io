// 拉近台灣時的縣市界線、鄉鎮市區界線和縣市名稱
// 界線來自內政部國土測繪中心的開放資料（data/taiwan.json），鏡頭第一次靠近台灣時才下載。
import * as THREE from "three";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";

const CENTER = [23.7, 120.6];
// [名稱, 緯度, 經度]：排在前面的優先顯示，跟前面的疊到就先不顯示，拉近才出現。
// 位置大多是縣市的中心；縣和市靠太近的（嘉義、新竹、基隆）稍微挪開，拉到最近時每個都看得到。
const LABELS = [
  ["台北市", 25.08, 121.55], ["高雄市", 23.02, 120.64], ["台中市", 24.23, 120.9], ["台南市", 23.15, 120.31],
  ["花蓮縣", 23.75, 121.38], ["台東縣", 22.87, 121.03], ["新北市", 24.9, 121.63], ["桃園市", 24.91, 121.28],
  ["屏東縣", 22.45, 120.65], ["宜蘭縣", 24.57, 121.63], ["南投縣", 23.84, 120.98], ["澎湖縣", 23.57, 119.6],
  ["金門縣", 24.45, 118.37], ["連江縣", 26.16, 119.94], ["苗栗縣", 24.49, 120.92], ["彰化縣", 23.96, 120.46],
  ["雲林縣", 23.69, 120.37], ["新竹縣", 24.66, 121.15], ["嘉義縣", 23.36, 120.63], ["基隆市", 25.2, 121.78],
  ["新竹市", 24.81, 120.91], ["嘉義市", 23.48, 120.45],
];
const LABEL_PX = 12.5;

export function createTaiwan({ scene, camera, toVec }) {
  const root = new THREE.Group();
  root.visible = false;
  scene.add(root);
  const center = toVec(...CENTER, 1);
  const lines = [];
  const labels = [];
  let state = "idle"; // idle → loading → ready
  let retryAt = 0;

  function addLines(list, { width, opacity, from, to }) {
    const pos = [];
    for (const p of list)
      for (let i = 0; i + 3 < p.length; i += 2) {
        const a = toVec(p[i + 1], p[i], 1.0012), b = toVec(p[i + 3], p[i + 2], 1.0012);
        pos.push(a.x, a.y, a.z, b.x, b.y, b.z);
      }
    const m = new LineMaterial({ color: 0xffffff, linewidth: width, transparent: true, opacity: 0, depthWrite: false, toneMapped: false });
    const l = new LineSegments2(new LineSegmentsGeometry().setPositions(pos), m);
    l.renderOrder = 1; // 畫在雲上面、照片標記的數字下面
    root.add(l);
    lines.push({ l, m, opacity, from, to });
  }

  function addLabel([text, lat, lon]) {
    const k = 3; // 用 3 倍解析度畫字，高解析螢幕也清楚
    const c = document.createElement("canvas");
    const x = c.getContext("2d");
    const font = `600 ${LABEL_PX * k}px system-ui, "Noto Sans TC", "Microsoft JhengHei", sans-serif`;
    x.font = font;
    const w = Math.ceil(x.measureText(text).width / k) + 6, h = Math.ceil(LABEL_PX * 1.5);
    c.width = w * k;
    c.height = h * k;
    x.font = font;
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.lineJoin = "round";
    x.lineWidth = 3.2 * k;
    x.strokeStyle = "rgba(2, 6, 16, .8)";
    x.strokeText(text, c.width / 2, c.height / 2);
    x.fillStyle = "#fff";
    x.fillText(text, c.width / 2, c.height / 2);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, sizeAttenuation: false, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
    s.position.copy(toVec(lat, lon, 1.004));
    s.renderOrder = 1.5;
    root.add(s);
    labels.push({ s, w, h, show: false });
  }

  async function load() {
    state = "loading";
    try {
      const res = await fetch(new URL("../data/taiwan.json", import.meta.url));
      if (!res.ok) throw new Error(res.status);
      const d = await res.json();
      // from → to：鏡頭離地心多遠時開始出現、完全出現
      addLines(d.town, { width: 1, opacity: 0.2, from: 1.26, to: 1.17 });
      addLines(d.coast, { width: 1.1, opacity: 0.4, from: 1.55, to: 1.4 });
      addLines(d.county, { width: 1.5, opacity: 0.7, from: 1.55, to: 1.4 });
      LABELS.forEach(addLabel);
      state = "ready";
    } catch (e) {
      console.error(e);
      state = "idle";
      retryAt = performance.now() + 15000;
    }
  }

  const v = new THREE.Vector3();
  const boxes = [];
  let timer = 1;
  function layout(dist) {
    boxes.length = 0;
    for (const L of labels) {
      v.copy(L.s.position).project(camera);
      const x = ((v.x + 1) / 2) * innerWidth, y = ((1 - v.y) / 2) * innerHeight;
      L.show = dist < 1.36 && !boxes.some((b) => Math.abs(b.x - x) < (b.w + L.w) / 2 - 2 && Math.abs(b.y - y) < (b.h + L.h) / 2 - 2);
      if (L.show) boxes.push({ x, y, w: L.w, h: L.h });
    }
  }

  return {
    update(dt) {
      const dist = camera.position.length();
      const close = dist < 1.6 && camera.position.dot(center) / dist > 0.9; // 看著台灣附近（約 25 度內）
      if (close && state === "idle" && performance.now() > retryAt) load();
      root.visible = close && state === "ready";
      if (!root.visible) return;
      for (const { l, m, opacity, from, to } of lines) {
        m.opacity = opacity * THREE.MathUtils.clamp((from - dist) / (from - to), 0, 1);
        l.visible = m.opacity > 0.01;
      }
      if ((timer += dt) > 0.12) {
        timer = 0;
        layout(dist);
      }
      const px = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / innerHeight; // 1 個 CSS 像素對應的大小
      for (const L of labels) {
        const o = L.s.material;
        o.opacity += ((L.show ? 0.95 : 0) - o.opacity) * Math.min(1, dt * 9);
        L.s.visible = o.opacity > 0.02;
        L.s.scale.set(L.w * px, L.h * px, 1);
      }
    },
  };
}
