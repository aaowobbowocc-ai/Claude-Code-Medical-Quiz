/**
 * 考選部 PDF 的共用解析器 —— 單一來源。
 *
 * 這三個函式原本在 classify-answer-vs-explanation.js / scan-missing-disputed.js /
 * verify-reported-answers.js / audit-paper-answers.js 各有一份拷貝，而且不完全一樣。
 * 最貴的一次代價：更正備註的 regex 字元類別在其中一份漏了「者」「均」，
 * 於是「答Ａ或Ｂ或Ｃ或Ｄ者給分」比對不到，連續四次把正確答案判成「答案有誤」。
 * 修一處漏三處，所以收斂到這裡。
 */

const { skeleton } = require('./moex-normalize');

/** 整份 PDF 的純文字（依 PDF 順序）。用於備註、關鍵字搜尋。 */
async function pdfText(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  let all = '';
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
    for (const b of st.blocks || []) for (const l of b.lines || []) all += (l.text || '').trim() + ' ';
  }
  return all;
}

/**
 * 更正卷備註：「第N題答Ｘ、Ｙ給分」/「答Ｘ或Ｙ或Ｚ者給分」/「第N題一律給分」。
 * ⚠️ 字元類別一定要含「者」「均」——考選部有「答Ａ或Ｂ或Ｃ或Ｄ**者**給分」這種寫法，
 * 漏掉就整筆比對不到，又會把正確答案判成錯誤（2026-09-15 連續踩四次）。
 * 回傳 { 題號: 'send分' | ['A','B'] }
 */
function parseCorrections(text) {
  const out = {};
  const i = text.indexOf('備');
  const body = i >= 0 ? text.slice(i) : text;
  for (const m of body.matchAll(/第\s*(\d{1,3})\s*題\s*(一律給分|除未作答者不給分外[^，。]*|答([ＡＢＣＤA-D、，,或者均\s]+?)[者均]?給分)/g)) {
    const n = +m[1];
    if (!m[3]) { out[n] = '送分'; continue; }
    const letters = (m[3].match(/[ＡＢＣＤA-D]/g) || [])
      .map(c => c.charCodeAt(0) > 0xFF00 ? String.fromCharCode(c.charCodeAt(0) - 0xFEE0) : c);
    if (letters.length) out[n] = [...new Set(letters)];
  }
  return out;
}

/**
 * 題號 → 每題的題幹骨架。用來判斷「我們這題出自哪一張卷、原本是第幾題」。
 * 走版面錨點（`12.`開頭的行）切塊，不用整份文字硬切，跨頁也不會亂。
 */
