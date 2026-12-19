#!/usr/bin/env node
/**
 * 重切 _patrol 圖。
 *
 * patrol-fix.js 當年補圖時，檔名寫成 `{exam}_{code}_q{n}_patrol.webp`
 * —— **沒有科目**。考選部一個 exam_code 底下有好幾卷（醫師二階 102030 有
 * 醫學(一)~(六)、中醫師一階 101110 有六科），同一個題號在每一卷都存在，
 * 於是切到哪一卷全看它先找到哪個 PDF。2026-12-19 目視 62 張（前端真的會
 * 顯示的那些），結果：
 *   · 22 張是**完全不相干的另一題**（tcm1 101110 #50「右圖藥材…」切到了內經的題目）
 *   · 9 張題目對但圖不在裡面（承上圖／圖被切在框外）
 *   · 31 張正確
 * 題幹寫著「下圖」「右圖」卻看不到圖 —— 這些題等於不能作答。
 *
 * 這支的作法：
 *   1. 用 identifyPaper 以 (exam, code, **subject**) 認卷 —— 這是原始病根。
 *   2. 在卷上找這一題的起始行：行首是題號**且**該行含題幹前 6 字（這一道
 *      驗證閘就是當年缺的，patrol-fix 只在 hint 夠長時才比，還比得很鬆）。
 *   3. 下界取下一題的起始行；跨頁就取到頁尾。
 *   4. 「承上圖／承上題／承第N題」要把上界往前拉到根題 —— 圖畫在根題底下。
 *   5. 切完再驗一次：切出來的範圍內必須含題幹前 6 字，否則不寫。
 *
 * 檔名改成 `{exam}_{code}_{subjectSlug}_q{n}_fig.webp`，帶科目，不會再撞。
 * 重跑冪等：同一份 PDF 切出同一張圖。
 *
 *   node scripts/recrop-patrol-images.js [--exam=tcm1] [--apply]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');

const DIR = path.join(__dirname, '..');
const IMG_OUT = path.join(DIR, '..', 'frontend', 'public', 'question-images');
const TMP = path.join(DIR, '_tmp', 'recrop-patrol');
const APPLY = process.argv.includes('--apply');
const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1];
const onlyExam = arg('exam');

const SCALE = 3;
const clean = (s) => String(s == null ? '' : s).replace(/[\s\u3000]/g, '').normalize('NFKC');
const slug = (s) => crypto.createHash('md5').update(String(s)).digest('hex').slice(0, 6);

async function pageLines(buf) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const out = [];
  for (let p = 0; p < doc.countPages(); p++) {
    const page = doc.loadPage(p);
    const st = JSON.parse(page.toStructuredText('preserve-whitespace').asJSON());
    const L = [];
    for (const b of st.blocks || []) for (const l of b.lines || []) {
      const t = (l.text || '').replace(/\s+/g, ' ').trim();
      if (t) L.push({ t, x: l.bbox.x, y: l.bbox.y, h: l.bbox.h });
    }
    L.sort((a, b) => a.y - b.y || a.x - b.x);
    out.push({ idx: p, lines: L, h: page.getBounds()[3] - page.getBounds()[1], w: page.getBounds()[2] - page.getBounds()[0] });
    page.destroy();
  }
  return { pages: out, doc, mupdf };
}

/** 行首是不是題號 n。考選部有「12 題幹」「12.題幹」兩種，題號通常另成一欄（x 小）。 */
const startsWithNum = (t, n) => new RegExp(`^${n}\\s*[.、．]?\\s*(?=\\D|$)`).test(t.trim());

/*
 * 題幹開頭不一定能當鑰匙：tcm2 102110 #16 的題幹是
 * 「寸 前髮際至後髮 12 寸 15 有關下圖經脈循行…」—— 前面那截是圖上的尺寸標註
 * 被解析器串進來的，卷上根本不在那個位置。所以取**好幾把鑰匙**，中一把就算。
 */
function stemKeys(stem) {
  const c = clean(stem).replace(/^\d+[.、．]?/, '');
  const ks = [];
  for (const off of [0, 4, 8, 12, 16]) if (c.length >= off + 6) ks.push(c.slice(off, off + 6));
  const q = c.indexOf('？');
  if (q >= 8) ks.push(c.slice(q - 8, q - 2));
  return [...new Set(ks)];
}

