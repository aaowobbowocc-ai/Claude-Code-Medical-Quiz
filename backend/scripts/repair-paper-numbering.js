#!/usr/bin/env node
/**
 * 修「同一張卷裡有兩題掛同一個題號」—— 題數看起來是滿的，而且兩題的內容
 * 都是真的，所以缺題盤點、答案對齊率、選項稽核一條都看不到。
 *
 * 一個題號被兩題佔住，必然代表另一個題號是空的。實際抓到的三種成因：
 *   · 醫師一階 106100 醫學(一) #52 被塞到 #53 → #52 變成缺題，而 #53 有兩題。
 *   · 醫師一階 106100 醫學(一) #22 裝的其實是**醫學(二) #20**（跨科目），
 *     兩邊同時出現「一格有兩題」與「一個題號空著」。
 *   · 中醫二階 102110 中醫臨床醫學(一) #44 同一題存了兩份（舊的抽題把題幹裡的
 *     「48 歲」當成題號，id 還留著 _48 的痕跡），整卷 81 題但原卷只有 80 題。
 *
 * 誰該待在哪個題號不靠猜：拿考選部原卷，問「這一題的題幹印在第幾題」。
 *   · 原卷說是別的題號、而那個題號在題庫裡是空的 → 搬過去。
 *   · 原卷在同場次**別的科目**找得到、而那邊那個題號是空的 → 連科目一起搬。
 *   · 兩份都對到同一個題號、選項與答案也一樣 → 是重複存檔，留文字乾淨的那份。
 * 收完之後剩下的空題號，原卷解得出來、答案卷也給了單一字母答案的，就補回去。
 *
 * 比對不能只用題幹前綴：
 *   · 「下列何者不發出肋間動脈？」整句才 11 個字，前綴 18 字的門檻一律落空。
 *   · 考選部 PDF 的文字層本身可能有豆腐字（醫學(二) #44 的「我國法□規定」），
 *     骨架比對會對不上，所以要退一步用最長共同子序列的比率。
 *   · 反過來說，**題庫比原卷乾淨**的情況是真的存在（上面那題題庫是完整的），
 *     所以補題時原卷帶豆腐字就不補，不要用壞的去蓋好的。
 *
 * 只處理「有重複題號」的卷，所以修好之後再跑一次什麼都不會動
 * （不是硬編清單，可以重跑，見 feedback_fix_ledger_rerun）。
 * 整卷缺題是 fill-missing-papers.js 的事，這支不碰。
 *
 *   node scripts/repair-paper-numbering.js [--apply] [--exam=doctor1]
 */
const fs = require('fs');
const path = require('path');
const { identifyPaper, rebuildOne, KEYS, cmp } = require('./lib/moex-one-question-rebuild');
const { skeleton } = require('./lib/moex-normalize');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const ONLY = (process.argv.find((a) => a.startsWith('--exam=')) || '').split('=')[1];
/** 豆腐字與私用區：原卷的文字層壞掉的訊號，不能拿來蓋題庫。 */
const JUNK = /[�-]/;

/** 題組情境是印在卷上的引言，原卷那個題號只有「承上題…」那一段。 */
const body = (q) => {
  const s = String(q.question || '');
  if (!s.startsWith('【題組情境】')) return s;
  const seg = s.split('\n\n');
  return seg[seg.length - 1];
};

/** 最長共同子序列佔 a 的比率。a 是題庫那一段（短的那個）。 */
function lcsRatio(a, b) {
  if (!a.length || !b.length) return 0;
  const x = a.slice(0, 160), y = b.slice(0, 220);
  let prev = new Int32Array(y.length + 1);
  let cur = new Int32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let k = 1; k <= y.length; k++) {
      cur[k] = x[i - 1] === y[k - 1] ? prev[k - 1] + 1 : Math.max(prev[k], cur[k - 1]);
    }
    const t = prev; prev = cur; cur = t; cur.fill(0);
  }
  return prev[y.length] / x.length;
}

