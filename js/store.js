// 照片資料儲存
// - 有設定 Supabase：雲端共享，所有人都看得到；上傳需要用 Google 帳號登入。
// - 沒設定：示範模式，照片只存在這個瀏覽器的 localStorage，不需要登入。
import { SUPABASE_URL, SUPABASE_KEY, BUCKET } from "../config.js";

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
  });

  const toUser = (u) =>
    u && {
      id: u.id,
      name: u.user_metadata?.full_name || u.user_metadata?.name || u.email?.split("@")[0] || "",
      avatar: u.user_metadata?.avatar_url || u.user_metadata?.picture || "",
    };

  let user = toUser((await sb.auth.getSession()).data.session?.user);
  // 管理員可以刪除任何照片。is_admin() 只回答「目前登入的這個人」是不是管理員，
  // 別人查不到誰是管理員。
  let isAdmin = false;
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

    async list() {
      const { data, error } = await sb.from("photos").select("*").order("created_at", { ascending: false }).limit(2000);
      if (error) throw error;
      return data.map(toPhoto);
    },
    async add({ blob, lat, lon, caption, author }) {
      if (!user) throw new Error("請先登入");
      const ext = blob.type === "image/webp" ? "webp" : "jpg";
      const path = `${user.id}/${crypto.randomUUID()}.${ext}`; // 每個人只能寫自己的資料夾
      const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type, cacheControl: "31536000" });
      if (up.error) throw up.error;
      const { data, error } = await sb
        .from("photos")
        .insert({ lat, lon, caption, author, avatar_url: user.avatar, image_path: path })
        .select()
        .single();
      if (error) {
        await sb.storage.from(BUCKET).remove([path]);
        throw error;
      }
      return toPhoto(data);
    },
    canDelete(photo) {
      return !!user && (photo.userId === user.id || isAdmin);
    },
    async remove(photo) {
      const { error } = await sb.from("photos").delete().eq("id", photo.id);
      if (error) throw error;
      await sb.storage.from(BUCKET).remove([photo.imagePath]);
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
    },
    subscribe() {},
  };
}
