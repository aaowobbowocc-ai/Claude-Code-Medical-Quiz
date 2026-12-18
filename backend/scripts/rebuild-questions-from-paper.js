#!/usr/bin/env node
/**
 * 指定幾題，拿考選部原卷整題重解（題幹＋四個選項＋答案）。
 *
 * 為什麼不用 repair-options-from-paper：那支只修三種**判準明確**的壞法
 * （整組輪轉／開頭多一個字母／開頭黏著上一格的尾巴），其餘刻意不動。
 * 但「題幹的尾巴掉進選項 A，整組往下位移一格，最後一格整格不見」這種它分類不出來：
 *   關務 115040 英文 #20
 *     題庫 題幹「…the king was forced with no other option but to」
 *          A「his throne.」B「renounce」C「regard」D「yield」  答案 A
 *     原卷 題幹「…but to _____ his throne.」
 *          A「renounce」B「regard」C「yield」D「yodel」        答案 A
 *   答案字母是照原卷給的，所以題庫這一題的正解指到「his throne.」——
 *   使用者選 renounce（真正的答案）反而被判錯。
 * 這種要整題重解，不要逐格拼（見 procedure_port_repair_into_parser）。
 *
 * ⚠️ 卷別一律走 resolvePaper + readPaperOptions，跟 audit-options-vs-paper 同一組 lib。
 *    一開始改用 identifyPaper（題幹命中率探針）寫，結果關務 115040 英文認到別張卷，
 *    #20 被重解成一題櫻花季的題目——整題被換掉而且一點徵兆都沒有。
 *    稽核與修復用不同的 resolver，兩邊認的卷就會不一樣（見 reference_moex_shared_libs）。
 *
 * 四道閘（任何一條不過就不動這一題）：
 *   1. 題號在原卷上要是**同一題**：題幹開頭 10 個字互為子字串（題幹被截斷、
 *      被加【題組情境】前綴都還對得上）。這一條就是上面那個櫻花題的防線。
 *   2. 四個選項要解得齊、彼此不同、不帶 A. 標記、沒有豆腐字。
 *   3. 原卷的那一格要是**整行**（fullRaw），半行拿來覆蓋會把下半段砍掉。
 *   4. 新題幹不可以比舊題幹短太多（短於三分之一就當原卷沒解好）。
 *
 * 答案從考選部答案卷重讀（answerMap）。選項位移的時候「題庫存的字母」與
 * 「那個字母現在指的文字」已經脫鉤，只有答案卷說得準。
 *
 * ⚠️ 原卷也會壞。2026-11-30 拿「選項稽核說整組錯位」的 23 題試跑，結果**一題都不是
 *    單純的重排**：原卷那幾格自己就被切亂或被截斷，照著重解會比題庫原本更差 ——
 *      呼吸治療 103090 重症 #2 原卷 A「急性肺損傷：PaO2/FiO2 200 mm Hg 100 mm Hg；
 *        急性呼吸窘迫症候群：PaO2/FiO2」（雙欄排版被串成一行）／題庫那一份是通順的
 *      藥師一階 100030 卷二 #18 原卷題幹「下列何者不在紅外線的範圍之內？ 。A -1」
 *    所以改動不是「新四格 ＝ 舊四格的重排」、「每一格都只是把舊的補長」、也不是
 *    「題庫整組位移一格」（連續三格對得上，見閘 5）的時候，
 *    一律要 --reviewed（逐題看過）才寫入。別把原卷當 ground truth。
 *
 *   node scripts/rebuild-questions-from-paper.js --targets=customs:115040:英文:20,... [--reviewed] [--apply]
 *   node scripts/rebuild-questions-from-paper.js --from=_tmp/zz-optaudit.json [--kind=選項文字與原卷不符] [--apply]
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
const { nz, readPaperOptions } = require('./lib/moex-paper-options');
const { answerMap } = require('./lib/moex-answer-geo');
const { atomicWriteJson } = require('./lib/atomic-write');

const BK = path.join(__dirname, '..');
const APPLY = process.argv.includes('--apply');
// 風險高的那一類（不是重排、也不是單純補長）要逐題看過才寫入
const REVIEWED = process.argv.includes('--reviewed');
// 機器可讀的提案清單。要逐條過濾「重解後反而變差」的格子時，
// 光看 console 的 62 字截斷版本判斷不了（上標、開頭掉字都看不出來）。
const PLAN = (process.argv.find((a) => a.startsWith('--plan=')) || '').slice(7);
const planRows = [];
const argOf = (n) => (process.argv.find((a) => a.startsWith('--' + n + '=')) || '').split('=').slice(1).join('=');
const KEYS = ['A', 'B', 'C', 'D'];
const JUNK = /[�-]/;
const cmp = (t) => String(t == null ? '' : t).normalize('NFKC').replace(/\s+/g, '');
const cut = (t, n) => String(t == null ? '' : t).replace(/\s+/g, ' ').slice(0, n || 70);

function parseTargets() {
  const raw = argOf('targets');
  if (!raw) return [];
  return raw.split(',').filter(Boolean).map((t) => {
    const [exam, code, subject, number] = t.split(':');
    return { exam, code: String(code), subject: subject || null, number: +number };
  });
}

/** audit-options-vs-paper --json 的輸出 → targets（可用 --kind 篩） */
function fromAudit(file) {
  const onlyKind = argOf('kind');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw.rows || []);
  const seen = new Set(), out = [];
  for (const r of list) {
    if (onlyKind && r.kind !== onlyKind) continue;
    const k = r.exam + ':' + r.code + ':' + (r.subject || '') + ':' + r.number;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ exam: r.exam, code: String(r.code), subject: r.subject || null, number: +r.number, kind: r.kind });
  }
  return out;
}

