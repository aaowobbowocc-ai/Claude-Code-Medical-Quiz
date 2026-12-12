#!/usr/bin/env node
/**
 * 重切「插圖帶」—— 題幹最後一行與選項第一行之間的那一整段。
 *
 * 為什麼要重切：這幾題的圖是四選一的圖示題，考選部把 ①②③④ 印在圖的
 * 旁邊（上、下、或左側都有），而既有的補圖工具切的時候沒帶到標籤：
 *   · ot 107100 #46 / rt 108030 #67 / medlab 106020·107020·114020
 *     —— 標籤在圖的左側，切出來只剩半個括號
 *   · counseling-psychology 100140 #11 —— 標籤在圖的正下方，被切掉
 *   · tcm2 101110 #25 —— 底部標籤被切掉，頂端反而多切進一行題幹文字
 *   · public-health 115100 #29 —— 四張圖完全沒帶標籤
 * 這幾題的選項就是「①」「②」「③」「④」，看不到標籤等於答不了
 * （見 project_figure_label_markers）。
 *
 * 作法刻意很笨：**整段照原卷切一張**，不去分割成四張小圖。
 * 分割才是這批圖壞掉的原因 —— 每多一刀就多一次切掉標籤的機會，
 * 而且考選部的排版本身（橫排四張／直排四張／2×2）就是題目的一部分。
 * 照抄整段也符合「含圖題題幹 100% 等同考選部」（feedback_image_questions_verbatim）。
 *
 * 座標是人工對過原卷文字層定出來的（每一題的 y 上界＝題幹最後一行的底，
 * 下界＝選項第一行的頂），寫死在 JOBS 裡。重跑是冪等的：同一份 PDF
 * 切出同一張圖，覆寫自己沒有副作用。
 *
 * 用法：
 *   node scripts/recrop-figure-bands.js            # 只切圖，存到 _tmp/recrop/
 *   node scripts/recrop-figure-bands.js --apply    # 寫進 public/question-images 並改題庫
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { identifyPaper } = require('./lib/moex-one-question-rebuild');
const { atomicWriteJson } = require('./lib/atomic-write');

const DIR = path.join(__dirname, '..');
const IMG_DIR = path.join(DIR, '..', 'frontend', 'public', 'question-images');
const OUT_DIR = path.join(DIR, '_tmp', 'recrop');
const APPLY = process.argv.includes('--apply');
const ZOOM = 4;          // 300dpi 等級，標籤的圈號才不會糊掉
const PAD = 1;           // 上下各留一點，免得標籤的邊被削掉

/**
 * page 是 0-based。y0/y1 是 PDF 座標（72dpi），x0/x1 同。
 * 取法：y0 = 題幹最後一行的 (y + h)，y1 = 選項第一行的 y。
 */
const JOBS = [
  { tag: 'ot_107100_q46', file: 'questions-ot.json', exam: 'ot', code: '107100', subject: '生理疾病職能治療學', number: 46,
    page: 6, y0: 532, y1: 688, x0: 25, x1: 572 },
  { tag: 'rt_108030_q67', file: 'questions-rt.json', exam: 'rt', code: '108030', subject: '呼吸疾病學', number: 67,
    page: 10, y0: 20, y1: 400, x0: 25, x1: 572 },
  { tag: 'medlab_106020_q38', file: 'questions-medlab.json', exam: 'medlab', code: '106020', subject: '臨床血液學與血庫學', number: 38,
    page: 3, y0: 455, y1: 565, x0: 25, x1: 572 },
  { tag: 'medlab_107020_q38', file: 'questions-medlab.json', exam: 'medlab', code: '107020', subject: '臨床血液學與血庫學', number: 38,
    page: 5, y0: 318, y1: 418, x0: 25, x1: 572 },
  { tag: 'medlab_114020_q40', file: 'questions-medlab.json', exam: 'medlab', code: '114020', subject: '臨床血液學與血庫學', number: 40,
    page: 8, y0: 502, y1: 632, x0: 25, x1: 572 },
  { tag: 'counseling-psychology_100140_q11', file: 'questions-counseling-psychology.json', exam: 'counseling-psychology', code: '100140', subject: '諮商的心理學基礎', number: 11,
    page: 1, y0: 383, y1: 504, x0: 25, x1: 572 },
  { tag: 'tcm2_101110_q25', file: 'questions-tcm2.json', exam: 'tcm2', code: '101110', subject: '中醫臨床醫學(三)', number: 25,
    page: 2, y0: 260, y1: 398, x0: 40, x1: 572 },
  { tag: 'public-health_115100_q29', file: 'questions-public-health.json', exam: 'public-health', code: '115100', subject: '環境與職業衛生', number: 29,
    page: 2, y0: 642, y1: 744, x0: 25, x1: 572 },
];

