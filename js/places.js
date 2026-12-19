// 搜尋地點
// - searchPlaces：網站自己的國家/省州/城市清單（data/places.json，Natural Earth 公有領域資料），
//   台灣另外有全部縣市和鄉鎮市區（內政部國土測繪中心的界線資料）。
//   第一次搜尋才下載；在瀏覽器裡比對，打的字不會送到任何地方，所以可以邊打字邊查。
// - searchOnline：清單裡沒有的景點、鄉鎮，按 Enter 才去問 Photon（OpenStreetMap 資料）。
//   Photon 是免費的公用服務，請不要改成每打一個字就查一次。

const MAX = 8;

let data = null;
function load() {
  data ??= fetch(new URL("../data/places.json", import.meta.url))
    .then((r) => {
      if (!r.ok) throw new Error(r.status);
      return r.json();
    })
    .then(prepare)
    .catch((e) => {
      data = null; // 下次再試
      console.error(e);
      throw new Error("地名清單載入失敗，請再試一次");
    });
  return data;
}

// 比對用：不分大小寫、去掉重音符號和空白標點，「台」「臺」當成同一個字
const norm = (s) =>
  s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[\s\-'’.,、·（）()]/g, "").replace(/台/g, "臺");
// 打「東京」要能完全對上「東京都」、「臺北」對上「臺北市」
const bare = (s) => (s.length > 2 ? s.replace(/(特別行政區|廣域市|[市縣省州都府道區郡鎮鄉])$/, "") : s);

function prepare({ countries, regions, cities, taiwan = { counties: [], towns: [] } }) {
  const of = (i) => countries[i]?.[0] || "";
  const row = (kind, name, en, detail, lat, lon, dist, weight, alias) => {
    const keys = [norm(name), norm(en || "")].filter(Boolean);
    const aliases = (alias || "").split("|").map(norm).filter(Boolean); // 別名（「大韓民國」「韓國」→ 南韓），可以有好幾個，用 | 隔開
    return { keys, aliases, bare: bare(keys[0]), kind, weight, place: { name, detail, lat, lon, dist } };
  };
  return [
    ...countries.map(([n, en, lat, lon, span, alias]) => row(3, n, en, "", lat, lon, distFor(span), 9, alias)),
    ...regions.map(([n, en, c, lat, lon, span, alias]) => row(1, n, en, of(c), lat, lon, distFor(span), 1.5, alias)),
    ...cities.map(([n, en, c, lat, lon, size, alias]) => row(2, n, en, of(c), lat, lon, 1.2, size, alias)),
    ...taiwan.counties.map(([n, en, lat, lon, span]) => row(2, n, en, "台灣", lat, lon, distFor(span), 8)),
    ...taiwan.towns.map(([n, en, c, lat, lon]) => row(2, n, en, taiwan.counties[c][0], lat, lon, 1.14, /^(台北|新北|桃園|台中|台南|高雄)市$/.test(taiwan.counties[c][0]) ? 2.6 : 2.5, taiwan.counties[c][0] + n)),
  ];
}

// 鏡頭要多遠才看得到整個範圍（span 是度數）。鏡頭離地表 1 個地球半徑時，畫面高度約涵蓋 42 度；手機直拿時寬度比較窄
function distFor(span) {
  const aspect = Math.min(1, innerWidth / innerHeight);
  return Math.min(3.2, Math.max(1.16, 1 + (span * 1.15) / (41.7 * aspect)));
}

const near = (a, b, deg) =>
  Math.abs(a.lat - b.lat) < deg && Math.abs(((a.lon - b.lon + 540) % 360) - 180) * Math.cos((a.lat * Math.PI) / 180) < deg;

export async function searchPlaces(q) {
  const k = norm(q);
  if (!k) return [];
  const rows = await load();
  const hits = [];
  for (const r of rows) {
    let score = 0;
    for (const key of r.keys) {
      if (key === k) score = Math.max(score, 130);
      else if (key.startsWith(k)) score = Math.max(score, 60);
      // 只打一個字或三個以內的英文字母時，中間相符的太多，沒有意義
      else if (k.length > (/^[a-z]/.test(k) ? 3 : 1) && key.includes(k)) score = Math.max(score, 30);
    }
    if (r.bare === bare(k)) score = Math.max(score, 98);
    for (const a of r.aliases) {
      if (a === k) score = Math.max(score, 98);
      else if (k.length > 1 && a.startsWith(k)) score = Math.max(score, 50);
    }
    if (score) hits.push({ r, score: score + r.weight * 4 + r.kind });
  }
  hits.sort((a, b) => b.score - a.score || a.r.keys[0].length - b.r.keys[0].length);
  const out = [];
  for (const { r } of hits) {
    // 同一個地方常常同時是城市和省（例如首爾），只留第一個
    if (out.some((o) => o.kind !== r.kind && o.bare === r.bare && o.place.detail === r.place.detail && near(o.place, r.place, 1.5))) continue;
    out.push(r);
    if (out.length === MAX) break;
  }
  return out.map((r) => ({ ...r.place }));
}

const cache = new Map();
export async function searchOnline(q) {
  const k = q.trim();
  if (!k) return [];
  if (cache.has(k)) return cache.get(k);
  let features;
  try {
    const res = await fetch(`https://photon.komoot.io/api/?limit=6&q=${encodeURIComponent(k)}`, {
      signal: AbortSignal.timeout?.(10000),
      referrerPolicy: "strict-origin-when-cross-origin",
    });
    if (!res.ok) throw new Error(res.status);
    features = (await res.json()).features || [];
  } catch (e) {
    console.error(e);
    throw new Error("線上搜尋暫時不能用，請稍後再試");
  }
  const out = [];
  for (const { properties: p, geometry } of features) {
    const [lon, lat] = geometry.coordinates;
    const name = p.name || p.street;
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const detail = [p.city || p.county, p.state, p.country].filter((x, i, a) => x && x !== name && a.indexOf(x) === i).join("，");
    // 車站的每個出口、月台都是一筆：同名又很近的只留第一個
    if (out.some((o) => o.name === name && near(o, { lat, lon }, 0.1))) continue;
    const e = p.extent; // [西, 北, 東, 南]
    const span = e ? Math.max(Math.abs(e[1] - e[3]), Math.abs(e[2] - e[0]) * Math.cos((lat * Math.PI) / 180)) : 0;
    out.push({ name, detail, lat, lon, dist: distFor(Math.min(span, 60)) });
  }
  if (cache.size > 50) cache.clear();
  cache.set(k, out);
  return out;
}
