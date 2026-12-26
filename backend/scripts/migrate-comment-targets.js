#!/usr/bin/env node
/**
 * 把舊的題目留言 target（`q_<題號>`，沒有考試命名空間）搬到 `q_<examId>_<題號>`。
 *
 * 背景：題庫 id 在不同考試之間會重複 —— 全站 97,686 個不同 id 裡有 35,497 個
 * （36.3%）至少被兩個考試共用，像「302」這種小數字 id 更是同時存在於 21 個考試。
 * 前端早期用 `q_${q.id}` 當留言 key，所以醫護題的留言會原封不動出現在警特行政法
 * 同題號底下（回饋 #120）。前端已改成帶 examId，這支腳本負責把既有留言歸位。
 *
 *   node scripts/migrate-comment-targets.js                  匯出 + 提議對應（不改任何東西）
 *   node scripts/migrate-comment-targets.js --apply          真的搬
 *   node scripts/migrate-comment-targets.js --map=<file>     用人工裁決過的對應表
 *
 * 判斷方式：舊 key 只剩題號，考試資訊已經遺失，只能從留言內容反推。
 *   1. 只有一個考試有這個題號 → 直接搬。
 *   2. 多個考試都有 → 用留言文字跟各考試該題的題幹／選項算字元重疊分數，
 *      分數明顯勝出（且過門檻）才自動搬；否則列進 _tmp 待人工裁決，不亂猜。
 * 搬的那一端（/comments/admin/rekey）不覆寫已有內容的目的地，舊 key 不存在就略過，
 * 所以這支腳本可以重複執行。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
fs.readFileSync(path.join(ROOT, '.env'), 'utf-8').split('\n').forEach(l => {
  const i = l.indexOf('=');
  if (i > 0 && !l.trim().startsWith('#')) process.env[l.slice(0, i).trim()] = l.slice(i + 1).trim();
});

const args = process.argv.slice(2);
const has = k => args.includes('--' + k);
const val = k => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };

const APPLY = has('apply');
const API = val('api') || process.env.BACKEND_URL || 'https://api.examking.tw';
const SECRET = process.env.ADMIN_SECRET;
// 分數門檻：最佳候選至少要這麼多字重疊，且要比第二名多出這麼多倍，才算「明顯勝出」。
const MIN_SCORE = 4;
const MIN_RATIO = 2;

if (!SECRET) {
  console.error('❌ .env 裡沒有 ADMIN_SECRET');
  process.exit(1);
}

// ---------- 題庫索引：題號 → [{ exam, question, options }] ----------
function loadBanks() {
  const byId = new Map();
  for (const f of fs.readdirSync(ROOT).filter(x => /^questions.*\.json$/.test(x))) {
    const exam = f.replace(/^questions-?/, '').replace(/\.json$/, '') || 'doctor1';
    let arr;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf-8'));
      arr = d.questions || d;
    } catch { continue; }
    if (!Array.isArray(arr)) continue;
    for (const q of arr) {
      if (q == null || q.id == null) continue;
      const k = String(q.id);
      if (!byId.has(k)) byId.set(k, []);
      byId.get(k).push({ exam, q });
    }
  }
  return byId;
}

// ---------- 留言 vs 題目的字元重疊分數 ----------
// 中文沒有詞界，這裡用 2-gram 交集當相似度，純本機計算，不呼叫任何 API。
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;
function grams(text) {
  const s = String(text || '').normalize('NFKC').replace(/\s+/g, '');
  const out = new Set();
  for (let i = 0; i + 1 < s.length; i++) {
    const g = s.slice(i, i + 2);
    if (CJK.test(g) || /^[A-Za-z]{2}$/.test(g)) out.add(g);
  }
  return out;
}
function score(commentText, entry) {
  const hay = grams(`${entry.q.question || ''} ${Object.values(entry.q.options || {}).join(' ')}`);
  let n = 0;
  for (const g of grams(commentText)) if (hay.has(g)) n++;
  return n;
}

async function dump() {
  const res = await fetch(`${API}/comments/admin/dump`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: SECRET }),
  });
  if (!res.ok) throw new Error(`dump ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function rekey(map, apply) {
  const res = await fetch(`${API}/comments/admin/rekey`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: SECRET, map, apply }),
  });
  if (!res.ok) throw new Error(`rekey ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

(async () => {
  const byId = loadBanks();
  const examIds = new Set();
  for (const list of byId.values()) for (const e of list) examIds.add(e.exam);

  const store = await dump();
  console.log(`📥 匯出：${store.targets} 個 target、${store.total} 則留言`);

  const legacy = [], already = [], notQuestion = [];
  for (const [target, list] of Object.entries(store.comments)) {
    if (!target.startsWith('q_')) { notQuestion.push(target); continue; }
    const rest = target.slice(2);
    if (examIds.has(rest.split('_')[0])) { already.push(target); continue; }
    legacy.push([target, rest, list]);
  }
  console.log(`   已帶 examId: ${already.length}｜留言板/筆記等其他 target: ${notQuestion.length}｜待搬: ${legacy.length}`);

  const manualMap = val('map') ? JSON.parse(fs.readFileSync(val('map'), 'utf-8')) : null;
  const map = {}, unresolved = [], orphan = [];

  for (const [target, qid, list] of legacy) {
    if (manualMap && manualMap[target]) { map[target] = manualMap[target]; continue; }

    const cands = byId.get(qid) || [];
    if (!cands.length) { orphan.push({ target, qid, n: list.length }); continue; }
    if (cands.length === 1) { map[target] = `q_${cands[0].exam}_${qid}`; continue; }

    // 多個考試共用這個題號 → 用留言內容挑
    const text = list.filter(c => !c.deleted).map(c => c.text).join(' ');
    const ranked = cands
      .map(e => ({ exam: e.exam, s: score(text, e), stem: String(e.q.question || '').slice(0, 60) }))
      .sort((a, b) => b.s - a.s);
    const [top, second] = ranked;
    if (top.s >= MIN_SCORE && (!second || top.s >= Math.max(MIN_SCORE, second.s * MIN_RATIO))) {
      map[target] = `q_${top.exam}_${qid}`;
    } else {
      unresolved.push({
        target, qid, n: list.length,
        comments: list.filter(c => !c.deleted).map(c => c.text.slice(0, 120)),
        candidates: ranked.slice(0, 6),
      });
    }
  }

  console.log(`\n=== 提議 ===`);
  console.log(`自動判定: ${Object.keys(map).length}｜待人工裁決: ${unresolved.length}｜題庫查無此 id: ${orphan.length}`);
  for (const [from, to] of Object.entries(map).slice(0, 25)) console.log(`  ${from} → ${to}`);
  if (Object.keys(map).length > 25) console.log(`  …（其餘 ${Object.keys(map).length - 25} 筆見 _tmp/comment-target-map.json）`);

  const tmp = path.join(ROOT, '_tmp');
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'comment-target-map.json'), JSON.stringify(map, null, 2));
  fs.writeFileSync(path.join(tmp, 'comment-target-unresolved.json'), JSON.stringify({ unresolved, orphan }, null, 2));
  console.log(`\n寫出 _tmp/comment-target-map.json 與 _tmp/comment-target-unresolved.json`);

  if (unresolved.length) {
    console.log(`\n--- 待人工裁決（前 5 筆）---`);
    for (const u of unresolved.slice(0, 5)) {
      console.log(`\n${u.target}（${u.n} 則）`);
      u.comments.forEach(c => console.log(`   💬 ${c}`));
      u.candidates.forEach(c => console.log(`   [${String(c.s).padStart(3)}] ${c.exam} — ${c.stem}`));
    }
  }

  const r = await rekey(map, APPLY);
  console.log(`\n=== ${APPLY ? '已搬移' : 'DRY RUN（加 --apply 才真的搬）'} ===`);
  console.log(`moved: ${r.moved.length}｜skipped: ${r.skipped.length}`);
  for (const s of r.skipped.slice(0, 20)) console.log(`  skip ${s[0]} → ${s[1]}：${s[2]}`);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