async function renderBand(buf, job) {
  const mupdf = await import('mupdf');
  const doc = mupdf.Document.openDocument(buf, 'application/pdf');
  const page = doc.loadPage(job.page);
  const pix = page.toPixmap(mupdf.Matrix.scale(ZOOM, ZOOM), mupdf.ColorSpace.DeviceRGB, false, true);
  const png = Buffer.from(pix.asPNG());
  const meta = await sharp(png).metadata();
  const box = {
    left: Math.max(0, Math.round(job.x0 * ZOOM)),
    top: Math.max(0, Math.round((job.y0 - PAD) * ZOOM)),
    width: Math.min(meta.width, Math.round((job.x1 - job.x0) * ZOOM)),
    height: Math.round((job.y1 - job.y0 + PAD * 2) * ZOOM),
  };
  box.width = Math.min(box.width, meta.width - box.left);
  box.height = Math.min(box.height, meta.height - box.top);
  // ⚠️ extract 之後一定要 toBuffer 再接下一步：sharp 的 stats()/trim() 不吃
  //    同一條 pipeline 上的 extract（見 reference_sharp_stats_trap）。
  const cropped = await sharp(png).extract(box).png().toBuffer();
  return sharp(cropped).trim({ threshold: 12 }).png().toBuffer();
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const edits = [];
  /*
   * 同一個題庫檔會被好幾個 job 用到（medlab 就有三題）。一定要共用同一份
   * 解析結果 —— 各自讀一份的話，三份 raw 互不相干，最後只有最後一個 job 的
   * 那一份被寫回去，前兩題的改動安靜消失（第一版就是這樣，106020 與
   * 107020 的 images 沒換到）。
   */
  const banks = new Map();
  const loadBank = (f) => {
    if (!banks.has(f)) banks.set(f, JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')));
    return banks.get(f);
  };

  for (const job of JOBS) {
    const raw = loadBank(job.file);
    const arr = Array.isArray(raw) ? raw : raw.questions;
    const sibs = arr.filter((q) => String(q.exam_code) === job.code && q.subject === job.subject);
    const q = sibs.find((x) => Number(x.number) === job.number);
    if (!q) { console.log(`SKIP ${job.tag} 題庫找不到這題`); continue; }

    const paper = await identifyPaper({ exam: job.exam, code: job.code, subject: job.subject, siblings: sibs, broken: [q] });
    if (!paper) { console.log(`SKIP ${job.tag} 認不出原卷`); continue; }

    const png = await renderBand(paper.buf, job);
    const m = await sharp(png).metadata();
    fs.writeFileSync(path.join(OUT_DIR, job.tag + '.png'), png);
    console.log(`CROP ${job.tag}  命中率 ${(paper.hit * 100).toFixed(0)}%  ${m.width}×${m.height}  舊圖 ${(q.images || []).length} 張`);
    edits.push({ job, q, raw, png });
  }

  if (!APPLY) { console.log(`\n切了 ${edits.length} 張到 _tmp/recrop/（dry-run，加 --apply 才會換掉題庫的圖）`); return; }

  const byFile = new Map();
  for (const e of edits) {
    const rel = `/question-images/${e.job.tag}_fig.webp`;
    await sharp(e.png).webp({ quality: 92 }).toFile(path.join(IMG_DIR, path.basename(rel)));
    const old = e.q.images || [];
    e.q.images = [rel];
    console.log(`→ ${e.job.tag}: ${old.length} 張 → ${rel}`);
    byFile.set(e.job.file, e.raw);
  }
  for (const [f, raw] of byFile) {
    atomicWriteJson(path.join(DIR, f), raw);
    console.log(`→ ${f} 寫回`);
  }
})().catch((e) => { console.error(e); process.exit(1); });
