// 真實太陽位置：計算「太陽直射點」（subsolar point）的緯度與經度。
// 使用天文年曆的低精度公式（Astronomical Almanac），誤差約 0.01°，
// 已包含季節（赤緯變化）與均時差，所以晨昏線、極晝極夜都跟真實世界一致。

const RAD = Math.PI / 180;

export function subsolarPoint(date = new Date()) {
  const n = date.getTime() / 864e5 + 2440587.5 - 2451545.0; // 從 J2000.0 起算的日數
  const L = (280.460 + 0.9856474 * n) % 360; // 太陽平黃經
  const g = (357.528 + 0.9856003 * n) * RAD; // 平近點角
  const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD; // 黃經
  const eps = (23.439 - 0.0000004 * n) * RAD; // 黃赤交角

  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)); // 赤經
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda)); // 赤緯
  const gmst = (280.46061837 + 360.98564736629 * n) % 360; // 格林威治恆星時（度）

  let lon = ra / RAD - gmst;
  lon = ((lon + 540) % 360) - 180;
  return { lat: dec / RAD, lon };
}
