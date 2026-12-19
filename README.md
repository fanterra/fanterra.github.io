# Fanterra

網站：<https://fanterra.github.io/>

一顆可以拖曳旋轉的 3D 地球。日夜依照**真實太陽位置**即時變化：白天有淡淡的雲層，夜晚有城市燈火。
使用者可以定位自己的位置，也可以上傳照片。每張照片會在地球上變成一個標記，所有人都能點開來看。

- 前端：純靜態網頁（three.js），放在 GitHub Pages
- 照片共享 + Google 登入：Supabase（免費方案）
- 沒設定 Supabase 時是「示範模式」：照片只存在自己的瀏覽器

## 一、放上 GitHub Pages

1. 在 GitHub 建立一個新的 repository（例如 `fanterra`），設成 **Public**，不要勾選加入 README。
2. 把這個資料夾推上去：
   ```
   git remote add origin https://github.com/<你的帳號>/fanterra.git
   git push -u origin main
   ```
3. repo 頁面 → **Settings → Pages** → Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾 `/ (root)` → Save。
4. 等 1～2 分鐘，網站就會出現在 `https://<你的帳號>.github.io/fanterra/`

到這一步網站已經能用（示範模式）。

## 二、讓大家共享照片（Supabase）

1. 到 <https://supabase.com> 用 GitHub 登入，**New project**（Region 選 Tokyo 或 Singapore 比較快）。
2. 左邊 **SQL Editor → New query**，把 `supabase/setup.sql` 整段貼上 → **Run**。
3. 左邊 **Project Settings → API Keys**（或 Data API），複製：
   - Project URL（`https://xxxx.supabase.co`）
   - **Publishable key**（或舊版的 `anon` `public` key）
4. 填進 `config.js`：
   ```js
   export const SUPABASE_URL = "https://xxxx.supabase.co";
   export const SUPABASE_KEY = "sb_publishable_xxxx";
   ```
   這把 key 本來就是公開的，可以放心 commit。**不要**放 `service_role` / secret key。

## 三、Google 登入

1. 到 <https://console.cloud.google.com/> 建立一個專案。
2. **APIs & Services → OAuth consent screen**：User type 選 External，填 App 名稱、你的 email，Scopes 不用加。
   填完後把 Publishing status 改成 **In production**（不然只有測試名單上的人能登入）。
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type：**Web application**
   - Authorized JavaScript origins：`https://<你的帳號>.github.io`
   - Authorized redirect URIs：`https://xxxx.supabase.co/auth/v1/callback`（在 Supabase 的 Google provider 頁面可以直接複製）
4. 複製 Client ID 和 Client Secret。
5. Supabase 後台 → **Authentication → Sign In / Providers → Google** → 打開，貼上 Client ID / Secret → Save。同一頁的 **Email** 關掉（網站只用 Google 登入，避免有人繞過網站用 API 大量註冊帳號）。
6. Supabase 後台 → **Authentication → URL Configuration**：
   - Site URL：`https://<你的帳號>.github.io/fanterra/`
   - Redirect URLs 加上：`https://<你的帳號>.github.io/fanterra/`（本機測試可再加 `http://localhost:8000/`）

完成後：沒登入也能看照片；按「上傳照片」會先要求用 Google 登入；每個人只能刪除自己的照片。

## 本機測試

```
npx serve .        # 或 python -m http.server 8000
```
然後打開 <http://localhost:8000>（不能直接雙擊 index.html，瀏覽器會擋 ES modules）。

## 檔案

| 檔案 | 說明 |
|---|---|
| `index.html` / `style.css` | 介面 |
| `js/main.js` | 3D 地球、標記、上傳流程 |
| `js/taiwan.js` | 拉近台灣時的縣市、鄉鎮市區界線和縣市名稱 |
| `js/places.js` | 搜尋地點（內建清單；按 Enter 才用 Photon 線上查） |
| `js/sun.js` | 真實太陽直射點計算（含季節、均時差） |
| `js/image.js` | 上傳前壓縮照片（長邊 2560px、WebP/JPEG 高品質、去除 EXIF）、產生清單用的小縮圖（`.thumb.jpg`）、讀照片 GPS |
| `js/store.js` | 資料儲存（Supabase 或瀏覽器） |
| `config.js` | Supabase 設定 |
| `supabase/setup.sql` | 資料表、權限、Storage 設定 |
| `data/` | `places.json`：國家、省州、城市、台灣縣市和鄉鎮的名稱與座標；`taiwan.json`：台灣界線 |
| `textures/` | 地球貼圖（由 8K 原圖縮成 4K） |
| `avatars/` | 預設頭像（點右上角的頭像可以換） |
| `og.jpg` | 分享連結時的預覽圖（1200×630，由 Blender 算圖 `Earth_v2.png` 裁切） |

## 隱私與安全

- 座標四捨五入到小數 2 位（約 1 公里），照片重新壓縮時會去掉 EXIF（包含精確 GPS）。
- 資料庫有 Row Level Security：任何人可讀；只有登入者能上傳，且只能刪自己的。
- 每張照片上限 5 MB，只接受 JPEG / WebP / PNG。
- 每個人 24 小時內最多上傳 20 張照片、留言 100 則（管理員不受限制），避免有人灌爆免費空間。
- 留言可以由留言的人、照片的主人或管理員刪除；照片刪掉時留言一起刪。
- 愛心每人每張一次，只公開總數；檢舉只有管理員讀得到，每個人 24 小時內最多 30 次。
- 說明和位置只有本人能改，而且只能在發布後 15 分鐘內改。上傳時間、愛心數由資料庫決定，使用者不能自己填。

## 授權

地球貼圖：[Solar System Scope](https://www.solarsystemscope.com/textures/)，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，由 8K 縮成 4K。

台灣界線：內政部國土測繪中心 2021 年 [鄉鎮市區界線(TWD97經緯度)](https://data.gov.tw/dataset/7441)，經 [taiwan-atlas](https://github.com/dkaoster/taiwan-atlas)（MIT，© 2020 Daniel Kao）整理並簡化。此開放資料依政府資料開放授權條款 (Open Government Data License) 進行公眾釋出，使用者於遵守本條款各項規定之前提下，得利用之。政府資料開放授權條款：https://data.gov.tw/license （授權規定網站上要有這段聲明，放在 `privacy.html` 的「地圖資料來源」，不要刪掉）

地名：[Natural Earth](https://www.naturalearthdata.com/)（公有領域）。線上搜尋：[Photon](https://photon.komoot.io/)，資料 © [OpenStreetMap](https://www.openstreetmap.org/copyright) 貢獻者。放大時的海岸線用 NASA GIBS 的 OSM_Land_Water_Map，同樣來自 OpenStreetMap。
