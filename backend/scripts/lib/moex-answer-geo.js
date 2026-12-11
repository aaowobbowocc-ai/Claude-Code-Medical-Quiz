/**
 * 通用「測驗式試題標準答案」解析。考選部至少有四種版型：
 *   1. 題號「第1題」在上、答案在正下方
 *   2. 題號「1」在左、答案在右
 *   3. 題號列整列省略，答案全形（Ｃ）且第一個黏在「答案」標籤上 → 只能靠閱讀順序
 *   4. 答案整列黏成一個 text run（答案BBACCC…）
 * 前兩種用座標配對；配不到時退回閱讀順序，但**只有在字母數剛好等於題數時**才敢用，
 * 否則寧可回傳空的 —— 錯位的答案比沒有答案糟糕得多。
 */
const { fetchSheet } = require('./moex-paper-resolve');
const { sameName } = require('./moex-normalize');

/**
 * 舊年度（實測 100 年）的 t=S 標準答案卷會 404，但 t=A「全類科標準答案清冊」拿得到。
 * 清冊一頁一個科目：類科名稱 / 科目名稱 + 題號區間(01-10…)與答案字串(ACCCDBCADB)
 * 上下兩列、以 x 座標對齊。回傳該科目的 Map<題號, 答案>。
 *
 * ⚠️ 已知限制：t=A 回傳哪些科目由伺服器端的查詢狀態決定，直接打網址只會拿到
 * 固定的 12 頁樣本（實測重抓 8 次內容都一樣，且不含醫師一階的醫學(一)(二)）。
 * 要指定科目得先跑 wFrmExamQandASearch.aspx 的 postback 查詢流程
 * （見 reference_moex_scraper）。所以這支目前只在「要的科目剛好在樣本裡」時有用，
 * 拿不到就回 null，由 answerMap 判定為無法驗證——不要誤以為它能涵蓋所有舊年度。
 */
async function rosterMap(code, subjectName, expected) {
  const buf = await fetchSheet('A', code, '', '');
  if (!buf) return null;
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const hits = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
    const toks = [];
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').trim().normalize('NFC');
      if (t) toks.push({ x: l.bbox.x, y: l.bbox.y, t });
    }
    /*
     * ⚠️ 一頁**不只一個科目**（實測 100030 的清冊每頁放 4 科）。
     * 原本這裡只讀該頁第一個「科目名稱：」，卻拿**整頁**的題號區間與答案字串去配對，
     * map.set 互相覆蓋，結果永遠是該頁最後一科的答案勝出 —— 2026-12-07 的全站稽核
     * 有 6 卷（醫師一階/二階、藥師、護理師、中醫師、營養師 100030）因此報 13-30%
     * 對齊率，看起來像整卷答案壞掉，其實是比到隔壁科目的答案。
     * 所以要以「科目名稱：」切段，一段一科，只在段內配對。
     */
    const heads = toks.filter(t => /^科目名稱[：:]/.test(t.t)).sort((a, b) => a.y - b.y);
    for (let i = 0; i < heads.length; i++) {
      const y0 = heads[i].y;
      const y1 = i + 1 < heads.length ? heads[i + 1].y : Infinity;
      const name = heads[i].t.replace(/^科目名稱[：:]\s*/, '');
      const exact = name === subjectName;
      if (!sameName(name, subjectName) && !exact) continue;
      const seg = toks.filter(t => t.y >= y0 && t.y < y1);
      // 類科名稱印在科目名稱**上面**，往上找最近的一個
      const ct = toks.filter(t => /^類科名稱[：:]/.test(t.t) && t.y <= y0).sort((a, b) => b.y - a.y)[0];
      const cls = ct ? ct.t.replace(/^類科名稱[：:]\s*/, '') : null;
      // 「題數：40題」是清冊自己印的硬檢查，拿來擋配錯科目
      const nt = seg.find(t => /^題數[：:]\s*\d+\s*題/.test(t.t));
      const nQ = nt ? +(/(\d+)/.exec(nt.t)[1]) : null;

      const ranges = seg.filter(t => /^(\d{1,3})\s*[-－–]\s*(\d{1,3})$/.test(t.t));
      const runs = seg.filter(t => /^[A-E]{2,10}$/.test(t.t));
      const map = new Map();
      for (const r of ranges) {
        const m = /^(\d{1,3})\s*[-－–]\s*(\d{1,3})$/.exec(r.t);
        const from = +m[1];
        // 答案字串在題號區間的下一列、x 座標相近
        const run = runs.find(u => u.y > r.y && u.y - r.y < 40 && Math.abs(u.x - r.x) < 30);
        if (!run) continue;
        run.t.split('').forEach((ch, k) => map.set(from + k, ch));
      }
      if (map.size) hits.push({ map, subject: name, cls, nQ, exact });
    }
  }
  if (!hits.length) return null;
  /*
   * 同一個科目名稱在不同類科底下各有一卷是常態（「國文」最典型），
   * 清冊又不帶我們這邊的 exam 代號，分辨不出是哪一卷時**寧可不給**
   * —— 錯位的答案比沒有答案糟糕得多。題數是唯一可用的硬檢查。
   */
  /*
   * sameName 會把「內外科護理學」與護士的「內外科護理學概要」視為同名（概要後綴被放寬掉），
   * 兩卷題數又都是 80，題數檢查分不出來。完全同名的那一個才是我們要的。
   */
  let usable = hits.some(h => h.exact) ? hits.filter(h => h.exact) : hits;
  if (usable.length > 1 && expected) {
    const byN = usable.filter(h => h.nQ === expected);
    if (byN.length) usable = byN;
    else usable = usable.filter(h => h.nQ == null);
  }
  if (usable.length !== 1) return null;
  const pick = usable[0];
  /*
   * 最後一道閘：清冊印的題數跟我們要驗的卷不一樣就不給。
   * 「國文」在 100030 的清冊裡只有中醫師那一卷（20 題），完全同名所以會被挑中，
   * 但拿去驗 80 題的國文卷就是比到別人的卷了。
   */
  if (expected && pick.nQ != null && pick.nQ !== expected) return null;
  return { map: pick.map, mode: 'roster', subject: pick.subject, cls: pick.cls, nQ: pick.nQ };
}