/**
 * 這段題幹印在原卷第幾題。先找「原卷那題完整包含它」的（最強），
 * 找不到才放寬到子序列比率 ≥ 0.85 且長度相近。兩個以上一律回 null ——
 * 分辨不出來的時候，下游會走「保留」而不是搬或刪。
 */
function whereInPaper(paper, text) {
  const k = skeleton(text);
  if (k.length < 8) return null;
  const strong = [], fuzzy = [];
  const seen = new Set();
  for (const src of [paper.off, paper.off2]) {
    if (!src) continue;
    for (const [n, v] of src.entries()) {
      if (seen.has(+n)) continue;
      seen.add(+n);
      const s = skeleton(v.stem);
      if (!s) continue;
      if (s.includes(k)) { strong.push(+n); continue; }
      const ratio = Math.min(k.length, s.length) / Math.max(k.length, s.length);
      if (ratio >= 0.7 && lcsRatio(k, s) >= 0.85) fuzzy.push(+n);
    }
  }
  const pool = strong.length ? strong : fuzzy;
  return pool.length === 1 ? pool[0] : null;
}

/**
 * 補進來的題要掛哪個 subject_tag：先用「同科目裡跟它共用罕見詞的題」投票
 * （「星狀膠細胞」「寡突神經膠質」這種詞只會出現在同一個 stage 的題裡），
 * 門檻要用絕對次數，用百分比的話大科目會把「middle ear」這種泛用詞也算進去。
 * 投不出來才退回鄰居題號的 tag。見 project_classification_system。
 */
function pickTag(all, subject, text) {
  const pool = all.filter((q) => q.subject === subject && q.subject_tag);
  if (!pool.length) return null;
  const terms = String(text).match(/[一-鿿]{3,}|[A-Za-z][A-Za-z-]{5,}/g) || [];
  const uniq = [...new Set(terms.map((t) => t.toLowerCase()))];
  const corpus = pool.map((q) => (String(q.question) + JSON.stringify(q.options || {})).toLowerCase());
  const votes = {}, by = {};
  for (const t of uniq) {
    const idx = [];
    for (let i = 0; i < corpus.length; i++) if (corpus[i].includes(t)) idx.push(i);
    if (!idx.length || idx.length > 6) continue; // 出現超過 6 題就不算罕見詞
    for (const i of idx) {
      const q = pool[i];
      const k = [q.subject_tag, q.subject_name, q.stage_id].join('\u0001');
      votes[k] = (votes[k] || 0) + 1 / idx.length;
      (by[k] = by[k] || new Set()).add(t);
    }
  }
  const best = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0];
  if (!best) return null;
  return { tag: best.split('\u0001'), how: '罕見詞 ' + [...by[best]].slice(0, 3).join('／') };
}
function neighborTag(group, num) {
  const near = group.slice().sort((a, b) => Math.abs(a.number - num) - Math.abs(b.number - num));
  const c = {};
  for (const q of near.slice(0, 6)) {
    if (!q.subject_tag) continue;
    const k = [q.subject_tag, q.subject_name, q.stage_id].join('\u0001');
    c[k] = (c[k] || 0) + 1;
  }
  const best = Object.keys(c).sort((a, b) => c[b] - c[a])[0];
  return best ? { tag: best.split('\u0001'), how: '鄰居題號' } : null;
}

/** 兩份是不是同一題的重複存檔：選項四格與答案都一樣才算。 */
const sameRecord = (a, b) => String(a.answer) === String(b.answer)
  && KEYS.every((k) => cmp((a.options || {})[k] || '') === cmp((b.options || {})[k] || ''));
/** 文字乾淨程度：沒有豆腐字優先，其次字多的（被吃掉字的那份比較短）。 */
const cleanliness = (q) => (JUNK.test(String(q.question)) ? 0 : 10000) + cmp(q.question).length;

