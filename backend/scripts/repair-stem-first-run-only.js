#!/usr/bin/env node
/**
 * 題幹只收到那一列的**第一段 run** —— 多段互相重疊一個字的版型。
 *
 * 考選部有一批卷（藥師一階 111020/112020/113020 卷三、104020 卷三…）每一個
 * 視覺列在 PDF 裡被切成 2～3 段 run，而且相鄰兩段**在版面上疊一個字**：
 *
 *   y517 x28  w189 "53.有關藥物口服吸收之敘述，下列何者"
 *   y517 x206 w230 "者正確？①一級吸收速率與藥物在吸收部位的濃"
 *   y517 x426 w132 "濃度及吸收量成正比 ②零"
 *
 * lib/moex-run-overlap.js 本來就會把這種列接回去（且消掉重複字），
 * 但當年收這幾卷的爬蟲沒走那支共用模組，只拿了每列的第一段，於是題庫存成
 *   「有關藥物口服吸收之敘述,下列何者 級吸收速率與藥物在吸收部位的濃度 Cmax後才開始排除 4到達最高血中濃」
 * —— 使用者看到的是一句半截話，而且四個選項①②③④的敘述全部不見。
 *
 * 既有稽核看不到它：
 *   · audit-stem-vs-paper 只收「題庫題幹是原卷題幹的**嚴格前綴**」，這一型中間有洞
 *   · audit-options-vs-paper 只比選項，這一型選項是好的
 *
 * 修法：用 lib/moex-run-overlap 把原卷那幾列接回去，整段覆寫題幹。
 *
 * 四道閘（任一不過就不動）：
 *   1. 認卷：同一張卷上**沒壞的題**，題幹前 18 字要有 ≥60% 打得中原卷
 *   2. 對位：題庫現有題幹切成片段後，必須**照順序**全部出現在重建的題幹裡
 *      —— 證明是同一題，而且只是把漏掉的字補回來，不是換成別題
 *   3. 只准變長：重建結果必須嚴格長於現有題幹
 *   4. 不准吃到選項：重建的題幹不得包含任何一個選項格的文字
 *
 * 選項與答案一律不動；id 不動。
 *
 *   node scripts/repair-stem-first-run-only.js --exam=pharma1 [--apply] [--show]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { rowsOf } = require('./lib/moex-run-overlap');
const { leadNumber, OPT_MARK, LETTER_OF } = require('./lib/moex-image-options');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
const SHOW = process.argv.includes('--show');
const EXAM = (process.argv.find((a) => a.startsWith('--exam=')) || '').split('=')[1];
if (!EXAM) { console.error('需要 --exam=<考試>'); process.exit(1); }

/* 康熙部首 / CJK 部首補充：⻑⼼⽤ 長得跟漢字一樣，但其中大半**沒有 NFKC 對應**
   （U+2ED1 ⻑ 就是），只靠 normalize 比對會整卷誤報（見 project_kangxi_radicals）。*/