async function pdfStems(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const lines = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').trim();
      if (t) lines.push({ p, y: Math.round(l.bbox.y), x: Math.round(l.bbox.x), t });
    }
  }
  // 同一列的 text run 之間 y 可能差 1~2px（字級/上下標不同），直接用 y 排序會把
  // 右側的選項排到左側之前 → 選項整組被轉一格。（102030 基礎言語科學 #22/#23 實測）
  // 先把 y 分桶成列，再依 x 排，才是真正的閱讀順序。
  const YB = 6;
  lines.sort((a, b) => a.p - b.p || Math.round(a.y / YB) - Math.round(b.y / YB) || a.x - b.x);
  const out = new Map();
  let cur = null;
  for (const l of lines) {
    const m = l.t.match(/^(\d{1,3})\s*[.．、]\s*(.*)$/);
    if (m && !/^[A-D]\s*[.．、]/.test(l.t)) {
      if (cur) out.set(cur.num, skeleton(cur.txt));
      cur = { num: +m[1], txt: m[2] };
      continue;
    }
    if (cur) cur.txt += l.t;
  }
  if (cur) out.set(cur.num, skeleton(cur.txt));
  if (out.size >= 10) return out;

  // ── 幾何版型 fallback ────────────────────────────────────────────
  // 護理師、中醫、聽力師等不少卷的題號是**獨立一行的純數字**（沒有「.」），
  // 選項也沒有 A./B./C./D. 標記，只靠縮排區分：
  //     x52 "9"
  //     x69 "林先生是初診斷為糖尿病的病人，下列護理工作何者…"
  //     x69 "告訴林先生糖尿病飲食的重要性…"
  // 上面那套標記式解析對這種卷回傳 0~1 題，於是整個考試在對齊體檢裡變成
  // 「原卷解析不足無法判斷」——護理師 161 卷、中醫二階 96 卷都卡在這。
  // 判法：題號那一行的 x 會明顯小於內文的 x（縮排差 ~17pt），用眾數抓內文 x。
  const xs = {};
  for (const l of lines) xs[l.x] = (xs[l.x] || 0) + 1;
  const bodyX = +Object.entries(xs).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!Number.isFinite(bodyX)) return out;

  const marks = [];
  lines.forEach((l, i) => {
    if (l.x >= bodyX - 6) return;                 // 沒有縮排，不是題號
    const m = l.t.match(/^(\d{1,3})$/);           // 純數字才算
    if (!m) return;
    const n = +m[1];
    if (n < 1 || n > 200) return;
    marks.push({ num: n, i });
  });
  if (marks.length < 10) return out;

  const geo = new Map();
  for (let k = 0; k < marks.length; k++) {
    const from = marks[k].i + 1;
    const to = k + 1 < marks.length ? marks[k].i === marks[k + 1].i ? from : marks[k + 1].i : lines.length;
    const txt = lines.slice(from, to).map(l => l.t).join('');
    // 題號可能重複出現（跨頁頁首、答案卷），保留第一次
    if (!geo.has(marks[k].num) && txt) geo.set(marks[k].num, skeleton(txt));
  }
  return geo.size > out.size ? geo : out;
}

/** 題號 → 四個選項文字。標記式（A.選項）與幾何版型都試。 */
async function pdfOptions(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const lines = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
    for (const b of st.blocks || []) {
      for (const l of b.lines || []) {
        const t = (l.text || '').trim();
        if (!t) continue;
        const y = Math.round(l.bbox.y);
        if (y < 75) continue;
        if (/^(代號|頁次|座號)[：:]/.test(t)) continue;
        lines.push({ p, y, x: Math.round(l.bbox.x), t });
      }
    }
  }
  // 同一列的 text run 之間 y 可能差 1~2px（字級/上下標不同），直接用 y 排序會把
  // 右側的選項排到左側之前 → 選項整組被轉一格。（102030 基礎言語科學 #22/#23 實測）
  // 先把 y 分桶成列，再依 x 排，才是真正的閱讀順序。
  const YB = 6;
  lines.sort((a, b) => a.p - b.p || Math.round(a.y / YB) - Math.round(b.y / YB) || a.x - b.x);

  // 標記式：`12.題幹` + `A.選項`
  const out = new Map();
  let cur = null;
  for (const l of lines) {
    const mq = l.t.match(/^(\d{1,3})\s*[.．、]\s*(.+)$/);
    const mo = l.t.match(/^([A-D])\s*[.．、]\s*(.*)$/);
    if (mq && !mo) { if (cur && cur.opts.length === 4) out.set(cur.num, cur.opts.slice()); cur = { num: +mq[1], opts: [] }; continue; }
    if (!cur) continue;
    if (mo) { cur.opts.push(mo[2]); continue; }
    if (cur.opts.length) cur.opts[cur.opts.length - 1] += l.t;
  }
  if (cur && cur.opts.length === 4) out.set(cur.num, cur.opts.slice());
  if (out.size) return out;

  // 標記式抓不到 → 改用幾何版型：題號獨立一行（x<55 純數字），選項無字母標記，
  // 靠 y 分列、x 分欄還原成格子，取每題的最後 4 格當選項。
  const marks = [];
  lines.forEach((l, i) => { if (l.x < 55 && /^\d{1,3}$/.test(l.t)) marks.push({ num: +l.t, i }); });
  const GAP = 45, ROW_TOL = 8;
  for (let mi = 0; mi < marks.length; mi++) {
    const from = marks[mi].i + 1;
    const to = mi + 1 < marks.length ? marks[mi + 1].i : lines.length;
    const block = lines.slice(from, to);
    const rows = [];
    for (const l of block) {
      let r = rows.find(x => x.p === l.p && Math.abs(x.y - l.y) <= ROW_TOL);
      if (!r) { r = { p: l.p, y: l.y, items: [] }; rows.push(r); }
      r.items.push(l);
    }
    rows.sort((a, b) => a.p - b.p || a.y - b.y);
    const cells = [];
    rows.forEach((row, ri) => {
      row.items.sort((a, b) => a.x - b.x);
      let cur2 = null;
      for (const it of row.items) {
        if (cur2 && it.x - cur2.startX <= GAP) cur2.t += it.t;
        else { cur2 = { x: it.x, startX: it.x, t: it.t, row: ri }; cells.push(cur2); }
      }
    });
    cells.sort((a, b) => a.row - b.row || a.x - b.x);
    const texts = cells
      .map(c => c.t.normalize('NFC').replace(/^[-�]?\s*/, '').trim())
      .filter(Boolean);
    if (texts.length >= 4) out.set(marks[mi].num, texts.slice(-4));
  }
  return out;
}

