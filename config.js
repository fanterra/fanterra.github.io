// 共享照片設定（Supabase）
// ------------------------------------------------------------
// 兩個都留空 = 「示範模式」：照片只存在你自己的瀏覽器裡，別人看不到。
// 填入 Supabase 專案的 URL 和 publishable / anon key 之後，
// 所有人上傳的照片都會出現在地球上。步驟請看 README.md。
//
// 這把 key 本來就是公開用的（瀏覽器會看到），可以放心 commit。
// 千萬不要放 service_role / secret key！

export const SUPABASE_URL = "https://lqxbaggvciirfncrbczs.supabase.co";
export const SUPABASE_KEY = "sb_publishable_qBFrfPk8PCrESbDr6QInDQ_nDCn4gAI";
export const BUCKET = "photos";
