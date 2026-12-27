import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { supabase, ensureSession, readAuthFromStorage, getFreshToken } from '../lib/supabase'

const BACKEND = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3001'

// Server-side delta write — prevents localStorage manipulation from inflating coins.
// Fire-and-forget: local state updates immediately for UI responsiveness.
async function persistCoinDelta(delta) {
  if (!supabase) return
  try {
    // 不用 await supabase.auth.getSession() — 在 Capacitor Native (App) 會 hang/回空。
    // 改 sync 讀 localStorage。詳見 [[feedback_supabase_no_getsession]] 5/29 Shop 載入卡死事件。
    const { token } = readAuthFromStorage()
    if (!token) return
    fetch(`${BACKEND}/api/coins/delta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ delta }),
    }).catch(() => {})
  } catch {}
}

// Re-export from registry — consumers should import { getExamTypes } from gameStore or registry directly
export { getExamTypes, getExamConfig, getExamTypes as EXAM_TYPES_FN } from '../config/examRegistry'

// Map between camelCase store fields and snake_case DB columns
const FIELD_MAP = {
  name: 'name',
  avatar: 'avatar',
  coins: 'coins',
  level: 'level',
  exp: 'exp',
  unlockedStages: 'unlocked_stages',
  darkMode: 'dark_mode',
  exam: 'exam',
  lastDailyBonus: 'last_daily_bonus',
  loginStreak: 'login_streak',
  adRewardToday: 'ad_reward_today',
  lastAdWatch: 'last_ad_watch',
  lastAdDate: 'last_ad_date',
  bindRewardClaimed: 'bind_reward_claimed',
  claimedRewards: 'claimed_rewards',
  equippedBadgeId: 'equipped_badge_id',
  equippedFrameId: 'equipped_frame_id',
}

// 剛領到獎勵的時間戳。hydrateFromCloud 可能在 claim 的 UPDATE 落地前就把
// profiles 讀完，接著「雲端覆蓋本機」把剛加的金幣與次數整個蓋回舊值
// ——使用者看到的就是「說有發放但是沒有，也沒有計次」（看廣告時螢幕關掉、
// App 進背景再回來最容易踩到，因為 resume 會觸發重新 hydrate）。
// 不持久化，重開 App 本來就該以雲端為準。
let lastRewardAt = 0
const REWARD_GRACE_MS = 15000

function storeToDb(state) {
  const out = {}
  for (const [k, dbk] of Object.entries(FIELD_MAP)) {
    if (state[k] !== undefined) out[dbk] = state[k]
  }
  return out
}

function dbToStore(row) {
  const out = {}
  for (const [k, dbk] of Object.entries(FIELD_MAP)) {
    if (row[dbk] !== undefined && row[dbk] !== null) out[k] = row[dbk]
  }
  return out
}

// Level title tiers
const LEVEL_TITLES = [
  { min: 1,  title: '初心學徒', icon: '📖' },
  { min: 3,  title: '翻書新手', icon: '🩹' },
  { min: 6,  title: '知識行者', icon: '🔬' },
  { min: 10, title: '解題勇者', icon: '💉' },
  { min: 15, title: '學海探險家', icon: '🧭' },
  { min: 20, title: '智慧鍛造師', icon: '🔥' },
  { min: 28, title: '真理守護者', icon: '🛡️' },
  { min: 36, title: '醫道宗師', icon: '⚕️' },
  { min: 45, title: '知識霸主', icon: '🏆' },
  { min: 55, title: '傳說聖手', icon: '👑' },
]

export function getLevelTitle(level) {
  for (let i = LEVEL_TITLES.length - 1; i >= 0; i--) {
    if (level >= LEVEL_TITLES[i].min) return LEVEL_TITLES[i]
  }
  return LEVEL_TITLES[0]
}

// Persistent player profile
export const usePlayerStore = create(
  persist(
    (set, get) => ({
      name: '',
      avatar: '👨‍⚕️',
      equippedBadgeId: null,
      equippedFrameId: null,
      coins: 500,
      level: 1,
      exp: 0,
      unlockedStages: [0, 1], // 0 = random, 1 = anatomy
      darkMode: false,
      soundMuted: false,
      exam: 'doctor1',
      hydrated: false, // true after cloud sync attempted (or skipped if no supabase)
      lastHydratedUserId: null,
      hydrateFromCloud: async (force = false) => {
        if (!supabase) { set({ hydrated: true }); return }
        const user = await ensureSession()
        if (!user) { set({ hydrated: true }); return }
        // Re-entry guard: main.jsx runs this on load, App.jsx also re-runs it
        // after post-OAuth SIGNED_IN. Skip if we've already hydrated this user
        // unless caller forces it.
        if (!force && get().lastHydratedUserId === user.id) return
        set({ lastHydratedUserId: user.id })
        try {
          const { data: row, error } = await supabase
            .from('profiles')
            .select('*')
            .eq('user_id', user.id)
            .maybeSingle()
          if (error) throw error
          // Helper: derive a usable name from Google identity (full_name → name → email prefix)
          const deriveGoogleName = () => {
            const meta = user.user_metadata || {}
            const candidate = meta.full_name || meta.name || (user.email ? user.email.split('@')[0] : '')
            return candidate ? candidate.slice(0, 12) : ''
          }
          if (row) {
            // Cloud wins — overwrite local.
            // ⚠️ dbToStore 會「跳過 null 欄位」，所以 name/avatar 一定要在這裡明確設定，
            // 否則雲端帳號這兩欄為 null 時，綁定前的匿名 name/avatar 會「漏」下來，
            // 還會被下面 800ms 的 write-through 寫回雲端（造成綁定後名字/頭像沒換）。
            const cloudName = row.name || deriveGoogleName() || ''
            const merged = {
              ...dbToStore(row),
              name: cloudName,
              avatar: row.avatar || '👨‍⚕️',
              hydrated: true,
            }
            // ⚠️ 進度防倒退：level/exp 是只增不減的。強制重抓（force）可能在 800ms
            // write-through 還沒把剛升的等級寫回雲端前就跑，讀到較舊的雲端值蓋掉本地，
            // 導致 Lv「跳來跳去」（回報 2026-06-25）。改取「本地 vs 雲端」進度較高者，
            // 確保等級永不因同步而倒退；隨後的 write-through 會把較高值補回雲端收斂。
            const localTotal = (get().level || 1) * 300 + (get().exp || 0)
            const cloudTotal = (merged.level ?? 1) * 300 + (merged.exp ?? 0)
            if (localTotal > cloudTotal) {
              merged.level = get().level
              merged.exp = get().exp
            }
            // 已解鎖關卡同為單調遞增 → 取聯集，避免本地已解鎖的被雲端舊值收回。
            merged.unlockedStages = [...new Set([...(get().unlockedStages || []), ...(merged.unlockedStages || [])])]
            // 剛領過獎就不要用雲端值蓋掉金幣與廣告計數——這一讀很可能比 claim 的
            // UPDATE 還早，蓋下去會讓剛發的獎勵消失（見 lastRewardAt 的註解）。
            if (Date.now() - lastRewardAt < REWARD_GRACE_MS) {
              delete merged.coins
              delete merged.adRewardToday
              delete merged.lastAdDate
              delete merged.lastAdWatch
              console.log('[profile] 剛領過獎，這次 hydrate 不覆蓋金幣與廣告計數')
            }
            set(merged)
            console.log('[profile] hydrated from cloud')
            // 雲端 name 原本為空、但有 Google 身分名 → 補寫回雲端讓它持久化
            if (!row.name && cloudName) {
              supabase.from('profiles').update({ name: cloudName }).eq('user_id', user.id).then(({ error: upErr }) => {
                if (upErr) console.warn('[profile] backfill name failed:', upErr.message)
                else console.log('[profile] backfilled name from Google:', cloudName)
              })
            }
          } else {
            // First time on this user — upload current local state (handles migration).
            // For brand-new Google sign-ins, pre-fill name from Google profile if local is empty.
            if (!get().name) {
              const filled = deriveGoogleName()
              if (filled) set({ name: filled })
            }
            const payload = { user_id: user.id, ...storeToDb(get()) }
            const { error: insErr } = await supabase.from('profiles').insert(payload)
            if (insErr) throw insErr
            set({ hydrated: true })
            console.log('[profile] uploaded local state to cloud')
          }
        } catch (e) {
          console.error('[profile] hydrate failed:', e.message)
          set({ hydrated: true })
        }
      },
      setExam: (exam) => set({ exam }),
      setName: (name) => set({ name }),
      setAvatar: (avatar) => set({ avatar }),
      toggleDarkMode: () => set((s) => {
        const next = !s.darkMode
        document.documentElement.classList.toggle('dark', next)
        const meta = document.querySelector('meta[name="theme-color"]')
        if (meta) meta.content = next ? '#1a1714' : '#1A6B9A'
        return { darkMode: next }
      }),
      toggleSoundMuted: () => set((s) => ({ soundMuted: !s.soundMuted })),
      lastDailyBonus: '',
      loginStreak: 0,
      // Daily login bonus — server-authoritative (backend owns last_daily_bonus
      // date check + streak). Async; callers must await.
      claimDailyBonus: async () => {
        const today = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })
        if (get().lastDailyBonus === today) return false
        // sync 讀，避免 Capacitor Native getSession hang
        const { token, user_id } = readAuthFromStorage()
        if (!token) return false
        // 確保雲端有 profile 列再領獎。原生 App hydrate 失敗的訪客可能還沒同步出 profile，
        // 後端每日獎勵 .single() 找不到列會失敗 → 整天領不到金幣（多筆「沒領到每日登入金幣」回報主因）。
        // 同 claimAdReward：ignoreDuplicates upsert 缺列才補建、已有列不動。見 [[feedback_supabase_no_getsession]]。
        if (user_id) {
          try {
            await supabase.from('profiles').upsert(
              { user_id, ...storeToDb(get()) },
              { onConflict: 'user_id', ignoreDuplicates: true }
            )
          } catch (e) { console.warn('[daily] ensure profile failed:', e?.message) }
        }
        try {
          const res = await fetch(`${BACKEND}/api/rewards/daily`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}` },
          })
          const json = await res.json()
          // 只有後端確實回傳餘額(成功發放 or 伺服器確認今天已領)才標記今天已領。
          // 若回錯誤(401/500/無 coins 欄位)就「不要」標記，讓使用者下次能重領，
          // 否則一次暫時性失敗會害使用者整天領不到金幣。
          if (typeof json.coins === 'number') {
            set({ coins: json.coins, lastDailyBonus: today, loginStreak: json.streak || get().loginStreak })
          }
          return json.claimed ? (json.reward || 0) : false
        } catch { return false }
      },
      addCoins: (n) => {
        set((s) => ({ coins: s.coins + n }))
        persistCoinDelta(n)
      },
      spendCoins: (n) => {
        if (get().coins < n) return false
        set((s) => ({ coins: s.coins - n }))
        persistCoinDelta(-n)
        return true
      },
      // Rewarded ad tracking
      adRewardToday: 0,
      lastAdWatch: '',
      lastAdDate: '',
      bindRewardClaimed: false,
      claimedRewards: [],
      addClaimedReward: (id) => set(s => ({ claimedRewards: [...(s.claimedRewards || []), id] })),
      // Bind reward — server-authoritative (backend owns bind_reward_claimed
      // flag, atomically grants 3000 coins). Async; callers must await.
      claimBindReward: async () => {
        if (get().bindRewardClaimed) return false
        // sync 讀，避免 Capacitor Native getSession hang
        const { token, user_id } = readAuthFromStorage()
        if (!token) return false
        // 確保雲端有 profile 列再領 3000 綁定獎勵（同 claimAdReward/claimDailyBonus，
        // 避免剛登入 profile 未同步→後端 .single() 失敗→「登入送3000金幣卻拿不到」）。
        if (user_id) {
          try {
            await supabase.from('profiles').upsert(
              { user_id, ...storeToDb(get()) },
              { onConflict: 'user_id', ignoreDuplicates: true }
            )
          } catch (e) { console.warn('[bind] ensure profile failed:', e?.message) }
        }
        try {
          const res = await fetch(`${BACKEND}/api/rewards/bind`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}` },
          })
          const json = await res.json()
          /*
           * ⚠️ 不能「不管伺服器回什麼都把旗標設成 true」。
           * 伺服器會回軟性失敗：no_profile（profile 列還沒建好，之後會成功）、
           * not_linked（這個帳號根本還沒綁 Google／Apple）。這兩種情況設成 true
           * 等於永久關掉首頁那張綁定橫幅，使用者從此不會被提醒綁定，
           * 資料就一直留在匿名帳號裡換不過去（回饋 #121）。
           * 只有真的領到、或伺服器說早就領過，才算數。
           */
          const settled = json.claimed === true || json.reason === 'already_claimed'
          if (settled) {
            if (typeof json.coins === 'number') set({ coins: json.coins, bindRewardClaimed: true })
            else set({ bindRewardClaimed: true })
          } else if (typeof json.coins === 'number') {
            set({ coins: json.coins })
          }
          return json.claimed ? (json.reward || 3000) : false
        } catch { return false }
      },
      // Ad reward — server owns daily counter. Async; callers must await.
      claimAdReward: async () => {
        // sync 讀，避免 Capacitor Native getSession hang。這條路線是 6/3 v1.0.1
        // 看廣告領金幣後一直顯示「廣告載入失敗」的真因 — getSession 回空 token。
        //
        // 但光是讀出來還不夠：access token 預設一小時到期，App 擺著一陣子再回來
        // 看廣告，送出去的是過期 token → 後端 401 → 使用者看到「廣告載入失敗」，
        // 其實廣告沒事、是登入過期了。getFreshToken 只在真的過期時才去換，
        // 而且有逾時保護，換不到就退回原本那顆（最差等同舊行為）。
        const { token, user_id } = await getFreshToken()
        if (!token) return { success: false, reason: 'no_auth' }
        // 確保雲端有 profile 列再領獎。原生 App hydrate 失敗的訪客（getSession hang）
        // 可能還沒同步出 profile，後端領獎 .single() 找不到列會回失敗 → 影片白看。
        // ignoreDuplicates upsert：缺列才用本機狀態補建（保住既有金幣）、已有列完全
        // 不動，避免 cloud 覆蓋本機。詳見 [[feedback_supabase_no_getsession]]。
        if (user_id) {
          try {
            await supabase.from('profiles').upsert(
              { user_id, ...storeToDb(get()) },
              { onConflict: 'user_id', ignoreDuplicates: true }
            )
          } catch (e) { console.warn('[ad] ensure profile failed:', e?.message) }
        }
        const today = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })
        try {
          const res = await fetch(`${BACKEND}/api/rewards/ad`, {
            method: 'POST', headers: { Authorization: `Bearer ${token}` },
          })
          // 401 的 body 是 { error: 'Unauthorized' } 沒有 reason 欄位，
          // 原本會落到下面的 `json.reason || 'error'` 變成泛用錯誤，
          // 使用者看到「廣告載入失敗」完全找不到方向。明確回 no_auth。
          if (res.status === 401) return { success: false, reason: 'no_auth' }
          const json = await res.json()
          if (json.claimed) {
            lastRewardAt = Date.now()
            set({ coins: json.coins, adRewardToday: json.count, lastAdDate: today, lastAdWatch: new Date().toISOString() })
            return { success: true, coins: 300, remaining: 10 - json.count }
          }
          if (json.reason === 'exhausted') {
            set({ adRewardToday: json.count, lastAdDate: today })
            return { success: false, reason: 'exhausted' }
          }
          return { success: false, reason: json.reason || 'error' }
        } catch { return { success: false, reason: 'network' } }
      },
      getAdRewardInfo: () => {
        const today = new Date().toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })
        const s = get()
        const count = s.lastAdDate === today ? s.adRewardToday : 0
        return { watched: count, remaining: 10 - count, cooldownMs: 0 }
      },
      addExp: (n) => {
        const newExp = get().exp + n
        const expPerLevel = 300
        if (newExp >= expPerLevel) {
          set((s) => ({
            exp: newExp - expPerLevel,
            level: s.level + 1,
            unlockedStages: [...new Set([...s.unlockedStages, Math.min(s.level + 1, 9)])],
          }))
        } else {
          set({ exp: newExp })
        }
      },
    }),
    {
      name: 'medical-quiz-player',
      // lastHydratedUserId is an in-memory re-entry guard for hydrateFromCloud;
      // don't persist it, otherwise a page reload would skip the cloud fetch.
      partialize: (state) => {
        const { lastHydratedUserId, ...rest } = state
        return rest
      },
    }
  )
)

// Debounced write-through to Supabase profiles table
let saveTimer = null
usePlayerStore.subscribe((state, prevState) => {
  if (!supabase || !state.hydrated) return
  // Skip the initial transition from not-hydrated → hydrated (cloud → local sync itself)
  if (!prevState.hydrated) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(async () => {
    try {
      // sync 讀，避免 Capacitor Native getSession hang
      const { user_id } = readAuthFromStorage()
      if (!user_id) return
      const user = { id: user_id }
      const payload = storeToDb(usePlayerStore.getState())
      delete payload.coins  // never overwrite coins via write-through; use persistCoinDelta instead
      // 廣告的每日計數由後端 /api/rewards/ad 負責（它有樂觀鎖防重複累加）。
      // 前端再推一次會把剛加的次數用本機舊值蓋回去，等於白看一支廣告。
      delete payload.ad_reward_today
      delete payload.last_ad_date
      delete payload.last_ad_watch
      payload.updated_at = new Date().toISOString()
      const { error } = await supabase.from('profiles').update(payload).eq('user_id', user.id)
      if (error) console.error('[profile] save failed:', error.message)
    } catch (e) {
      console.error('[profile] save error:', e.message)
    }
  }, 800)
})

// Ephemeral game state
export const useGameStore = create((set) => ({
  roomCode: null,
  myId: null,
  isHost: false,
  phase: 'lobby', // lobby | playing | ended
  players: [],
  stage: 0,
  stages: [0],
  currentQuestion: null,
  questionIndex: 0,
  totalQuestions: 0,
  timeRemaining: 15,
  timeLimit: 15,
  myAnswer: null,
  correctAnswer: null,
  explanation: null,
  myScore: 0,
  lastTimeBonus: 0,
  finalPlayers: [],
  stageName: '',
  chatMessages: [],
  socketConnected: true,

  timerMode: 'auto',
  betAmount: 0,
  setRoom: (code, isHost, myId) => set({ roomCode: code, isHost, myId }),
  setTimerMode: (m) => set({ timerMode: m }),
  setBetAmount: (n) => set({ betAmount: n }),
  setPhase: (phase) => set({ phase }),
  setPlayers: (players) => set({ players }),
  setStage: (stage) => set({ stage }),
  setStages: (stages) => set({ stages: Array.isArray(stages) && stages.length ? stages : [0] }),
  setQuestion: (q, index, total, timeLimit = 15) => set({
    currentQuestion: q,
    questionIndex: index,
    totalQuestions: total,
    timeRemaining: timeLimit,
    timeLimit,
    myAnswer: null,
    correctAnswer: null,
  }),
  setTimeRemaining: (t) => set({ timeRemaining: t }),
  setMyAnswer: (a) => set({ myAnswer: a }),
  setCorrectAnswer: (a) => set({ correctAnswer: a }),
  setExplanation: (e) => set({ explanation: e }),
  setMyScore: (s, bonus = 0) => set({ myScore: s, lastTimeBonus: bonus }),
  setFinalPlayers: (p) => set({ finalPlayers: p }),
  setStageName: (n) => set({ stageName: n }),
  addChatMessage: (msg) => set(s => ({
    chatMessages: [...s.chatMessages.slice(-30), { ...msg, id: Date.now() + Math.random() }],
  })),
  questionResults: [],
  addQuestionResult: (r) => set(s => ({ questionResults: [...s.questionResults, r] })),
  reset: () => set({
    roomCode: null, myId: null, isHost: false, phase: 'lobby', players: [],
    currentQuestion: null, myAnswer: null, correctAnswer: null, explanation: null,
    myScore: 0, lastTimeBonus: 0, finalPlayers: [], timeRemaining: 15,
    chatMessages: [], questionResults: [],
  }),
}))

// Dev console: window.dev.addCoins(10000) — only available in `npm run dev`, stripped from production build
if (import.meta.env.DEV && typeof window !== 'undefined') {
  window.dev = {
    addCoins: (n) => { usePlayerStore.getState().addCoins(n); console.log(`+${n} coins → ${usePlayerStore.getState().coins}`) },
    setCoins: (n) => { usePlayerStore.setState({ coins: n }); console.log(`coins = ${n}`) },
    setBadge: (id) => { usePlayerStore.setState({ equippedBadgeId: id }); console.log(`badge = ${id}`) },
    setFrame: (id) => { usePlayerStore.setState({ equippedFrameId: id }); console.log(`frame = ${id}`) },
    getState: () => usePlayerStore.getState(),
  }
}