/** 找出這一題在卷上的起始行；必須通過「題幹鑰匙」這道閘（patrol-fix 當年缺的就是它）。 */
function locate(pages, num, keys) {
  for (const pg of pages) {
    for (let i = 0; i < pg.lines.length; i++) {
      if (!startsWithNum(pg.lines[i].t, num)) continue;
      // 題號那一行之後幾行內要出現題幹的任一把鑰匙（題號可能單獨成行）
      const near = clean(pg.lines.slice(i, i + 4).map((l) => l.t).join(''));
      if (keys && keys.length && !keys.some((k) => near.includes(k))) continue;
      return { pg, i };
    }
  }
  return null;
}

/** 下一題的起始行（任何「比 num 大的題號」行首，且左邊界與本題相近）。 */
function nextStart(pg, i, num) {
  const x0 = pg.lines[i].x;
  for (let j = i + 1; j < pg.lines.length; j++) {
    const m = pg.lines[j].t.trim().match(/^(\d{1,3})\s*[.、．]?\s*(?=\D|$)/);
    if (!m) continue;
    const n2 = Number(m[1]);
    if (n2 > num && n2 <= num + 6 && Math.abs(pg.lines[j].x - x0) < 14) return pg.lines[j];
  }
  return null;
}

/**
 * 承上圖／承上題／承第N題 → **真正的**根題題號。
 * 只退一題不夠：speech-therapist 101070 的 #27 承 #26、#26 又承 #25，
 * 圖畫在 #25 底下。只退一步的話切出來是兩段純文字，一張圖都沒有。
 * 所以要一路往回走，直到碰到一題自己不是「承上」為止。
 */
const INTRO = /下圖|右圖|左圖|附圖|如圖|本圖|圖示|下表/;   // 這一題自己帶圖
/*
 * 「承上圖」不是唯一的引用寫法。speech-therapist 100090 #41 承 #40，
 * 而 #40 寫的是「**圖中** A 與 F 依序為下列何者？」—— 沒有「下圖／右圖」
 * 這種引介詞，表示圖不是它自己的，是前面那題（#39）的。只退到 #40 等於
 * 交出兩段純文字。所以「圖中／上圖」而沒有引介詞的也算承上。
 */
const isFollowUp = (t) => /承上(圖|題)|承第\s*\d{1,3}\s*題/.test(String(t))
  || (/圖中|上圖/.test(String(t)) && !INTRO.test(String(t)));
function rootOf(stem, num, byNum) {
  if (!isFollowUp(stem)) return null;
  let n = num;
  for (let step = 0; step < 6; step++) {
    const cur = n === num ? stem : (byNum.get(n) || '');
    const m = String(cur).match(/承第\s*(\d{1,3})\s*題/);
    const prev = m ? Number(m[1]) : n - 1;
    if (prev < 1 || prev === n) break;
    n = prev;
    if (!isFollowUp(byNum.get(n) || '')) break;
  }
  return n === num ? null : n;
}