function tokens(st, p, out) {
  for (const b of st.blocks || []) for (const l of b.lines || []) {
    let t = (l.text || '').trim().normalize('NFKC');
    if (!t) continue;
    out.push({ p, x: l.bbox.x, cx: l.bbox.x + l.bbox.w / 2, y: l.bbox.y, w: l.bbox.w, t });
  }
}

async function sheetMap(code, c, s, expected) {
  const buf = await fetchSheet('S', code, c, s);
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const toks = [];
  for (let p = 0; p < doc.countPages(); p++)
    tokens(JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON()), p, toks);

  const nums = [], lets = [];
  for (const tk of toks) {
    const m = /^第(\d{1,3})題$/.exec(tk.t) || /^(\d{1,3})$/.exec(tk.t);
    if (m) { nums.push({ ...tk, n: +m[1] }); continue; }
    // 「答案Ｃ」這種黏字首的
    const g = /^(?:答案|標準答案)?\s*([A-E])$/.exec(tk.t);
    if (g) lets.push({ ...tk, t: g[1] });
    else if (/^(?:答案|標準答案)([A-E]{2,})$/.test(tk.t)) {
      // 整列黏成一串：依 x 均分不可靠，只記錄順序
      for (const ch of tk.t.replace(/^(?:答案|標準答案)/, '')) lets.push({ ...tk, t: ch, glued: true });
    }
  }

  const pair = (mode) => {
    const map = new Map(), used = new Set();
    for (const nd of nums) {
      let best = null;
      lets.forEach((lt, i) => {
        if (used.has(i) || lt.p !== nd.p || lt.glued) return;
        if (mode === 'below') {
          const dy = lt.y - nd.y; if (dy < 5 || dy > 32) return;
          const dx = Math.abs(lt.cx - nd.cx); if (dx > 22) return;
          if (!best || dx < best.dx) best = { dx, i, t: lt.t };
        } else {
          if (Math.abs(lt.y - nd.y) > 6) return;
          const dx = lt.x - (nd.x + nd.w); if (dx < -2 || dx > 60) return;
          if (!best || dx < best.dx) best = { dx, i, t: lt.t };
        }
      });
      if (best) { used.add(best.i); map.set(nd.n, best.t); }
    }
    return map;
  };

  const a = pair('below'), b = pair('right');
  let map = a.size >= b.size ? a : b, mode = a.size >= b.size ? 'below' : 'right';

  // 退回閱讀順序：字母數必須剛好等於題數，否則不用
  if (map.size < (expected || 0) * 0.9 && expected && lets.length === expected) {
    const ordered = lets.slice().sort((u, v) => u.p - v.p || u.y - v.y || u.x - v.x);
    map = new Map(ordered.map((l, i) => [i + 1, l.t]));
    mode = 'sequential';
  }
  return { map, mode, nums: nums.length, lets: lets.length };
}

/**
 * 第三層：99 年沒有獨立答案卷，正確選項後面直接印著「<正確答案>」
 * （見 reference_moex_answer_marked_paper）。readPaperOptions 已經把它解出來放在 marked 裡。
 *
 * ⚠️ require 放在函式內部：moex-paper-options 會 require 回本模組的同層模組，
 * 放在檔首會形成循環 require。
 */
async function markedPaperMap(code, c, s) {
  const { readPaperOptions } = require('./moex-paper-options');
  const buf = await fetchSheet('Q', code, c, s);
  if (!buf) return null;
  const mupdf = await import('mupdf');
  let r;
  try { r = readPaperOptions(mupdf, buf); } catch { return null; }
  const marked = (r && r.marked) || {};
  const map = new Map();
  for (const n of Object.keys(marked)) map.set(+n, marked[n]);
  return map.size ? { map, mode: 'marked-paper' } : null;
}

/** t=S 拿不到或配對不足時，改用 t=A 清冊。舊年度（100 年）只有清冊。 */
async function answerMap(code, c, s, expected, subjectName) {
  try {
    const r = await sheetMap(code, c, s, expected);
    if (r.map.size >= (expected || 1) * 0.9) return r;
  } catch (_) { /* t=S 不存在，往下走清冊 */ }
  if (subjectName) {
    const r = await rosterMap(code, subjectName, expected);
    if (r && r.map.size) return { ...r, nums: r.map.size, lets: r.map.size };
  }
  // 99 年：答案印在試題卷上
  const mp = await markedPaperMap(code, c, s);
  if (mp) return { ...mp, nums: mp.map.size, lets: mp.map.size };
  return { map: new Map(), mode: 'none', nums: 0, lets: 0 };
}

module.exports = { sheetMap, rosterMap, markedPaperMap, answerMap };