/** 整行（整段）只有一個光禿禿的圈號，後面什麼字都沒有。 */
const BARE_MARK = /^[①-⑳]$/;

/**
 * 標出「插圖的標籤列」—— 四張小圖各自在下方印一個 ①②③④ 的那一列。
 *
 *   tcm2 099010 卷三 #24 ── 題幹收在 y=331，標記全在 y≈466：
 *   x=87「①」x=192「②」x=298「③」x=415「④」，正好是四張圖的正下方。
 * 不濾掉的話這一列會被當成題幹換行接上去，題庫就多出一截「①②③④」
 * （而且 ③④ 的 y 只差 2px，排序時還會對調成「①②④③」）。
 *
 * 判準是「整列只有裸圈號，沒有別的字」，而且要用**原始 y**分群，
 * 不能用排序用的 y 分桶：
 *   營養師 106030 膳食療養學 #21 的項目清單是
 *     y=320 x=401「ask」 y=321 x=390「①」 y=320 x=438「assess」…
 *   文字與標記差 1px，分桶（YB=6）剛好把它們切成兩桶，標記就變成
 *   「①②③④」連續四段 —— 長得跟插圖標籤列一模一樣。用原始 y ±3px
 *   分群就看得出那一列裡還有 ask/assess/assist/assign，不是標籤列。
 *
 * 只能拿去濾題幹。選項本身就是 ①②③④ 的卷是存在的
 * （medlab 099010 臨床生理學與病理學 #12），拿去濾選項會整題清空。
 */
const ROW_TOL = 3;
function markFigureLabels(lines) {
  let i = 0;
  while (i < lines.length) {
    let j = i;
    // 同一列：同一頁、y 差在 ±ROW_TOL 內（lines 此時仍是 PDF 原始順序）
    while (j + 1 < lines.length && lines[j + 1].p === lines[i].p
      && Math.abs(lines[j + 1].y - lines[i].y) <= ROW_TOL) j++;
    const row = lines.slice(i, j + 1);
    if (row.length >= 2 && row.every((l) => BARE_MARK.test(l.t))) {
      for (const l of row) l.fig = true;
    }
    i = j + 1;
  }
  return lines;
}

/**
 * 題號 → { stem, options }，題幹與選項都保留原文（只做 NFC）。
 * 補卷／重建題目時用這個，不要用 skeleton 過的 pdfStems（那是比對用的）。
 *
 * ⚠️ 選項一定要去掉「A.」開頭的標記。2026-09-15 重建藥師卷一時用了另一支
 * 解析器，2,341 個選項連「A.」一起存進題庫，前端就會顯示「A. A.mg/hr」。
 */
