// 照片資料儲存
// - 有設定 Supabase：雲端共享，所有人都看得到；上傳需要用 Google 帳號登入。
// - 沒設定：示範模式，照片只存在這個瀏覽器的 localStorage，不需要登入。
import { SUPABASE_URL, SUPABASE_KEY, BUCKET } from "../config.js";

import { makeThumb } from "./image.js";

// 縮圖跟原圖放在同一個資料夾，檔名固定加上 .thumb.jpg，不用另外記在資料表
export const thumbPathOf = (path) => path.replace(/\.[^./]+$/, "") + ".thumb.jpg";

export async function createStore() {
  if (SUPABASE_URL && SUPABASE_KEY) return createRemoteStore();
  return createLocalStore();
}

async function createRemoteStore() {
  const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
  const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { flowType: "pkce", detectSessionInUrl: true, persistSession: true },
  });

  const toPhoto = (row) => ({
    id: row.id,
    lat: row.lat,
    lon: row.lon,
    caption: row.caption || "",
    author: row.author || "",
    avatar: row.avatar_url || "",
    userId: row.user_id,
    imagePath: row.image_path,
    createdAt: row.created_at,
    url: sb.storage.from(BUCKET).getPublicUrl(row.image_path).data.publicUrl,
    thumb: sb.storage.from(BUCKET).getPublicUrl(thumbPathOf(row.image_path)).data.publicUrl,
  });

  // 暱稱存在帳號的 user_metadata：換手機也在，而且只有本人看得到（不會公開 Google 本名）
  const toComment = (row) => ({
    id: row.id,
    photoId: row.photo_id,
    userId: row.user_id,
    body: row.body,
    author: row.author || "",
    avatar: row.avatar_url || "",
    createdAt: row.created_at,
  });

  const toUser = (u) => {
    if (!u) return null;
    const m = u.user_metadata || {};
    // 自己選的頭像另外存在 avatar（Google 每次登入都會蓋掉 avatar_url）；沒選就用 Google 大頭貼
    const googleAvatar = m.avatar_url || m.picture || "";
    return {
      id: u.id,
      nickname: m.nickname || "",
      name: m.nickname || m.full_name || m.name || u.email?.split("@")[0] || "",
      avatarChoice: m.avatar || "",
      googleAvatar,
      avatar: m.avatar || googleAvatar,
    };
  };

  let user = toUser((await sb.auth.getSession()).data.session?.user);
  // 管理員可以刪除任何照片。is_admin() 只回答「目前登入的這個人」是不是管理員，
  // 別人查不到誰是管理員。
  let isAdmin = false;
  const fixing = new Set();
  // 資料庫的上傳規則擋下來時（目前只有「24 小時內上傳太多張」會這樣），換成看得懂的說明
  const friendly = (e) =>
    /row-level security/i.test(e?.message || "") ? new Error("24 小時內最多上傳 20 張照片，晚點再來吧") : e;
  const checkAdmin = async () => {
    if (!user) return (isAdmin = false);
    const { data, error } = await sb.rpc("is_admin");
    isAdmin = !error && data === true;
  };
  await checkAdmin();
  const listeners = new Set();
  sb.auth.onAuthStateChange((_event, session) => {
    const prev = user?.id;
    user = toUser(session?.user);
    if (user?.id !== prev) setTimeout(checkAdmin, 0); // 不能在這個回呼裡直接 await Supabase
    listeners.forEach((cb) => cb(user));
  });

  return {
    shared: true,
    requiresLogin: true,
    get user() { return user; },
    onAuthChange(cb) { listeners.add(cb); },
    async signIn() {
      const redirectTo = location.origin + location.pathname;
      const { error } = await sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo } });
      if (error) throw error;
    },
    async signOut() {
      await sb.auth.signOut();
    },
    async setProfile({ nickname, avatar }) {
      const before = user;
      const { data, error } = await sb.auth.updateUser({ data: { nickname, avatar } });
      if (error) throw error;
      user = toUser(data.user);
      const jobs = [];
      if (user.nickname !== before.nickname) {
        // 自己沒填名字（或用舊暱稱）的照片、留言改成顯示新暱稱
        const author = user.nickname || null;
        const old = before.nickname;
        for (const table of ["photos", "comments"]) {
          jobs.push(sb.from(table).update({ author }).eq("user_id", user.id).is("author", null));
          jobs.push(sb.from(table).update({ author }).eq("user_id", user.id).in("author", old ? ["", old] : [""]));
        }
      }
      if (user.avatar !== before.avatar) {
        // 自己的照片、留言都換成新頭像
        for (const table of ["photos", "comments"]) jobs.push(sb.from(table).update({ avatar_url: user.avatar || null }).eq("user_id", user.id));
      }
      (await Promise.all(jobs)).forEach((r) => r.error && console.error(r.error));
      listeners.forEach((cb) => cb(user));
    },

    async list() {
      const { data, error } = await sb.from("photos").select("*").order("created_at", { ascending: false }).limit(2000);
      if (error) throw error;
      return data.map(toPhoto);
    },
    async add({ blob, thumb, lat, lon, caption, author }) {
      if (!user) throw new Error("請先登入");
      const ext = blob.type === "image/webp" ? "webp" : "jpg";
      const path = `${user.id}/${crypto.randomUUID()}.${ext}`; // 每個人只能寫自己的資料夾
      const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type, cacheControl: "31536000" });
      if (up.error) throw friendly(up.error);
      // 縮圖失敗不影響上傳：清單會改用原圖
      if (thumb) await sb.storage.from(BUCKET).upload(thumbPathOf(path), thumb, { contentType: "image/jpeg", cacheControl: "31536000" });
      const { data, error } = await sb
        .from("photos")
        .insert({ lat, lon, caption, author, avatar_url: user.avatar, image_path: path })
        .select()
        .single();
      if (error) {
        await sb.storage.from(BUCKET).remove([path, thumbPathOf(path)]);
        throw friendly(error);
      }
      return toPhoto(data);
    },
    // 舊照片沒有縮圖：本人或管理員看到時順手補上（每張只試一次）
    async fixThumb(photo) {
      if (!user || !(photo.userId === user.id || isAdmin) || !photo.imagePath || fixing.has(photo.id)) return;
      fixing.add(photo.id);
      try {
        const res = await fetch(photo.url);
        if (!res.ok) return;
        const blob = await makeThumb(await res.blob());
        await sb.storage.from(BUCKET).upload(thumbPathOf(photo.imagePath), blob, { contentType: "image/jpeg", cacheControl: "31536000" });
      } catch { /* 補不了就算了，清單會繼續用原圖 */ }
    },
    canDelete(photo) {
      return !!user && (photo.userId === user.id || isAdmin);
    },
    async remove(photo) {
      const { error } = await sb.from("photos").delete().eq("id", photo.id);
      if (error) throw error;
      await sb.storage.from(BUCKET).remove([photo.imagePath, thumbPathOf(photo.imagePath)]);
    },
    // ----- 留言 -----
    async listComments(photo) {
      const { data, error } = await sb.from("comments").select("*").eq("photo_id", photo.id).order("created_at").limit(300);
      if (error) throw error;
      return data.map(toComment);
    },
    async addComment(photo, body) {
      if (!user) throw new Error("請先登入");
      const { data, error } = await sb
        .from("comments")
        .insert({ photo_id: photo.id, body, author: user.nickname, avatar_url: user.avatar })
        .select()
        .single();
      if (error) throw /row-level security/i.test(error.message || "") ? new Error("24 小時內最多留言 100 則，晚點再來吧") : error;
      return toComment(data);
    },
    canDeleteComment(comment, photo) {
      return !!user && (comment.userId === user.id || photo.userId === user.id || isAdmin);
    },
    async removeComment(comment) {
      const { error } = await sb.from("comments").delete().eq("id", comment.id);
      if (error) throw error;
    },
    subscribe({ onInsert, onDelete }) {
      sb.channel("photos-feed")
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "photos" }, (p) => onInsert(toPhoto(p.new)))
        .on("postgres_changes", { event: "DELETE", schema: "public", table: "photos" }, (p) => p.old?.id && onDelete(p.old.id))
        .subscribe();
    },
  };
}

