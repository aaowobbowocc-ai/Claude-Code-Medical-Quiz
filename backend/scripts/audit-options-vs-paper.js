#!/usr/bin/env node
/**
 * 逐題把題庫的四個選項跟考選部原卷對一次。
 *
 * 為什麼需要：既有的稽核都是「看題庫自己有沒有破綻」——選項重複、中間有洞、
 * PUA 豆腐字。但有一整類壞法在題庫裡**長得完全正常**，只有跟原卷並排才看得到：
 *   · 整組輪轉：聽語 101110 基礎言語科學 #5 題庫 A=2 B=3 C=5 D=1，原卷是 1/2/3/5
 *   · 選項根本是別題的：同卷 #70 題庫寫的是兒童詞彙評量，原卷是「②④⑧⑩」
 *   · 選項字首黏著一個 A／B：#62「A吸氣儲備容積…」#68「B外肋間肌…」
 *   · 選項尾巴吞掉下一段情境：#69 D 後面接著「情況：根據下圖，請回答第70 題…」
 *   · 題庫寫 (圖)、原卷其實是圈號選項：#73/#75/#76/#77
 * 這些全部不會被 health-report 報出來，答案卻可能整題錯。
 *
 * 判準刻意只用「原卷那一行是不是題庫選項的開頭」：
 *   選項換行、斷成好幾段都不影響前綴比對，所以誤報極低；
 *   而題庫被截斷（開頭對、尾巴少）這一類交給 repair-line-merge-truncation，
 *   這裡不管，否則兩支工具會互相打架。
 *
 *   node scripts/audit-options-vs-paper.js [--exam=speech-therapist] [--code=101110]
 *   node scripts/audit-options-vs-paper.js --json out.json
 */
const fs = require('fs');
const path = require('path');
const { resolvePaper, fetchSheet } = require('./lib/moex-paper-resolve');
// 原卷的解析跟 repair-options-from-paper 共用同一支，兩邊各寫一份的話
// 「稽核報出來的筆數」跟「修復工具認得的筆數」一定會對不上。
const { nz, readPaperOptions } = require('./lib/moex-paper-options');

/*
 * 組合題（選項是「①③」「僅②④」這種圈號清單）不能用文字比對。
 * 考選部 PDF 的選項字型 ToUnicode 壞掉，②③④⑤ 會被解成別的圈號
 *（見 project_circled_option_collapse），而題庫那一份是 decode-circled-options.js
 * 用字形庫＋遞增約束解回來的。兩邊的數字不同不代表題庫錯，
 * 2026-12-01 實測全站 915 題「選項文字與原卷不符」裡有 783 個格子是這一類。
 * 判準：合法的組合題選項一定是嚴格遞增的；原卷解出來出現重複或遞減，
 * 就是那一卷的圈號字型壞了 —— 整卷的組合題格子一律不比（只記筆數）。
 */
/*
 * 原卷自己把字解壞了：PDF 的字型沒有 Unicode 對應時，那個字會整個消失
 * 或變成 U+FFFD／□。這種格子沒得比對，不該報成「選項文字與原卷不符」。
 * 判準刻意很窄 —— 題庫刪掉 1~2 個字元之後要**剛好**等於原卷（前後綴都要對齊），
 * 所以「題庫多了一段」「兩邊各有各的字」都不會被誤放過。
 */
function paperLostGlyph(bank, paper) {
  if (/[�□]/.test(paper)) return true;
  if (!paper || paper.length >= bank.length) return false;
  if (bank.length - paper.length > 2) return false;
  let a = 0;
  while (a < paper.length && bank[a] === paper[a]) a++;
  let z = 0;
  while (z < paper.length - a && bank[bank.length - 1 - z] === paper[paper.length - 1 - z]) z++;
  return a + z === paper.length;
}

const COMBO = /^[0-9]+$/;
const digitsOf = t => String(t == null ? '' : t).replace(/[僅只和與及,，、.．()（）\s]/g, '');
// 「有圈號」才算組合題。只看 nz 之後是不是純數字會把數值題（選項就是「52」）也算進來，
// 那樣真的錯誤會被靜默掉。圈號可能是 U+2460 系列，也可能還是 PUA（decode 前）。
const CIRCLED = /[\u2460-\u2473\uE000-\uE009\uE0C6-\uE0CF]/;
const isCombo = (raw, norm) => CIRCLED.test(String(raw == null ? "" : raw)) && COMBO.test(digitsOf(norm)) && digitsOf(norm).length >= 1;
// 題庫那一邊不一定留著圈號（有些考試存的是半形數字「123」），所以只要求
// **原卷**那一格帶圈號（字型壞在原卷），題庫那一格是純數字清單就算配對得上。
const isComboNorm = (norm) => COMBO.test(digitsOf(norm)) && digitsOf(norm).length >= 1;
const strictInc = (t) => { const d = digitsOf(t); for (let i = 1; i < d.length; i++) if (d[i] <= d[i - 1]) return false; return true; };