const fileOf = (exam) => exam === 'doctor1' ? 'questions.json' : 'questions-' + exam + '.json';

/*
 * 組合題的圈號在原卷常常被字型壓壞（②③④ 全解成 ①，見 project_circled_option_collapse），
 * 照著寫回去會把題庫原本解對的那一份蓋掉 —— counseling-psychology 106030
 * 個案評估與心理衡鑑 #30 實測：題庫 ①②／②③／③④／④⑤ 被覆寫成 ①①／①②／②③／③④。
 * 合法的組合題選項一定嚴格遞增，所以「有重複或遞減」就是解壞了，整題不要動。
 */
function circledBroken(vals) {
  for (const v of vals) {
    const d = String(v).replace(/[^①-⑳]/g, "");
    if (d.length < 2) continue;
    for (let i = 1; i < d.length; i++) if (d.codePointAt(i) <= d.codePointAt(i - 1)) return true;
  }
  return false;
}

/** 原卷那一格的完整文字；拿不到整行回 null（閘 3） */
function wholeCell(cell) {
  if (!cell) return null;
  const full = String(cell.fullRaw || '').trim();
  const raw = String(cell.raw || '').trim();
  if (full) return full;
  // 沒有 fullRaw 的時候只接受「後面緊接著下一個標記或下一題」的那種
  if (raw && (cell.next === 'mark' || cell.next === 'head')) return raw;
  return null;
}