const RAD = /[\u2e80-\u2fdf]/g;
const deRad = (s) => String(s == null ? '' : s).replace(RAD, (c) => {
  const n = c.normalize('NFKC');
  return n !== c ? n : ({ '\u2ed1': '長', '\u2eca': '高', '\u2ed0': '風', '\u2ecf': '頁' }[c] || c);
});
const nz = (s) => deRad(s).normalize('NFKC').replace(/[\s\u3000\uE000-\uF8FF]/g, '')
  .replace(/[，,。.、；;：:？?！!（）()「」【】〔〕[\]"'`－—–\-_]/g, '');

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/**
 * 題庫現有題幹切成的片段，照順序比對原卷題幹。
 * 回 null = 對不上（不是同一題）；否則回「補進來的那幾段」。
 */
function alignGaps(fragments, full) {
  const gaps = [];
  let cur = 0;
  for (const f of fragments) {
    if (f.length < 2) continue;
    const at = full.indexOf(f, cur);
    if (at < 0) return null;
    if (at > cur) gaps.push(full.slice(cur, at));
    cur = at + f.length;
  }
  if (cur < full.length) gaps.push(full.slice(cur));
  return { gaps };
}

(async () => {
  const mupdf = await import('mupdf');
  const FILE = path.join(BK, EXAM === 'doctor1' ? 'questions.json' : `questions-${EXAM}.json`);
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const arr = Array.isArray(raw) ? raw : raw.questions;

  const groups = new Map();
  for (const q of arr) {
    const k = `${q.exam_code}|${q.subject}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(q);
  }

  const why = {}; const note = (k) => { why[k] = (why[k] || 0) + 1; };
  let fixed = 0; let optFixed = 0;
  const changes = [];
  const optChanges = [];

  for (const [key, list] of groups) {
    const [code, subject] = key.split('|');
    let buf = null;
    try {
      const c = await resolvePaper({ exam: EXAM, code, year: list[0]?.roc_year, subject, items: list });
      if (c) buf = await fetchSheet('Q', code, c.c, c.s);
    } catch { /* 抓不到就跳過整卷 */ }
    if (!buf) { note('抓不到官方卷'); continue; }

    // 原卷：每一視覺列接回完整的一行
    const rows = [];
    const doc = mupdf.Document.openDocument(buf, 'application/pdf');
    for (let p = 0; p < doc.countPages(); p++) {
      const st = JSON.parse(doc.loadPage(p).toStructuredText('preserve-whitespace').asJSON());
      const runs = [];
      for (const b of st.blocks || []) {
        if (b.type && b.type !== 'text') continue;
        for (const l of b.lines || []) {
          if (!(l.text || '').trim()) continue;
          runs.push({ x: Math.round(l.bbox.x), y: Math.round(l.bbox.y), w: Math.round(l.bbox.w), t: l.text });
        }
      }
      for (const r of rowsOf(runs)) rows.push({ p, y: r.y, x: Math.min(...r.parts.map((q) => q.x)), t: r.text });
    }
    doc.destroy();

    // 題號 → 題幹（題號列到第一個選項標記列為止）
    const stems = new Map();
    const paperOpts = new Map();
    for (let i = 0; i < rows.length; i++) {
      const n = leadNumber(rows[i]);
      if (n == null) continue;
      let txt = rows[i].t.replace(/^\s*\d{1,3}\s*[.．、]?\s*/, '');
      for (let j = i + 1; j < rows.length; j++) {
        if (leadNumber(rows[j]) != null) break;
        if (OPT_MARK.test(rows[j].t.trim())) break;
        if (rows[j].p !== rows[i].p) break;          // 不跨頁，免得吃到頁首
        txt += rows[j].t;
      }
      if (!stems.has(n)) stems.set(n, txt);
      /*
       * 同一種壞法也會發生在**選項格**上：112020 卷三 #77 的 B 原卷只有
       * 「omeprazole」，題庫卻是「omeprazole 除速率常數為1.7 h -1,一般每6 小時…」
       * —— 旁邊幾題沒人認領的第二段 run 全被倒進這一格。
       * 這裡順手把原卷的四個選項也收起來（標記列到下一個標記／下一題為止）。
       */
      const opts = {};
      for (let j = i + 1; j < rows.length; j++) {
        if (leadNumber(rows[j]) != null) break;
        const mk = OPT_MARK.exec(rows[j].t.trim());
        if (!mk) continue;
        const letter = mk[1] || mk[2] || LETTER_OF[mk[0]];
        if (!letter || opts[letter] != null) continue;
        let cell = rows[j].t.trim().replace(OPT_MARK, '');
        for (let k = j + 1; k < rows.length; k++) {
          if (leadNumber(rows[k]) != null) break;
          if (OPT_MARK.test(rows[k].t.trim())) break;
          if (rows[k].p !== rows[j].p) break;
          cell += rows[k].t;
        }
        opts[letter] = cell;
      }
      if (!paperOpts.has(n) && Object.keys(opts).length === 4) paperOpts.set(n, opts);
    }
    if (stems.size < 10) { note('原卷解不出題號'); continue; }

    // 認卷：沒壞的題有幾成打得中
    const all = [...stems.values()].map(nz).join('|');
    const probes = list.filter((q) => nz(q.question).length >= 16).slice(0, 40);
    const hit = probes.filter((q) => all.includes(nz(q.question).slice(0, 16))).length;
    if (!probes.length || hit / probes.length < 0.6) { note(`認不出卷(命中 ${hit}/${probes.length})`); continue; }

    for (const q of list) {
      const whole = String(q.question || '');
      // 題組合併過的題幹只動最後一段（前面那段是上一題的情境）
      /* 只動最後一段，而且**不要重新 join** —— split(/\n+/) 會把
         「情境\n\n承上題」的空行吃掉，join('\n') 貼回去就少一個換行，
         inline-followup-context 的 \n\s*\n 之後就認不得這一題了。 */
      const sepAt = whole.lastIndexOf('\n');
      const head = sepAt >= 0 ? whole.slice(0, sepAt + 1) : '';
      const cur = whole.slice(sepAt + 1).replace(/^【題組情境】/, '');
      const curN = nz(cur);
      if (curN.length < 8) continue;

      /*
       * 閘 7：crop-inline-tables.js 已經把表裁成圖、並把攤平的表格文字從題幹
       * 刪掉的題，不要再從原卷把那段表格文字接回來（兩支工具會互相覆蓋）。
       * 判準是它產出的檔名尾巴 _tbl。
       */
      if ((q.images || []).some((u) => /_tbl\.webp$/i.test(String(u)))) { note('表格已裁成圖,不再接回題幹'); continue; }
      const off = stems.get(+q.number);
      if (!off) continue;
      const offN = nz(off);
      if (offN === curN) continue;                            // 本來就一樣
      if (offN.length <= curN.length) continue;               // 閘 3：只准變長
      // 閘 2：現有題幹的片段要照順序出現在原卷題幹裡
      const frags = cur.split(/[\s\u3000]+/).map(nz).filter((f) => f.length >= 2);
      const al = frags.length ? alignGaps(frags, offN) : null;
      if (!al) { note('片段對不上原卷(可能是別題)'); continue; }
      const { gaps } = al;
      /*
       * 閘 6：題庫題幹**已經收尾**（？。結尾）而補的東西全在尾巴 → 不是漏字。
       * 一個完整的問句後面不會再接題幹；接在那裡的是插圖的文字標籤、
       * 被攤平的表格（100140 卷三 #78 整張藥動參數表）、或圖說「甲 乙 丙 丁」。
       * 表格那一型要走 crop-inline-tables.js 裁成圖，塞回題幹只會更難讀。
       */
      if (offN.startsWith(curN) && /[？?。]\s*$/.test(cur.trim())) { note('題幹已收尾,補的是圖/表文字'); continue; }
      /*
       * 閘 5：補進來的每一段都要有中文。
       * 這些卷的插圖是**用文字層印原子標籤**的（化學結構式的 OH / NEt / CH3，
       * 座標圖的「1/R（hr/mg）」），它們跟題幹同在題號與選項之間，照列接起來
       * 會被一起收進題幹。實測不設這道閘，藥師 099130 卷一 #46 會被改成
       * 「下列結構中鹼性最弱的氮是： HNaNCH3bNcH2Nd」—— 比原來更糟。
       * 真正漏掉的那幾段一定是句子（見 099130 卷三 #71 補回整個題幹開頭）。
       */
      const junk = gaps.find((g) => g.length >= 2 && !CJK.test(g));
      if (junk) { note('補進來的是插圖標籤不是題幹'); continue; }
      // 閘 4：重建的題幹不准含選項文字
      const opts = Object.values(q.options || {}).map(nz).filter((v) => v.length >= 4 && v !== '圖');
      if (opts.some((v) => offN.includes(v))) { note('重建題幹吃到選項'); continue; }

      const rebuilt = off.replace(/\s+/g, ' ').trim();
      changes.push({ id: String(q.id), code, subject, n: q.number, before: cur.trim(), after: rebuilt });
      if (APPLY) {
        q.question = head + (sepAt < 0 && whole.startsWith('【題組情境】') ? '【題組情境】' : '') + rebuilt;
      }
      fixed++;
    }

    /*
     * 第二輪：選項格。只處理兩種「同一格、只是長度不對」的情況：
     *   · 題庫比原卷長，而且是原卷那格的延伸  → 尾巴是別題漏下來的孤兒片段，截掉
     *   · 題庫比原卷短，而且是原卷那格的開頭  → 只收到第一段 run，補回去
     * 守門：四格裡至少三格能這樣對上（證明題號與卷都對），其餘一格不動也不猜。
     * 答案字母一律不碰。
     */
    for (const q of list) {
      const po = paperOpts.get(+q.number);
      if (!po || !q.options) continue;
      const keys = ['A', 'B', 'C', 'D'];
      const plan = [];
      let aligned = 0;
      for (const k of keys) {
        const bankT = String(q.options[k] == null ? '' : q.options[k]);
        const b = nz(bankT); const o = nz(po[k] || '');
        if (!b || !o || b === '圖') { plan.push(null); continue; }
        if (b === o) { aligned++; plan.push(null); continue; }
        if (o.startsWith(b) && o.length > b.length) { aligned++; plan.push(null); continue; }
        if (b.startsWith(o) && b.length > o.length) {
          aligned++;
          /*
           * 只截「明顯是別題倒進來的」那種尾巴。
           * 多出來的字要夠長（≥25）而且裡面**有問號** —— 孤兒片段是別題題幹
           * 的後半段，幾乎一定帶著「…何者正確？」。
           * 不設這兩條會誤截兩種正常情況（實測）：
           *   · 原卷那一格換到下一頁／下一欄，收不全（103090 卷二 #9 的
           *     「…沉澱即變為黑色」會被截成「…沉澱即變」）
           *   · 上標／下標自成一個 run（114090 卷二 #24「光譜圖一般以cm-1 為單位」
           *     會被截成「光譜圖一般以cm」）
           */
          const tail = bankT.slice(bankT.length - (b.length - o.length));
          if (b.length - o.length >= 25 && /[？?]/.test(tail)) plan.push(k);
          else plan.push(null);
          continue;
        }
        plan.push(undefined);              // 對不上
      }
      const todo = plan.filter(Boolean);
      if (!todo.length || aligned < 3) continue;
      for (const k of todo) {
        const nt = String(po[k]).replace(/\s+/g, ' ').trim();
        if (!nt) continue;
        optChanges.push({ id: String(q.id), code, subject, n: q.number, k, before: String(q.options[k]), after: nt });
        if (APPLY) q.options[k] = nt;
        optFixed++;
      }
    }
    if (SHOW) console.log(`  ${key}: 認卷命中 ${hit}/${probes.length}，修 ${changes.filter((c) => c.code === code && c.subject === subject).length} 題`);
  }

  for (const c of changes) {
    console.log(`\n--- ${c.code} ${c.subject} #${c.n} (id=${c.id})`);
    console.log(`  舊: ${c.before}`);
    console.log(`  新: ${c.after}`);
  }
  for (const c of optChanges) {
    console.log(`\n~~~ ${c.code} ${c.subject} #${c.n} 選項${c.k} (id=${c.id})`);
    console.log(`  舊: ${c.before}`);
    console.log(`  新: ${c.after}`);
  }
  console.log(`\n${APPLY ? '已修' : '可修'} ${fixed} 題題幹、${optFixed} 格選項`);
  if (Object.keys(why).length) console.log('跳過原因:', JSON.stringify(why));
  if (!APPLY) console.log('（試跑；加 --apply 才寫入）');
  else if (fixed || optFixed) { atomicWriteJson(FILE, raw); console.log('✓ 已寫入'); }
})();