function createLocalStore() {
  const KEY = "fanterra.photos.v1";
  const CKEY = "fanterra.comments.v1";
  const readComments = () => {
    try { return JSON.parse(localStorage.getItem(CKEY)) || {}; } catch { return {}; }
  };
  const read = () => {
    try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; }
  };
  const write = (all) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(all));
    } catch {
      throw new Error("瀏覽器儲存空間滿了（示範模式只能存幾張）。設定 Supabase 後就沒有這個限制。");
    }
  };
  return {
    shared: false,
    requiresLogin: false,
    user: null,
    onAuthChange() {},
    async signIn() {},
    async signOut() {},
    async setProfile() {},
    async fixThumb() {},
    async list() {
      return read();
    },
    async add({ blob, lat, lon, caption, author }) {
      const url = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(blob);
      });
      const photo = { id: crypto.randomUUID(), lat, lon, caption, author, createdAt: new Date().toISOString(), url };
      write([photo, ...read()]);
      return photo;
    },
    canDelete() {
      return true;
    },
    async remove(photo) {
      write(read().filter((p) => p.id !== photo.id));
      const all = readComments();
      delete all[photo.id];
      localStorage.setItem(CKEY, JSON.stringify(all));
    },
    async listComments(photo) {
      return readComments()[photo.id] || [];
    },
    async addComment(photo, body) {
      const all = readComments();
      const c = { id: crypto.randomUUID(), photoId: photo.id, body, author: "", avatar: "", createdAt: new Date().toISOString() };
      all[photo.id] = [...(all[photo.id] || []), c];
      localStorage.setItem(CKEY, JSON.stringify(all));
      return c;
    },
    canDeleteComment() {
      return true;
    },
    async removeComment(comment) {
      const all = readComments();
      all[comment.photoId] = (all[comment.photoId] || []).filter((c) => c.id !== comment.id);
      localStorage.setItem(CKEY, JSON.stringify(all));
    },
    subscribe() {},
  };
}