(async () => {
  const targets = argOf('from') ? fromAudit(argOf('from')) : parseTargets();
  if (!targets.length) { console.error('要給 --targets 或 --from'); process.exit(1); }
  const mupdf = await import('mupdf');

  const groups = {};
  for (const t of targets) {
    const g = t.exam + '|' + t.code + '|' + (t.subject || '');
    (groups[g] = groups[g] || []).push(t.number);
  }
  console.log('要處理 ' + targets.length + ' 題，分佈在 ' + Object.keys(groups).length + ' 張卷\n');

  const banks = {};
  const T = { fixed: 0, same: 0, stem: 0, cells: 0, nopaper: 0, notfound: 0, noans: 0, needReview: 0 };
  for (const g of Object.keys(groups).sort()) {
    const [exam, code, subject] = g.split('|');
    const f = fileOf(exam);
    if (!banks[f]) {
      const p = path.join(BK, f);
      if (!fs.existsSync(p)) { console.log('?? ' + f + ' 不存在'); T.notfound += groups[g].length; continue; }
      const rawJ = JSON.parse(fs.readFileSync(p, 'utf8'));
      banks[f] = { raw: rawJ, arr: Array.isArray(rawJ) ? rawJ : rawJ.questions, dirty: false };
    }
    const items = banks[f].arr.filter((q) => String(q.exam_code) === code && (!subject || q.subject === subject));
    if (!items.length) { console.log('?? ' + g + ' 題庫找不到這張卷'); T.notfound += groups[g].length; continue; }

    let parsed, ansMap = null, altStems = null;
    try {
      const p = await resolvePaper({ exam, code, subject: subject || items[0].subject, year: code.slice(0, 3), items });
      if (!p) { console.log('!! ' + g + ' 對不到官方卷'); T.nopaper += groups[g].length; continue; }
      const buf = await fetchSheet('Q', code, p.c, p.s);
      if (!buf) { console.log('!! ' + g + ' 抓不到試題卷'); T.nopaper += groups[g].length; continue; }
      parsed = readPaperOptions(mupdf, buf);
      /*
       * 題在頁首的時候 readPaperOptions 的題幹只會收到後半段
       * （speech-therapist 102110 嗓音與吞囥障礙 #35 只解到「③嗓音音調較高亢 ④…」），
       * 於是闸 1 把一題真的壞題擋成「別一題」。拿**同一份 buf**再跑一次
       * pdfQuestions 當題幹的退路——只用在闸 1 比對，選項一律還是
       * readPaperOptions 解的。注意這跟文件開頭警告的「改用 identifyPaper
       * 會認到別張卷」不同：卷別早就由 resolvePaper 定了，這裡只是換個
       * 解析器讀同一份 PDF。
       */
      try {
        const { pdfQuestions } = require('./lib/moex-pdf-parse');
        const alt = await pdfQuestions(buf);
        altStems = alt && (alt.get ? alt : new Map(Object.entries(alt)));
      } catch (_) { altStems = null; }
      try { ansMap = await answerMap(code, p.c, p.s, items.length, subject || items[0].subject); } catch (_) { ansMap = null; }
    } catch (e) { console.log('!! ' + g + ' 取卷失敗：' + e.message.slice(0, 50)); T.nopaper += groups[g].length; continue; }
    if (!parsed || !parsed.ok) { console.log('!! ' + g + ' 認不得選項標記'); T.nopaper += groups[g].length; continue; }

    console.log('== ' + g + '（版型 ' + parsed.mode + '，答案卷 ' + (ansMap && ansMap.map ? ansMap.map.size + ' 題' : '無') + '）');
    for (const n of groups[g].sort((a, b) => a - b)) {
      const q = items.find((x) => +x.number === n);
      if (!q) { console.log('   #' + n + ' 題庫沒有這一題'); T.notfound++; continue; }
      const cells = parsed.opts[n];
      const pStem = String(parsed.stems[n] || '').trim();
      if (!cells || !pStem) { console.log('   #' + n + ' ✗ 原卷解不到這一題'); T.nopaper++; continue; }

      /*
       * 闸 1：原卷這個題號是不是同一題。
       * 比之前要把圈號攤成數字：題庫很多題的項目標記被壓成半形數字
       * （「3嗓音音調較高亢」）而原卷是「③嗓音…」，不攤就會被判成「原卷
       * 這個題號是別一題」——speech-therapist 102110 嗓音與吞囥障礙 #35 就是
       * 這樣被擋下（題在頁首，原卷只解到它的尾段「③…④…」）。
       * 放寬的只是「是不是同一題」，後面幾道格子驗證一樣一條不減。
       */
      const CIRC_M = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮';
      const deMark = (t) => String(t == null ? '' : t)
        .replace(/[\u2460-\u246e]/g, (c) => String(CIRC_M.indexOf(c) + 1));
      const bHead = deMark(nz(String(q.question || '').replace(/^【題組情境】/, ''))).slice(0, 10);
      let pn = deMark(nz(pStem));
      /*
       * 題幹解成碎片的時候換第二個解析器讀同一份卷。
       * 它比 readPaperOptions 長、而且把 readPaperOptions 讀到的那一段包在裡面
       * （← 這就是「同一題」的證據），就拿它當這一題的原卷題幹。
       */
      let pStemEff = pStem;
      if (altStems) {
        const altRaw = altStems.get(+n) || altStems.get(String(n));
        const altTxt = String((altRaw && (altRaw.stem || altRaw)) || '');
        const altS = deMark(nz(altTxt));
        if (altS.length > pn.length && altS.includes(pn.slice(0, 8))) { pn = altS; pStemEff = altTxt; }
      }
      if (!(bHead.length >= 6 && pn.length >= 6
            && (pn.includes(bHead) || deMark(nz(q.question)).includes(pn.slice(0, 10))))) {
        console.log('   #' + n + ' ✗ 原卷這個題號是別一題（題幹對不上），不動');
        console.log('        題庫 ' + JSON.stringify(cut(q.question, 70)));
        console.log('        原卷 ' + JSON.stringify(cut(pStem, 70)));
        T.stem++; continue;
      }
      // 閘 2、3：四格要齊、整行、彼此不同、不帶標記、沒豆腐字
      const vals = KEYS.map((k) => wholeCell(cells[k]));
      /*
       * 原卷的最後一格會吞掉後面的東西：speech-therapist 100090 溝通障礙總論 #74 的 D
       * 是「手語是自然手勢…的符號產出」＋下一個題組的情境整段（156 字 vs 另外三格 17/25/20）。
       * next 標成 'text' 的續行是正常的多行選項，不能一律擋，所以改用長度失衡判。
       */
      const lens = vals.map((v) => nz(v).length);
      const bloat = lens.findIndex((L, i) => L > 60 && L > Math.max(...lens.filter((_, j) => j !== i)) * 2.5);
      // 反過來也要擋：原卷把一格切斷成殘段（audiologist 106110 行為聽力學 #30
      // 的 D 只剩「ABR」，另外三格 50 幾字）。一組選項不會長短差這麼多。
      const lo = Math.min(...lens), hi = Math.max(...lens);
      const stub = lo < 12 && lo * 5 < hi ? lens.indexOf(lo) : -1;
      const why = vals.some((v) => !v || !v.length) ? '原卷有格子解不出整行'
        : new Set(vals.map(cmp)).size !== 4 ? '原卷這一題的選項有重複'
          : vals.some((v) => /^[A-D]\s*[.．、]/.test(v)) ? '原卷選項還帶著 A. 標記'
            : vals.some((v) => JUNK.test(v)) || JUNK.test(pStem) ? '原卷這一題有豆腐字'
              : circledBroken(vals) ? '原卷這一題的組合題圈號解壞了（有重複或遞減）'
                : stub >= 0 ? '原卷的 ' + KEYS[stub] + ' 格只剩殘段（' + lo + ' 字，最長 ' + hi + '）'
                : bloat >= 0 ? '原卷的 ' + KEYS[bloat] + ' 格吞掉了後面的文字（' + lens[bloat] + ' 字，其餘最長 ' + Math.max(...lens.filter((_, j) => j !== bloat)) + '）'
                : null;
      if (why) { console.log('   #' + n + ' ✗ ' + why + '，不動'); T.cells++; continue; }
      // 閘 4：新題幹不可以比舊題幹短太多
      const oldStem = String(q.question || '');
      const keepCtx = /【題組情境】/.test(oldStem) ? oldStem.split(/\n\n/)[0] : null;
      if (!keepCtx && nz(pStemEff).length * 3 < nz(oldStem).length) {
        console.log('   #' + n + ' ✗ 原卷題幹比題庫短太多（' + nz(pStemEff).length + ' vs ' + nz(oldStem).length + '），不動');
        T.stem++; continue;
      }

      /*
       * 選項位移的時候，原卷那個題號的「題幹區塊」常常連前一題的選項尾巴、
       * 下一格的開頭一起收進來（counseling-psychology 108020 #4 的新題幹變成
       * 「鼓勵情感表達…（when group members cry）。 關於團體緊張狀態的敘述，下列何者
       * 最不適當？ 了爭奪團體的支配權…」）—— 選項重解對了、題幹反而變糟。
       * 所以題幹只在兩種情況換掉：跟舊的一樣，或是**舊的是新的開頭**、多出來的不超過
       * 24 個字、而且新題幹收在句末標點（？。.！」）上。其餘一律留舊題幹。
       */
      const oldBody = keepCtx ? oldStem.split(/\n\n/).slice(1).join('\n\n') : oldStem;
      const grows = nz(pStemEff).startsWith(nz(oldBody)) && nz(pStemEff).length - nz(oldBody).length <= 24;
      const endsClean = /[？?。.！!」）)]\s*$/.test(pStemEff);
      /*
       * 題庫的題幹自己被截掉尾巴時（項目 ③④ 不見），原卷那一段會比它長很多，
       * 上面「多出來不超過 24 字」那條會擋下。但只要題庫那一段是原卷的**前綴**，
       * 那就是單純的被截斷，複原回去是對的（收在句末標點或最後一個項目上）。
       */
      const truncated = nz(pStemEff).startsWith(nz(oldBody)) && nz(oldBody).length >= 12;
      const bodyOk = nz(pStemEff) === nz(oldBody) || (grows && endsClean) || truncated;
      if (!bodyOk) T.stemKept = (T.stemKept || 0) + 1;
      const body = bodyOk ? pStemEff : oldBody;
      const newStem = keepCtx ? keepCtx + '\n\n' + body : body;
      const newOpts = Object.fromEntries(KEYS.map((k, i) => [k, vals[i]]));
      const official = ansMap && ansMap.map ? ansMap.map.get(+n) || ansMap.map.get(String(n)) : null;
      const newAns = /^[ABCD]$/.test(String(official || '')) ? String(official) : null;
      if (!newAns) T.noans++;

      const before = { question: q.question, options: { ...(q.options || {}) }, answer: q.answer };
      // 閘 5：只有「四格重排」或「每一格都只是把舊的補長」才算低風險。
      const oldC = KEYS.map((k) => cmp(before.options[k] || ''));
      const newC = KEYS.map((k) => cmp(newOpts[k]));
      const permuted = newC.every((v) => v) && [...oldC].sort().join('|') === [...newC].sort().join('|');
      const grown = newC.every((v, i) => !oldC[i] || v === oldC[i] || v.startsWith(oldC[i]));
      /*
       * 第三種低風險樣態：**題庫整組位移一格**。
       * 題幹的尾巴掉進選項 A，原卷的 A/B/C 被擠到題庫的 B/C/D，原卷的 D 整格不見
       *   audiologist 102030 創健與復健 #20
       *     原卷 A 平行對話 B 重組 C 追述 D 標記
       *     題庫 A「用了下列何種溝通技巧？」(題幹的尾巴) B 平行對話 C 重組 D 追述＋標記
       * 「題庫的第 i+1 格以原卷的第 i 格開頭」連續成立三次，機率上不可能是巧合，
       * 所以這一類不必逐題 --reviewed（跟重排、補長同級）。反方向（題庫往前位移
       * 一格、最後一格是題幹）也算：nursing 107030 產兒科 #11 的 D 就是整段題幹。
       * 位移不一定整組：有時候只有後三格移位、第一格還是對的
       *（audiologist 100090 行為聽力學 #56 的 A 對、B 是題幹的尾巴、C/D 是原卷的 B/C），
       * 所以改成數「對得上幾格」：位移關係成立 ≥2 格而且多於原本就對的格數。
       */
      /*
       * 位移關係用「開頭相同」判，但**組合題不能這樣判**：「①②③」的開頭就是「①②」，
       * 於是不相干的兩格會被算成對得上。speech-therapist 106110 溝通障礙總論 #80
       * 就是這樣過關的，結果答案從 D 被改成 B（原卷那一卷的圈號沒有旁證）。
       * 圈號清單一律要求完全相同。
       */
      const pureCircled = (t) => /^[僅只]?[①-⑳]+$/.test(String(t || ""));
      const rel = (a, b) => !!(a && b && b.length >= 2
        && (pureCircled(a) || pureCircled(b) ? a === b : a.startsWith(b)));
      const dn = [0, 1, 2].filter((i) => rel(oldC[i + 1], newC[i])).length;
      const upn = [0, 1, 2].filter((i) => rel(oldC[i], newC[i + 1])).length;
      const idn = [0, 1, 2, 3].filter((i) => oldC[i] && oldC[i] === newC[i]).length;
      const shifted = (dn >= 2 && dn > idn) || (upn >= 2 && upn > idn);
      if (!permuted && !grown && !shifted && !REVIEWED) {
        console.log('   #' + n + ' ⚠️ 不是重排也不是補長，要 --reviewed 才寫入');
        for (const k of KEYS) {
          if (cmp(before.options[k] || '') === cmp(newOpts[k])) continue;
          console.log('        ' + k + ' 舊 ' + JSON.stringify(cut(before.options[k], 58)));
          console.log('          ' + ' 新 ' + JSON.stringify(cut(newOpts[k], 58)));
        }
        T.needReview++; continue;
      }
      const changed = cmp(before.question) !== cmp(newStem)
        || KEYS.some((k) => cmp(before.options[k] || '') !== cmp(newOpts[k]))
        || (newAns && String(before.answer) !== newAns);
      if (!changed) { console.log('   #' + n + ' ＝ 本來就跟原卷一樣'); T.same++; continue; }

      /*
       * 考選部更正過的題不要改答案，也不要清掉 disputed：
       * doctor2 103100 醫學(五) #3 的答案是「送分」（更正清冊：第3題 → 送分），
       * 答案卷上印的還是更正前的 B。選項照原卷修，答案維持送分。
       */
      const corrected = !/^[A-E]$/.test(String(q.answer || '')) || !!q.correction_note;
      q.question = newStem;
      q.options = newOpts;
      if (newAns && !corrected) q.answer = newAns;
      // explanation／disputed 是在描述舊的、錯的那一題
      if ('explanation' in q) q.explanation = '';   // 解說是在描述舊的、錯的那一題
      if (!corrected) delete q.disputed;
      T.fixed++; banks[f].dirty = true;

      if (PLAN) {
        const o = {};
        for (const k of KEYS) if (cmp(before.options[k] || '') !== cmp(newOpts[k])) o[k] = { old: before.options[k] == null ? '' : String(before.options[k]), neo: String(newOpts[k] == null ? '' : newOpts[k]) };
        planRows.push({ exam, code, subject: subject || items[0].subject, n, id: q.id,
          answer: q.answer, stemOld: String(before.question || ''), stemNew: String(newStem || ''), opts: o });
      }
      console.log('   #' + n + ' ✓ 重解' + (newAns ? '（答案卷 ' + newAns + (String(before.answer) !== newAns ? '，原本 ' + before.answer : '') + '）' : '（答案卷沒給，答案不動 ' + before.answer + '）'));
      if (cmp(before.question) !== cmp(newStem)) {
        console.log('      題幹 舊 ' + JSON.stringify(cut(before.question, 92)));
        console.log('           新 ' + JSON.stringify(cut(newStem, 92)));
      }
      for (const k of KEYS) {
        if (cmp(before.options[k] || '') === cmp(newOpts[k])) continue;
        const mark = String(q.answer) === k ? '（正解）' : '';
        console.log('      ' + k + mark + ' 舊 ' + JSON.stringify(cut(before.options[k], 62)));
        console.log('      ' + ' '.repeat(1 + mark.length * 2) + ' 新 ' + JSON.stringify(cut(newOpts[k], 62)));
      }
    }
  }
  console.log('\n重解 ' + T.fixed + ' 題｜本來就一樣 ' + T.same + '｜題幹對不上／太短而擋下 ' + T.stem
    + '｜原卷選項不合格 ' + T.cells + '｜取不到卷 ' + T.nopaper + '｜題庫找不到 ' + T.notfound
    + '｜答案卷沒給（答案保留）' + T.noans + '｜要 --reviewed ' + T.needReview + '｜題幹留舊的 ' + (T.stemKept || 0));
  for (const [f, b] of Object.entries(banks)) {
    if (!b.dirty) continue;
    console.log('  · ' + f + (APPLY ? ' 已寫入' : ' 待寫入'));
    if (APPLY) atomicWriteJson(path.join(BK, f), b.raw);
  }
  if (PLAN) { fs.writeFileSync(PLAN, JSON.stringify(planRows, null, 1), 'utf8'); console.log('  · 提案清單寫到 ' + PLAN + '（' + planRows.length + ' 題）'); }
  if (!APPLY) console.log('\n（這是試跑，加 --apply 才寫檔）');
})();
