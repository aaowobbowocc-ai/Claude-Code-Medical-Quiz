/**
 * Feature flags — 預設全部 OFF，正式上線前一鍵切開。
 *
 * 開發中的功能加 flag 後 → 完整 code 可以 commit 但使用者看不到。
 *
 * 切換方式：
 *   - 開發時：直接改下方 const 為 true
 *   - 部署時：Vercel/Render 設 env var VITE_FEATURE_<NAME>=1
 *
 * 規則：絕對不要 leak 流程（即使 UI 隱藏，後端 API 也要拒絕未啟用 flag 的請求）
 */

// 每個 flag 都必須把 `import.meta.env.VITE_FEATURE_<NAME>` 整個「靜態」寫出來。
//
// 不要寫成 import.meta.env[`VITE_FEATURE_${name}`] 這種動態 key：Vite 只能靜態
// 替換寫死的 key，碰到動態 key 就只好把「整個 env 物件」內嵌進 bundle。結果是
// Vercel 自動注入的 VITE_VERCEL_GIT_COMMIT_MESSAGE（完整 commit 訊息）、
// VITE_VERCEL_GIT_COMMIT_AUTHOR_LOGIN、VITE_VERCEL_DEPLOYMENT_ID 全都會跟著
// 公開在線上 JS 裡（2026-12-26 實際發生過）。
const on = (v) => v === '1' || v === 'true'

// ── Phase 1 monetization features（2026-05-28 開發中）────────────────────
// 邊框系統：排行榜/個人 profile 顯示自訂邊框
export const FEATURE_FRAMES = on(import.meta.env.VITE_FEATURE_FRAMES)

// AI 解說無限包：付費後一段時間內 /explain 不扣金幣
export const FEATURE_AI_UNLIMITED = on(import.meta.env.VITE_FEATURE_AI_UNLIMITED)

// 頭像系統：金幣 / 付費解鎖更多頭像
export const FEATURE_AVATARS = on(import.meta.env.VITE_FEATURE_AVATARS)

// 感謝榜：贊助者永久展示頁面
export const FEATURE_SPONSORS = on(import.meta.env.VITE_FEATURE_SPONSORS)

// 徽章系統：金幣解鎖、單一裝備、顯示在 Leaderboard/PvP 名字旁
export const FEATURE_BADGES = on(import.meta.env.VITE_FEATURE_BADGES)

// 段位框：排行榜整列依當週名次套華麗段位框（王者/鑽石/黃金/白銀）+ 精緻名次獎牌
// 2026-06-10 正式上線（依 globalRank 即時段位視覺）。預設 ON；要關用 VITE_FEATURE_RANK_FRAMES=0
export const FEATURE_RANK_FRAMES =
  import.meta.env.VITE_FEATURE_RANK_FRAMES !== '0' && import.meta.env.VITE_FEATURE_RANK_FRAMES !== 'false'