(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  const files = fs.readdirSync(DIR).filter((f) => /^questions.*\.json$/.test(f) && !/\.bak|\.tmp/.test(f)).sort();
  const report = [];
  let wrote = 0, blanks = 0;

  for (const f of files) {
    const exam = f.replace(/^questions-?|\.json$/g, '') || 'doctor1';
    if (onlyExam && exam !== onlyExam) continue;
    const raw = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    const arr = Array.isArray(raw) ? raw : raw.questions;
    const targets = arr.filter((q) => q.image_url && q.image_url.includes('_patrol.webp')
      && !(Array.isArray(q.images) && q.images.length));
    if (!targets.length) continue;
    let dirty = 0;

    // 同一卷只認一次
    const paperCache = new Map();
    for (const q of targets) {
      const tag = `${exam} ${q.exam_code} ${q.subject} #${q.number}`;
      const key = `${q.exam_code}|${q.subject}`;
      if (!paperCache.has(key)) {
        const sibs = arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject);
        let p = null;
        try { p = await identifyPaper({ exam, code: String(q.exam_code), subject: q.subject, siblings: sibs, broken: [q] }); } catch { p = null; }
        paperCache.set(key, p ? { p, pl: await pageLines(p.buf) } : null);
      }
      const ent = paperCache.get(key);
      if (!ent) { report.push(`✗ ${tag} 認不出原卷`); continue; }
      const { pages, doc, mupdf } = ent.pl;

      const stem = String(q.question || '').split('\n\n').pop();
      const keys = stemKeys(stem);
      let hit = locate(pages, q.number, keys);
      if (!hit) {
        /*
         * 對不上就把那張 _patrol 圖**拿掉**，標成缺圖。
         * 這些圖本來就是「用題號亂猜」切出來的，驗證不過代表猜錯的機率很高
         * （實測 pharma2 103090 #71 顯示的是 Sulfonamides 那題、
         * tcm2 102110 #16 顯示的是傷寒論霍亂病）。
         * 讓使用者看到「本題含有圖片但無法顯示，請參考原始考卷」，
         * 比讓他盯著一張不相干的題目硬猜要好。
         */
        report.push(`✗ ${tag} 卷上找不到這一題（題幹的 ${keys.length} 把鑰匙都對不上）→ 拿掉舊圖標缺圖`);
        if (APPLY) { delete q.image_url; q.incomplete = 'missing_image'; dirty++; }
        continue;
      }

      let top = hit.pg.lines[hit.i].y - 2;
      const byNum = new Map(arr.filter((x) => String(x.exam_code) === String(q.exam_code) && x.subject === q.subject).map((x) => [Number(x.number), String(x.question || '').split('\n\n').pop()]));
      const root = rootOf(stem, Number(q.number), byNum);
      if (root) {
        const rh = locate(pages, root, null);
        if (rh && rh.pg.idx === hit.pg.idx && rh.pg.lines[rh.i].y < top) top = rh.pg.lines[rh.i].y - 2;
      }
      /*
       * 根題在**別頁**時不能只把上界往前拉（拉不到跨頁），要改切根題那一段 ——
       * 圖是根題的。dental2 105100 #80 承 #79，#79 在第 12 頁、圖又被擠到
       * 第 13 頁頂端，只有從 #79 起切（再接下一頁）才看得到那張 X 光片。
       */
      let anchorNum = Number(q.number);
      if (root) {
        const rh = locate(pages, root, null);
        if (rh && rh.pg.idx !== hit.pg.idx) { hit = rh; top = rh.pg.lines[rh.i].y - 2; anchorNum = root; }
      }
      const nx = nextStart(hit.pg, hit.i, anchorNum);
      const bottom = nx ? nx.y - 4 : hit.pg.h - 24;
      if (bottom - top < 20) { report.push(`✗ ${tag} 切出來的高度只有 ${Math.round(bottom - top)}pt`); continue; }

      // 驗證：切出來的範圍內要含題幹前 6 字
      const bandLines = hit.pg.lines.filter((l) => l.y >= top && l.y <= bottom);
      const inBand = clean(bandLines.map((l) => l.t).join(''));
      /*
       * 錨點移到根題（根題在別頁）之後，這一段本來就不會有本題的題幹，
       * 要改驗**根題**的題幹，否則這道閘會把跨頁的承上題全部擋掉。
       */
      const vKeys = anchorNum === Number(q.number) ? keys : stemKeys(byNum.get(anchorNum) || '');
      if (vKeys.length && !vKeys.some((k) => inBand.includes(k))) { report.push(`✗ ${tag} 切出來的範圍不含${anchorNum === Number(q.number) ? '題幹' : '根題 #' + anchorNum + ' 的題幹'}`); continue; }
      /*
       * 圖到底在不在切出來的範圍裡？文字層看不到圖，但看得到**留白**：
       * 把每一行佔掉的高度加總，跟整段高度比，剩下的就是圖的空間。
       * 題幹說「下圖／右圖」卻連一行的空檔都沒有 —— 那張圖不在這一段裡
       * （承上圖的根題在別頁，或圖被切在框外）。只警告不擋，因為
       * 「右圖」常常跟文字並排，那種情況留白算出來會偏小。
       */
      const wantsFig = /[下右左上]?圖|如圖|附圖/.test(stem);
      /*
       * 圖到底在不在？有些卷的原始 PDF **根本沒有圖**：
       * dental2 105100 卷二 p7 第 63 題「下圖之上顎根尖片模糊影像」底下整片空白，
       * 考選部那份 PDF 就沒印 X 光片。這種題硬塞一張空白圖比不給還糟 ——
       * 要標成缺圖，讓前端顯示「本題含有圖片但無法顯示，請參考原始考卷」。
       *
       * 判法：把文字行佔掉的 y 區間挖掉，取剩下**最大的那個空檔**，
       * 真的去看那塊像素有沒有墨。只靠「留白幾 pt」判不得 ——
       * 圖文並排時同一個 y 會有好幾行，加總起來比整段還高，會算出負值。
       */
      const rows = bandLines.map((l) => [l.y, l.y + (l.h || 12)]).sort((a, b) => a[0] - b[0]);
      let gap = null, cur = top;
      for (const [y0, y1] of rows) { if (y0 - cur > (gap ? gap[1] - gap[0] : 18)) gap = [cur, y0]; cur = Math.max(cur, y1); }
      if (bottom - cur > (gap ? gap[1] - gap[0] : 18)) gap = [cur, bottom];
      const slack = gap ? Math.round(gap[1] - gap[0]) : 0;

      const page = doc.loadPage(hit.pg.idx);
      const px = page.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceRGB, false, true);
      const png = Buffer.from(px.asPNG());
      page.destroy();
      const name = `${exam}_${q.exam_code}_${slug(q.subject)}_q${q.number}_fig.webp`;
      const out = path.join(APPLY ? IMG_OUT : TMP, name);
      /*
       * 一定要用 pixmap 自己的尺寸夾範圍，不能拿 page bounds × SCALE 去算 ——
       * mupdf 的 getBounds() 與算出來的像素尺寸會差個一兩 px，sharp 直接
       * 丟 "bad extract area"，而且是整支中斷不是跳過這一題。
       */
      const meta = await sharp(png).metadata();
      const t0 = Math.max(0, Math.min(meta.height - 2, Math.round(top * SCALE)));
      const h0 = Math.max(2, Math.min(Math.round((bottom - top) * SCALE), meta.height - t0));
      let band = await sharp(png).extract({ left: 0, top: t0, width: meta.width, height: h0 }).png().toBuffer();
      /*
       * 題目排在頁尾時，圖會被擠到**下一頁**的開頭：
       * vet 106100 #72「本圖鵝隻最可能罹患何種疾病？」在第 11 頁最後一行，
       * 鵝的照片在第 12 頁。切到頁尾就停等於交出一張沒有圖的圖。
       * 沒找到下一題（nx 為 null）就表示本頁到此為止，把下一頁頂端
       * 到它第一個題號為止那一段接上來。
       */
      let stitched = false, tailInk = 999;
      if (!nx && hit.pg.idx + 1 < pages.length) {
        const np = pages[hit.pg.idx + 1];
        const firstQ = np.lines.find((l) => /^\d{1,3}\s*[.、．]?\s*\D/.test(l.t.trim()) && l.y > 60);
        const cut = firstQ ? firstQ.y - 4 : np.h - 24;
        if (cut > 60) {
          const np2 = doc.loadPage(np.idx);
          const npng = Buffer.from(np2.toPixmap(mupdf.Matrix.scale(SCALE, SCALE), mupdf.ColorSpace.DeviceRGB, false, true).asPNG());
          np2.destroy();
          const nm = await sharp(npng).metadata();
          const nt = Math.max(0, Math.round(50 * SCALE));
          const nh = Math.max(2, Math.min(Math.round((cut - 50) * SCALE), nm.height - nt));
          const tail = await sharp(npng).extract({ left: 0, top: nt, width: nm.width, height: nh }).png().toBuffer();
          const bm = await sharp(band).metadata();
          band = await sharp({ create: { width: Math.max(bm.width, nm.width), height: bm.height + nh, channels: 3, background: '#ffffff' } })
            .composite([{ input: band, top: 0, left: 0 }, { input: tail, top: bm.height, left: 0 }]).png().toBuffer();
          /*
           * 接來的那一段也要量：不能因為「有接下一頁」就跳過空白檢查 ——
           * 會沒圖的題（dental2 105100 #63）剛好都排在頁尾，nx 是 null，
           * 一跳過就全部漏掉。本頁空檔**和**下一頁接來的那段都白，才算沒圖。
           */
          tailInk = 255 - (await sharp(tail).greyscale().stats()).channels[0].mean;
          stitched = true;
        }
      }
      /*
       * ⚠️ stats() 不吃同一條 pipeline 上的 extract()（reference_sharp_stats_trap），
       * 一定要先 toBuffer() 再開新的 sharp 量，否則量到的是整頁。
       */
      /*
       * 預設「有墨」。圖排在文字**右邊**時（「右圖藥材…」那一型）根本沒有
       * 垂直空檔，slack 會是 0 —— 預設值若當成全白，會把一整批有圖的題
       * 誤標成缺圖。寧可漏判，不可誤殺。
       */
      /*
       * 門檻要卡在 255.0。圖裡的**座標軸刻度本身就是文字行**（聽力圖的
       * 125/250/500、質譜的 m/z），所以有圖的題反而算不出大空檔，
       * 量到的只是行與行之間那點白。實測分得很乾淨：
       *   真的空白 → 平均亮度正好 255.0
       *   有圖     → 252.3 ~ 254.7
       * 一開始用 min（最暗的一顆像素）判，一顆掃描雜點就矇混過關；
       * 後來用 mean 但門檻放 20，又把一整批有圖的誤殺。
       */
      let gapInk = 999;
      if (gap && slack >= 18) {
        const gt = Math.max(0, Math.round((gap[0] - top) * SCALE));
        const gh = Math.max(2, Math.min(Math.round(slack * SCALE), h0 - gt));
        const gbuf = await sharp(band).extract({ left: 0, top: gt, width: meta.width, height: gh }).png().toBuffer();
        /*
         * 用 mean 不能用 min：min 只要整塊裡有**一顆**雜點（掃描噪點、
         * 頁面邊框的一條線）就會判成「有圖」。dental2 105100 #80 的 425pt
         * 空檔就是這樣矇混過關的。平均亮度才看得出整塊是不是白的。
         */
        const st2 = await sharp(gbuf).greyscale().stats();
        gapInk = 255 - st2.channels[0].mean;   // 全白 → 0
      }
      if (wantsFig && gapInk < 0.05 && (!stitched || tailInk < 0.05)) {
        report.push(`◻ ${tag} 原卷這一段沒有圖（空檔 ${slack}pt 平均亮度 ${(255 - gapInk).toFixed(1)}）→ 標缺圖`);
        if (APPLY) { delete q.image_url; q.incomplete = 'missing_image'; dirty++; }
        blanks++;
        continue;
      }
      /*
       * trim() 內部也是一次 extract：整片白的時候它算出零尺寸，
       * sharp 丟的是 "extract_area: bad extract area"，看起來像上面那個
       * extract 壞掉，其實是 trim。所以要分兩段做，並留退路。
       */
      try { await sharp(band).trim({ threshold: 12 }).webp({ quality: 80 }).toFile(out); }
      catch { await sharp(band).webp({ quality: 80 }).toFile(out); }
      report.push(`${wantsFig && slack < 18 ? '⚠' : '✓'} ${tag} p${hit.pg.idx + 1} y${Math.round(top)}-${Math.round(bottom)} 留白${Math.round(slack)}pt${root ? ' 併根題#' + root : ''} → ${name}`);
      if (APPLY) { q.image_url = '/question-images/' + name; dirty++; }
      wrote++;
    }
    if (dirty && APPLY) fs.writeFileSync(path.join(DIR, f), JSON.stringify(raw, null, 2));
  }
  console.log(report.join('\n'));
  console.log(`\n切出 ${wrote} 張｜原卷沒圖改標缺圖 ${blanks} 題｜失敗 ${report.filter((r) => r.startsWith('✗')).length} 張${APPLY ? '（已寫入題庫）' : '（試跑，圖在 _tmp/recrop-patrol/）'}`);
})();