const BK = path.join(__dirname, '..');
const only = (process.argv.find(a => a.startsWith('--exam=')) || '').split('=')[1];
const onlyCode = (process.argv.find(a => a.startsWith('--code=')) || '').split('=')[1];
// --json=out.json 與 --json out.json 都收。只認 '=' 的版本害這支腳本
// 跑完一小時才發現沒產出檔案（用法註解寫的是空格版），而且完全沒有警告。
const jsonOut = (() => {
  const eq = process.argv.find(a => a.startsWith('--json='));
  if (eq) return eq.split('=').slice(1).join('=');
  const i = process.argv.indexOf('--json');
  if (i >= 0) {
    const next = process.argv[i + 1];
    if (next && !next.startsWith('--')) return next;
    console.error('⚠️  --json 後面要接檔名'); process.exit(1);
  }
  return undefined;
})();

(async () => {
  const mupdf = await import('mupdf');
  const files = fs.readdirSync(BK).filter(f => /^questions(-[a-z0-9-]*)?\.json$/.test(f));
  const rows = [];
  const why = {};
  const bump = (k, n = 1) => { why[k] = (why[k] || 0) + n; };
  let checked = 0, papers = 0;
  const byMode = {};

  for (const f of files) {
    const exam = f.replace('questions-', '').replace('questions.json', 'doctor1').replace('.json', '');
    if (only && exam !== only) continue;
    if (exam === 'gsat' || exam === 'ast') continue;            // 大考中心不是考選部的卷
    const j = JSON.parse(fs.readFileSync(path.join(BK, f), 'utf8'));
    const arr = Array.isArray(j) ? j : j.questions; if (!arr) continue;

    const groups = {};
    for (const q of arr) {
      if (onlyCode && String(q.exam_code) !== onlyCode) continue;
      (groups[q.exam_code + '|' + q.subject] = groups[q.exam_code + '|' + q.subject] || []).push(q);
    }
    for (const key of Object.keys(groups)) {
      const [code, ...rest] = key.split('|');
      const subject = rest.join('|');
      const items = groups[key];
      let parsed;
      try {
        const p = await resolvePaper({ exam, code, subject, year: String(code).slice(0, 3), items });
        if (!p) { bump('對不到官方卷'); continue; }
        const buf = await fetchSheet('Q', code, p.c, p.s);
        if (!buf) { bump('抓不到試題卷'); continue; }
        parsed = readPaperOptions(mupdf, buf);
      } catch { bump('取卷失敗'); continue; }
      if (!parsed || !parsed.ok) { bump('認不得選項標記'); continue; }
      papers++;
      byMode[parsed.mode] = (byMode[parsed.mode] || 0) + 1;
      const pdf = parsed.opts, stems = parsed.stems;

      // 預掃：這一卷的組合題格子有沒有「解出來不是遞增」的（＝圈號字型壞了）
      let comboSick = false;
      for (const q of items) {
        const got = pdf[+q.number]; if (!got) continue;
        for (const k of ['A', 'B', 'C', 'D']) {
          const h = nz(got[k] && got[k].raw), m = nz((q.options || {})[k]);
          const hr = got[k] && got[k].raw;
          if (isCombo(hr, h) && isComboNorm(m) && !strictInc(h)) { comboSick = true; break; }
        }
        if (comboSick) break;
      }
      if (comboSick) bump('組合題圈號塌掉的卷');

      for (const q of items) {
        const got = pdf[+q.number]; if (!got) { bump('原卷找不到這一題'); continue; }
        const bank = q.options || {};
        const bad = [];
        for (const k of ['A', 'B', 'C', 'D']) {
          const head = nz(got[k] && got[k].raw);
          if (head.length < 2) continue;              // 原卷那一行太短，不足以判定
          const mine = nz(bank[k]);
          checked++;
          if (mine.startsWith(head)) continue;
          // 只差大小寫（多半是句首字母）不是缺陷。這條刻意只在「忽略大小寫後相同」
          // 時放行 —— 不是全部轉小寫，否則 HCI(大寫I) vs HCl(小寫L) 這種真缺陷
          // 會被一起藏掉（它們忽略大小寫後是 hci vs hcl，仍然不同）。
          if (mine.toLowerCase().startsWith(head.toLowerCase())) continue;
          // 原卷自己把字解壞了 → 這一格沒得比，報出來只會淹沒真問題。
          // 兩種樣態（2026-12-03 實測，146 題「只差一兩個字」裡有 41 題是這個）：
          //   · 掉字：ot 099020 #8 題庫「屈拇長肌」原卷「屈長肌」（拇 字型沒對應）
          //           還有 殘嵴→殘、瘻管→管、不鏽鋼→不鋼、《外台祕要》→《外台要》
          //   · 豆腐字：原卷那個位置是 U+FFFD 或 □
          if (paperLostGlyph(mine, head)) { bump('原卷把字解壞了(無法比對)'); continue; }
          // 圈號壞掉的卷：組合題那幾格的文字比對沒有意義
          const rawH = got[k] && got[k].raw;
          if (comboSick && isCombo(rawH, head) && isComboNorm(mine)) { bump('組合題圈號塌掉(無法比對)'); continue; }
          // 原卷這一格自己就不遞增 → 這一格的圈號解錯了
          if (isCombo(rawH, head) && isComboNorm(mine) && !strictInc(head)) { bump('組合題圈號塌掉(無法比對)'); continue; }
          // 輪轉／錯位：原卷這個字母的開頭其實是題庫別的字母
          const elsewhere = ['A', 'B', 'C', 'D'].find(o => o !== k && nz(bank[o]).startsWith(head));
          bad.push({ k, head, mine, elsewhere: elsewhere || null });
        }
        if (!bad.length) continue;
        /*
         * 先問一個更基本的問題：這個題號在原卷上**是不是同一題**？
         * 不先分這一刀的話，「題庫這題的選項壞了」與「題庫這題整個排錯位置／
         * 對到別張卷」會混在一起 —— 前者可以照原卷修，後者照著修會把好題蓋掉。
         * 判準用題幹開頭 10 個字互為子字串（題幹被截斷、被加情境前綴都還對得上）。
         */
        // 原卷與題庫的四格快照：離線分析（判位移／輪轉）要看沒壞的那幾格
        const snapP = {}, snapB = {};
        for (const k of ['A', 'B', 'C', 'D']) {
          snapP[k] = String((got[k] && (got[k].fullRaw || got[k].raw)) || '');
          snapB[k] = String(bank[k] == null ? '' : bank[k]);
        }
        const bStem = nz(String(q.question || '').replace(/^【題組情境】/, '')).slice(0, 10);
        const pStem = nz(stems[+q.number] || '');
        const stemOk = bStem.length >= 6 && pStem.length >= 6
          && (pStem.includes(bStem) || nz(q.question).includes(pStem.slice(0, 10)));
        // 分類
        let kind = stemOk ? '選項文字與原卷不符' : '題號對不上(題幹也不符)';
        if (!stemOk) { rows.push({ exam, code, subject, number: +q.number, incomplete: q.incomplete || null, kind, bad, paper: snapP, bankOpts: snapB }); continue; }
        // 四個都不一樣、而且彼此毫無包含關係 → 題庫這一題的選項整組是**別題的**
        //（聽語 100090 神經性溝通障礙學 #21 實測：四個選項跟原卷完全無關）。
        const alien = bad.length === 4 && bad.every(b =>
          !b.elsewhere && !b.mine.includes(b.head) && !b.head.includes(b.mine) && b.mine.length >= 4);
        if (bad.length >= 3 && bad.every(b => b.elsewhere)) kind = '四個選項整組錯位';
        else if (alien) kind = '選項整組是別題的';
        else if (bad.every(b => /^\(圖\)$|^$/.test(b.mine))) kind = '題庫寫 (圖)、原卷是文字';
        else if (bad.every(b => /^[A-Da-d]/.test(b.mine) && b.mine.slice(1).startsWith(b.head))) kind = '選項字首多一個字母';
        else if (bad.every(b => b.head.startsWith(b.mine))) kind = '題庫選項被截斷';
        else if (bad.every(b => b.mine.includes(b.head))) kind = '選項前面多了一段';
        rows.push({ exam, code, subject, number: +q.number, incomplete: q.incomplete || null, kind, bad, paper: snapP, bankOpts: snapB });
      }
    }
  }

  const byKind = {};
  for (const r of rows) {
    const k = r.kind; (byKind[k] = byKind[k] || []).push(r);
  }
  console.log(`對過 ${papers} 卷、${checked} 個選項，發現 ${rows.length} 題不符`);
  console.log('版型:', JSON.stringify(byMode), '\n');
  for (const k of Object.keys(byKind).sort((a, b) => byKind[b].length - byKind[a].length)) {
    const list = byKind[k];
    const per = {};
    for (const r of list) per[r.exam] = (per[r.exam] || 0) + 1;
    console.log(`■ ${k}  ${list.length} 題  ` +
      Object.entries(per).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, n]) => `${e} ${n}`).join('、'));
    for (const r of list.slice(0, 6)) {
      console.log(`   ${r.exam} ${r.code} ${r.subject} #${r.number}` + (r.incomplete ? ` [${r.incomplete}]` : ''));
      for (const b of r.bad.slice(0, 4)) {
        console.log(`     ${b.k} 原卷「${b.head.slice(0, 40)}」 題庫「${b.mine.slice(0, 40)}」` +
          (b.elsewhere ? `（題庫的 ${b.elsewhere}）` : ''));
      }
    }
    if (list.length > 6) console.log(`   …還有 ${list.length - 6} 題`);
  }
  console.log('\n略過:', JSON.stringify(why, null, 1));
  if (jsonOut) { fs.writeFileSync(jsonOut, JSON.stringify(rows, null, 1)); console.log('明細寫到', jsonOut); }
})();
