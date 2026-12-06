#!/usr/bin/env node
/**
 * 產生 Sign in with Apple 的 client secret（ES256 JWT），給 Supabase 用。
 *
 * Supabase → Authentication → Sign In / Providers → Apple → Secret Key 貼這個。
 * Apple 規定這個 JWT 最長 180 天，到期要重產，所以這支要能重複使用。
 *
 * ⚠️ 產出來的 JWT 本身就是密鑰，**一律寫進檔案，不印到終端機**。
 *    印出來會留在 shell 歷史、終端機卷軸、以及任何在看這個 session 的地方。
 *    同理 .p8 的內容也絕不印出。
 *
 * ⚠️ .p8 只能從 Apple 下載一次。2026-12-06 就是因為 AuthKey_BUULKWT6T9.p8
 *    在本機被刪掉（Downloads、OneDrive、回收桶都找過）而救不回來，
 *    只能到 Apple 重建一把新的。拿到新的 .p8 請放到不會被清掉的地方。
 *
 *   node scripts/make-apple-client-secret.js --p8=<AuthKey_XXX.p8 的路徑> --kid=<Key ID>
 *   （可選）--days=180 --out=<輸出檔> --sub=<Services ID> --team=<Team ID>
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const arg = (n, d) => {
  const hit = process.argv.find((a) => a.startsWith('--' + n + '='));
  return hit ? hit.split('=').slice(1).join('=') : d;
};

const P8 = arg('p8');
const KID = arg('kid');
const TEAM = arg('team', 'FS8L95V9R5');          // Apple Team ID
const SUB = arg('sub', 'tw.examking.signin');     // Services ID（＝OAuth client_id）
const DAYS = Number(arg('days', '180'));

if (!P8 || !KID) {
  console.error('用法：node scripts/make-apple-client-secret.js --p8=<AuthKey_XXX.p8> --kid=<Key ID>');
  console.error('      Key ID 就是檔名裡 AuthKey_ 後面那一串。');
  process.exit(1);
}
if (!fs.existsSync(P8)) { console.error('找不到金鑰檔：' + P8); process.exit(1); }
if (DAYS < 1 || DAYS > 180) { console.error('--days 要在 1~180 之間（Apple 上限 180 天）'); process.exit(1); }

// 預設輸出到 .p8 旁邊，而不是 repo 裡 —— 免得不小心被 commit
const OUT = path.resolve(arg('out', path.join(path.dirname(path.resolve(P8)), 'apple-client-secret.txt')));
const REPO = path.resolve(__dirname, '..', '..');
if (OUT.toLowerCase().startsWith(REPO.toLowerCase())) {
  console.error('拒絕寫進 repo（' + OUT + '）—— 這是密鑰，不可以進版控。換一個 --out。');
  process.exit(1);
}

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o))
  .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const now = Math.floor(Date.now() / 1000);
const exp = now + DAYS * 86400;
const head = b64({ alg: 'ES256', kid: KID });
const body = b64({ iss: TEAM, iat: now, exp, aud: 'https://appleid.apple.com', sub: SUB });

let sig;
try {
  // JWT 的 ES256 要 r||s 原始格式，不是 DER —— 少了 ieee-p1363 Apple 會回 invalid_client
  sig = crypto.createSign('SHA256')
    .update(head + '.' + body)
    .sign({ key: fs.readFileSync(P8, 'utf8'), dsaEncoding: 'ieee-p1363' })
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
} catch (e) {
  console.error('簽章失敗：' + e.message);
  console.error('（.p8 內容壞掉，或這把不是 ES256 的 EC 金鑰）');
  process.exit(1);
}

const jwt = head + '.' + body + '.' + sig;
fs.writeFileSync(OUT, jwt + '\n', { mode: 0o600 });

const d = new Date(exp * 1000);
const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
console.log('✓ 已產生 client secret（長度 ' + jwt.length + '）');
console.log('   Key ID (kid) : ' + KID);
console.log('   Team ID (iss): ' + TEAM);
console.log('   Services ID  : ' + SUB);
console.log('   到期         : ' + ymd + '（' + DAYS + ' 天）');
console.log('   寫到         : ' + OUT);
console.log('');
console.log('下一步：打開上面那個檔，整串貼到');
console.log('  Supabase → Authentication → Sign In / Providers → Apple → Secret Key');
console.log('存檔後用 iOS App 實測一次「用 Apple 登入」，確認會通，再去 Apple 撤銷舊金鑰。');
console.log('貼完請把這個檔刪掉。');