(async () => {
  const files = fs.readdirSync(BK).filter((f) => /^questions(-.*)?\.json$/.test(f) && !/\.bak/.test(f));
  let moved = 0, crossed = 0, dropped = 0, added = 0, left = 0;

  for (const f of files) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (ONLY && exam !== ONLY) continue;
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions;
    if (!arr) continue;

    const groups = {};
    for (const q of arr) {
      if (!q.exam_code || q.number == null) continue;
      (groups[q.exam_code + '|' + q.subject] = groups[q.exam_code + '|' + q.subject] || []).push(q);
    }
    const brokenKeys = Object.keys(groups).filter((k) => {
      const c = {};
      for (const q of groups[k]) c[q.number] = (c[q.number] || 0) + 1;
      return Object.values(c).some((n) => n > 1);
    });
    if (!brokenKeys.length) continue;

    const papers = {};
    const getPaper = async (code, subject) => {
      const key = code + '|' + subject;
      if (papers[key] !== undefined) return papers[key];
      papers[key] = null;
      const items = (groups[key] || []).filter((q) => !q.incomplete);
      if (items.length < 6) return papers[key];
      try { papers[key] = await identifyPaper({ exam, code, subject, siblings: items, broken: [] }); }
      catch (e) { console.log('    (認卷例外 ' + e.message + ')'); }
      return papers[key];
    };

    let dirty = false;
    for (const key of brokenKeys) {
      const code = key.slice(0, key.indexOf('|'));
      const subject = key.slice(code.length + 1);
      const group = groups[key];
      const p = await getPaper(code, subject);
      console.log('\n=== ' + exam + ' ' + code + ' ' + subject
        + (p ? '（命中率 ' + (p.hit * 100).toFixed(0) + '%、原卷 ' + p.off.size + ' 題）' : '（認不出原卷）'));
      if (!p) { left += group.length; continue; }

      const cnt = {};
      for (const q of group) cnt[+q.number] = (cnt[+q.number] || 0) + 1;

      for (const n of Object.keys(cnt).filter((x) => cnt[x] > 1).map(Number)) {
        const tied = group.filter((q) => +q.number === n);
        const where = new Map(tied.map((q) => [q, whereInPaper(p, body(q))]));
        const truth = tied.filter((q) => where.get(q) === n);

        // 兩份都對到這個題號 → 重複存檔，留乾淨的那份
        if (truth.length > 1) {
          const keep = truth.slice().sort((a, b) => cleanliness(b) - cleanliness(a))[0];
          for (const q of truth) {
            if (q === keep) continue;
            if (!sameRecord(keep, q)) { console.log('  ⊘ #' + n + ' 兩份都對到這題，但選項或答案不同，保留'); left++; continue; }
            console.log('  ✗ #' + n + ' 重複存檔（id ' + q.id + '），刪掉；留 id ' + keep.id);
            console.log('      刪 ' + String(q.question).replace(/\s+/g, ' ').slice(0, 60));
            console.log('      留 ' + String(keep.question).replace(/\s+/g, ' ').slice(0, 60));
            arr.splice(arr.indexOf(q), 1); group.splice(group.indexOf(q), 1); dirty = true;
            cnt[n]--; dropped++;
          }
        }

        for (const q of tied) {
          if (!group.includes(q)) continue;
          const w = where.get(q);
          const label = String(body(q)).replace(/\s+/g, ' ').slice(0, 42);
          if (w === n) { console.log('  ○ #' + n + ' ' + label + ' → 原卷就是這一題'); continue; }
          if (w && !cnt[w]) {
            console.log('  ✓ #' + n + ' ' + label + ' → 原卷其實是 #' + w + '，搬過去');
            q.number = w; delete q.incomplete; delete q.incomplete_reason; dirty = true;
            cnt[w] = 1; cnt[n]--; moved++; continue;
          }
          // 原卷這張找不到：同場次別的科目有沒有，而且那邊那個題號是空的
          let hit = null;
          for (const k2 of Object.keys(groups)) {
            if (k2 === key || !k2.startsWith(code + '|')) continue;
            const sub2 = k2.slice(code.length + 1);
            const p2 = await getPaper(code, sub2);
            if (!p2) continue;
            const w2 = whereInPaper(p2, body(q));
            if (!w2 || (groups[k2] || []).some((x) => +x.number === w2)) continue;
            hit = { sub2, w2 };
            break;
          }
          if (hit) {
            const t = pickTag(arr, hit.sub2, body(q) + JSON.stringify(q.options || {}))
              || neighborTag(groups[code + '|' + hit.sub2] || [], hit.w2);
            console.log('  ✓ #' + n + ' ' + label + ' → 其實是 ' + hit.sub2 + ' #' + hit.w2 + '，連科目一起搬'
              + (t ? '（tag ' + t.tag[0] + '，' + t.how + '）' : ''));
            q.subject = hit.sub2; q.number = hit.w2;
            if (t) { q.subject_tag = t.tag[0]; q.subject_name = t.tag[1]; q.stage_id = Number(t.tag[2]); }
            delete q.incomplete; delete q.incomplete_reason; dirty = true;
            (groups[code + '|' + hit.sub2] || []).push(q);
            group.splice(group.indexOf(q), 1);
            cnt[n]--; crossed++; continue;
          }
          console.log('  ⊘ #' + n + ' ' + label + ' → 原卷對不上也刪不得，保留');
          left++;
        }
      }

      // 收完之後還空著的題號，原卷解得出來就補回去
      const now = new Set(group.map((q) => +q.number));
      const max = Math.max(...group.map((q) => +q.number), 0);
      const gaps = [];
      for (let i = 1; i <= max; i++) if (!now.has(i)) gaps.push(i);
      if (!gaps.length) continue;
      const numIds = arr.map((q) => Number(q.id)).filter(Number.isFinite);
      let nextId = (numIds.length ? Math.max(...numIds) : 0) + 1;
      for (const n of gaps) {
        const r = rebuildOne(p, { number: n }, null);
        if (!r.ok) { console.log('  ⊘ #' + n + ' 空著，補不了：' + r.reason); left++; continue; }
        if (JUNK.test(r.stem + Object.values(r.options).join(''))) {
          console.log('  ⊘ #' + n + ' 空著，但原卷這一題的文字層有豆腐字，不補'); left++; continue;
        }
        const t = pickTag(arr, subject, r.stem + JSON.stringify(r.options)) || neighborTag(group, n);
        const seed = group[0];
        const q = {
          id: nextId++, roc_year: seed.roc_year, session: seed.session, exam_code: code,
          subject, subject_tag: t ? t.tag[0] : seed.subject_tag,
          subject_name: t ? t.tag[1] : seed.subject_name,
          stage_id: t ? Number(t.tag[2]) : seed.stage_id,
          number: n, question: r.stem, options: r.options, answer: r.answer, explanation: '',
        };
        console.log('  ＋ #' + n + ' 補回來  ans=' + r.answer + (t ? '  tag=' + t.tag[0] + '（' + t.how + '）' : ''));
        console.log('      ' + r.stem.replace(/\s+/g, ' ').slice(0, 76));
        for (const k of KEYS) console.log('        ' + k + '. ' + String(r.options[k]).replace(/\s+/g, ' ').slice(0, 64));
        arr.push(q); group.push(q); dirty = true;
        added++;
      }
    }
    if (APPLY && dirty) fs.writeFileSync(path.join(BK, f), JSON.stringify(j, null, 2) + '\n', 'utf8');
  }
  console.log('\n' + (APPLY ? '已改' : '可改') + '：同卷搬 ' + moved + '｜跨科目搬 ' + crossed
    + '｜刪重複 ' + dropped + '｜補空題號 ' + added + '｜保留 ' + left);
})();
