#!/usr/bin/env node
/**
 * 題幹／選項裡的拉丁字母被逐字拆開：「（C h i n o o k w i n d）」。
 *
 * 成因：大考中心的 PDF 把西文逐字定位，scrape-ceec.js 走 pdf-parse，
 * 每個字之間的定位差都被還原成一個空白。使用者看到的就是 Chinook 變成
 * 「C h i n o o k」。mupdf 的 preserve-whitespace 不會拆，所以這支一律
 * **回原卷用 mupdf 重讀**，不自己判斷哪個空白是詞界。
 *
 * 做法：
 *   1. 在題庫文字裡找出「連續 3 個以上的單字元 token」這種 run。
 *   2. 把 run 去掉所有空白當 key，到原卷的**去空白全文**裡找同一段，
 *      回頭取原卷那一段的原始寫法（含它自己的空白）。
 *   3. 只有在原卷那段的空白數**真的比較少**時才替換。
 *
 * 這條守門把「原卷本來就逐字列舉」的情形自動擋掉：
 * state-it 103 #34 的「明文：a b c d e f …z」在卷上也是一字一空白，
 * key 找到的就是自己，空白數相等 → 不動。
 *
 * 另一種長得很像但**不是**這個（不要混用）：題幹尾巴那串單字母其實是
 * 插圖的標籤列（speech-therapist 100090 #25 的「E A B C D F H」），
 * 那要整段刪掉，見 [[project_figure_label_markers]]。
 *
 *   node scripts/repair-letter-spacing.js            # dry-run
 *   node scripts/repair-letter-spacing.js --apply
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const CACHE_DIR = path.join(BK, '_tmp', 'ceec-pdf');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').split('=')[1];

const SUBJ = {
  國文: 'zh', 國語文綜合能力測驗: 'zh', 英文: 'en', 社會: 'social', 自然: 'science',
  歷史: 'history', 地理: 'geography', 公民: 'civics', 公民與社會: 'civics',
  物理: 'physics', 化學: 'chemistry', 生物: 'biology', 數學甲: 'mathA', 數學乙: 'mathB',
};

/* 連續 3 個以上的單字元 token。字元限定英數與少數會黏在詞上的符號；
 * 中文不收 —— 中文本來就一字一格，收進來會把整句話當成 run。 */
const RUN = /(?:[A-Za-z0-9.][ \u00a0]{1,3}){2,}[A-Za-z0-9.]+(?![A-Za-z0-9.])/g;

let mupdf;
const hayCache = new Map();

/** 原卷全文 + 去空白索引 */
async function paperHay(tag) {
  if (hayCache.has(tag)) return hayCache.get(tag);
  const p = path.join(CACHE_DIR, `${tag}.pdf`);
  if (!fs.existsSync(p)) { hayCache.set(tag, null); return null; }
  mupdf = mupdf || await import('mupdf');
  const doc = mupdf.Document.openDocument(fs.readFileSync(p), 'application/pdf');
  const parts = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const st = JSON.parse(doc.loadPage(i).toStructuredText('preserve-whitespace').asJSON());
    for (const b of st.blocks || []) for (const l of b.lines || []) parts.push(String(l.text || ''));
  }
  const hay = parts.join('\n');
  // flat = 去掉所有空白；idx[k] = flat 第 k 個字在 hay 的位置
  let flat = '', idx = [];
  for (let i = 0; i < hay.length; i++) {
    if (/\s/.test(hay[i])) continue;
    flat += hay[i]; idx.push(i);
  }
  const v = { hay, flat, idx };
  hayCache.set(tag, v);
  return v;
}

const wsCount = (s) => (String(s).match(/\s/g) || []).length;

/** 回原卷找 run 的正確寫法；找不到／不唯一／空白沒變少就回 null */
function lookup(H, run) {
  const key = run.replace(/\s/g, '');
  if (key.length < 3) return null;
  const hits = new Set();
  let from = 0;
  for (;;) {
    const p = H.flat.indexOf(key, from);
    if (p < 0) break;
    from = p + 1;
    const slice = H.hay.slice(H.idx[p], H.idx[p + key.length - 1] + 1);
    if (/\n/.test(slice)) continue;           // 跨行的不要，接起來會把換行處的詞界弄丟
    hits.add(slice);
    if (hits.size > 1) return null;           // 卷上有兩種寫法 → 不猜
  }
  if (hits.size !== 1) return null;
  const got = [...hits][0];
  if (wsCount(got) >= wsCount(run)) return null;  // 卷上也是一字一空白 → 本來就這樣
  return got;
}

(async () => {
  const rows = [];
  const tally = {};
  const rej = (r) => { tally[r] = (tally[r] || 0) + 1; };

  for (const f of ['questions-gsat.json', 'questions-ast.json']) {
    const fp = path.join(BK, f);
    const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    let dirty = false;

    for (const q of arr) {
      if (ONLY && String(q.id) !== ONLY) continue;
      const fields = [['question', q.question]];
      for (const k of Object.keys(q.options || {})) fields.push([`options.${k}`, q.options[k]]);
      const edits = [];
      for (const [field, val] of fields) {
        const s = String(val == null ? '' : val);
        const runs = [...new Set(s.match(RUN) || [])];
        if (!runs.length) continue;
        const tag = `${q.exam_code}_${q.subject_tag || SUBJ[q.subject] || q.subject}`;
        const H = await paperHay(tag);
        if (!H) { rej('找不到原卷 PDF'); continue; }
        let next = s; const pairs = [];
        for (const run of runs) {
          const got = lookup(H, run);
          if (!got) { rej('原卷對不到或本來就這樣'); continue; }
          next = next.split(run).join(got);
          pairs.push([run, got]);
        }
        // 硬不變量：這支只准改空白。去掉空白之後一個字都不能變 ——
        // 取代字串是原卷上「同一串非空白字元」的切片，理論上一定成立，
        // 但萬一 run 的字元在 key 裡被重排或吃掉，這條會當場擋下來。
        if (next.replace(/\s/g, '') !== s.replace(/\s/g, '')) { rej('⚠️ 去空白後內容變了，已擋下'); continue; }
        if (next !== s) edits.push([field, s, next, pairs]);
      }
      if (!edits.length) continue;
      rows.push({ file: f, id: q.id, edits });
      if (APPLY) {
        for (const [field, , next] of edits) {
          if (field.startsWith('options.')) q.options[field.slice(8)] = next;
          else q[field] = next;
        }
        dirty = true;
      }
    }
    if (APPLY && dirty) atomicWriteJson(fp, j);
  }

  for (const r of rows) {
    console.log(`\n── ${r.file} id=${r.id}`);
    for (const [field, , , pairs] of r.edits) {
      for (const [run, got] of pairs) console.log(`   ${field}: ${JSON.stringify(run)} → ${JSON.stringify(got)}`);
    }
  }
  console.log(`\n${APPLY ? '已修 ' : '可修 '}${rows.length} 題`);
  if (Object.keys(tally).length) console.log('未處理：', tally);
  if (!APPLY) console.log('(試跑；加 --apply 才寫入)');
})();