async function pdfQuestions(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const lines = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').trim();
      // 頁首／頁尾一定要在這裡濾掉。幾何版型是靠「題塊的最後四行＝選項」切的，
      // 跨頁時「代號：11040」「頁次：4－2」會落在題塊尾端，直接變成選項 C、D。
      // （2026-09-16 補社工師時實際發生，198 題的選項變成頁首。）
      const tn = t.normalize('NFC');
      if (/^(代號|頁次|座號|等別|類科名稱|科目名稱|考試時間|考試名稱)\s*[：:]/.test(tn)) continue;
      if (/^※/.test(tn)) continue;
      // 卷面的節標題與作答說明也要濾掉，理由同上：它們落在題塊尾端時會被當成
      // 最後一個選項，或黏在最後一個選項的後面
      //   「反對過度漫長的旅行二、複選題（第36 題至第45 題，占30 分）說明：每題3 分」
      // （2026-11-27 補鐵路國文時實測，111070 #35、112070 #34/#35 都中）。
      if (/^[一二三四五六七八九十]+\s*、\s*(單|複|選擇|填充|非選|是非|問答|申論|測驗)/.test(tn)) continue;
      if (/^說\s*明\s*[：:]/.test(tn)) continue;
      // 說明那一行**換行的後半段**不是以「說明：」開頭，光看行首濾不掉：
      //   「部答對者，得3 分；答錯一個選項者，得1.8 分；答錯二個選項者，得0 分」
      // 複選題的計分說明特別長，一定會換行。
      if (/答[錯對][一二三四五]?個選項者|^部答對者|不予計分|複選作答者|未作答|該題以零分|答錯多於/.test(tn)) continue;
      lines.push({ p, y: Math.round(l.bbox.y), x: Math.round(l.bbox.x), t: tn });
    }
  }
  // 同一列的 text run 之間 y 可能差 1~2px（字級/上下標不同），直接用 y 排序會把
  // 右側的選項排到左側之前 → 選項整組被轉一格。（102030 基礎言語科學 #22/#23 實測）
  // 先把 y 分桶成列，再依 x 排，才是真正的閱讀順序。
  const YB = 6;
  // 插圖標籤列要在分桶**之前**用原始 y 認出來（理由見 markFigureLabels）。
  markFigureLabels([...lines].sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x));
  lines.sort((a, b) => a.p - b.p || Math.round(a.y / YB) - Math.round(b.y / YB) || a.x - b.x);

  const out = new Map();
  let cur = null;
  const flush = () => {
    if (cur && cur.opts.length === 4 && cur.stem.trim()) {
      out.set(cur.num, { stem: cur.stem.trim(), options: cur.opts.map(o => o.trim()) });
    }
  };
  for (const l of lines) {
    const mo = l.t.match(/^([A-D])\s*[.．、]\s*(.*)$/);
    const mq = l.t.match(/^(\d{1,3})\s*[.．、]\s*(.*)$/);
    if (mq && !mo) { flush(); cur = { num: +mq[1], stem: mq[2], opts: [] }; continue; }
    if (!cur) continue;
    if (mo) { cur.opts.push(mo[2]); continue; }
    if (!cur.opts.length && l.fig) continue;                     // 插圖標籤列，不是題幹
    if (cur.opts.length) cur.opts[cur.opts.length - 1] += l.t;   // 選項換行接續
    else cur.stem += l.t;                                        // 題幹換行接續
  }
  flush();
  if (out.size >= 10) return out;

  // ── 幾何版型 fallback ────────────────────────────────────────────
  // 社工師、護理師等不少卷長這樣（題號獨立一行、選項沒有 A./B./C./D.）：
  //     x40 "8"
  //     x58 "1980 年我國通過社會福利三項立法，有關其立法背景及內容之敘述，下列何者錯誤？"
  //     x58 "其目的在轉移1970 年代之政治民主化的抗爭"     ← 選項 A
  //     x58 …（共四行選項）
  // 題幹與選項的 x 相同，分不出來，只能靠「題塊的最後四行是選項、其餘是題幹」。
  // 這個規則在選項自己跨行時會切錯，所以下面加了長度一致性檢查，
  // 切不乾淨的題寧可不回傳，讓呼叫端當成解析失敗而不是寫進錯資料。
  const xs = {};
  for (const l of lines) xs[l.x] = (xs[l.x] || 0) + 1;
  const bodyX = +Object.entries(xs).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!Number.isFinite(bodyX)) return out;

  const marks = [];
  lines.forEach((l, i) => {
    if (l.x >= bodyX - 6) return;
    const m = l.t.match(/^(\d{1,3})$/);
    if (!m) return;
    const n = +m[1];
    if (n >= 1 && n <= 200) marks.push({ num: n, i });
  });
  if (marks.length < 10) return out;

  const geo = new Map();
  for (let k = 0; k < marks.length; k++) {
    const from = marks[k].i + 1;
    const to = k + 1 < marks.length ? marks[k + 1].i : lines.length;
    // 保留原始的 line 物件：題幹那一段要靠 l.fig 濾掉插圖標籤列。
    const blockL = lines.slice(from, to).filter(l => l.t.trim());
    const block = blockL.map(l => l.t.trim());
    const stemOf = (n) => blockL.slice(0, n).filter(l => !l.fig).map(l => l.t.trim()).join('');
    if (block.length < 5) continue;                    // 至少 1 行題幹 + 4 行選項

    // 這些卷其實有選項標記,只是印成 PUA 造字（U+E18C~U+E18F 就是 ⒶⒷⒸⒹ,
    // 各家卷用的碼位不同）。有標記就用標記切,不要猜——「最後四行＝選項」
    // 碰到選項自己跨行就會把上一個選項的後半段當成一個選項,
    // 而續行是沒有標記的,用標記切自然就把它接回去了。
    // ⚠️ 只有 ⒶⒷⒸⒹ(U+24B6~) 與 PUA 造字算選項標記。
    // ①②③(U+2460~) 不算——它是選項**內容**的一部分：「僅①②」「①→②→③」
    // 這種題型很常見，把它當標記會把選項切成「①」「①」「①」這種碎片
    // （臨床心理 106030 整批壞掉就是這樣來的）。
    const isMark = (t) => /^[-Ⓐ-ⓩ]/.test(t);
    const markIdx = block.map((t, i) => (isMark(t) ? i : -1)).filter(i => i >= 0);
    let stem, opts;
    if (markIdx.length === 4 && markIdx[0] > 0) {
      stem = stemOf(markIdx[0]);
      opts = markIdx.map((mi, oi) => {
        const end = oi + 1 < markIdx.length ? markIdx[oi + 1] : block.length;
        return block.slice(mi, end).join('').replace(/^[-Ⓐ-ⓩ]\s*/, '');
      });
    } else {
      // 沒有標記可用,只能假設最後四行是選項。這個假設在選項跨行時會破,
      // 所以下面用長度一致性把切不乾淨的整題擋掉。
      opts = block.slice(-4);
      stem = stemOf(block.length - 4);
      const lens = opts.map(o => o.length).sort((a, b) => a - b);
      if (lens[3] > lens[0] * 4 || lens[3] - lens[0] > 60) continue;
      if (opts.some(o => /^[，、。；：）」]/.test(o))) continue;
    }
    if (!stem || opts.some(o => !o)) continue;
    // PUA 造字不能留在題庫裡,前端會顯示成豆腐字
    const clean = (t) => t.replace(/[-]/g, '').trim();
    stem = clean(stem);
    opts = opts.map(clean);
    if (!stem || opts.some(o => !o)) continue;

    if (geo.has(marks[k].num)) continue;               // 跨頁頁首重複，保留第一次
    geo.set(marks[k].num, { stem, options: opts });
  }
  return geo.size > out.size ? geo : out;
}

module.exports = { pdfText, parseCorrections, pdfStems, pdfOptions, pdfQuestions };
