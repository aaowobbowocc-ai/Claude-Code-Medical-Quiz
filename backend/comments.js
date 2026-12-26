const fs = require('fs');
const path = require('path');

const COMMENTS_FILE = path.join(__dirname, 'comments.json');
const DISCORD_WEBHOOK = process.env.DISCORD_REPORT_WEBHOOK_URL;
const REPORT_THRESHOLD = 5;

function loadComments() {
  try {
    return JSON.parse(fs.readFileSync(COMMENTS_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

let comments = loadComments();

function saveComments() {
  try {
    fs.writeFileSync(COMMENTS_FILE, JSON.stringify(comments), 'utf-8');
  } catch {}
}

setInterval(saveComments, 120_000);

async function notifyReportedComment(target, comment) {
  if (!DISCORD_WEBHOOK) return;
  try {
    await fetch(DISCORD_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [{
          title: '🚩 留言被檢舉 5 次',
          color: 0xff6600,
          fields: [
            { name: '留言者', value: `${comment.avatar} ${comment.name}`, inline: true },
            { name: '檢舉次數', value: `${comment.reported}`, inline: true },
            { name: '位置', value: target, inline: true },
            { name: '留言內容', value: comment.text.slice(0, 500) },
            { name: '留言 ID', value: `\`${comment.id}\``, inline: true },
            { name: '發表時間', value: comment.createdAt.slice(0, 19).replace('T', ' '), inline: true },
          ],
          footer: { text: '回覆 DELETE commentId 來刪除此留言' },
        }],
      }),
    });
  } catch (e) {
    console.error('Discord comment report failed:', e.message);
  }
}

function registerRoutes(app) {
  // GET /comments?target=questionId_or_noteId
  app.get('/comments', (req, res) => {
    const { target } = req.query;
    if (!target) return res.status(400).json({ error: 'target required' });
    const list = (comments[target] || [])
      .map(c => ({
        id: c.id,
        name: c.name,
        avatar: c.avatar,
        text: c.deleted ? null : c.text,
        deleted: !!c.deleted,
        likes: c.likes.length,
        createdAt: c.createdAt,
      }))
      .sort((a, b) => b.likes - a.likes || new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ comments: list });
  });

  // POST /comments  body: { target, name, avatar, text, userId }
  app.post('/comments', (req, res) => {
    const { target, name, avatar, text, userId } = req.body;
    if (!target || !text?.trim()) return res.status(400).json({ error: 'target and text required' });
    // target must be a plain key (avoid prototype pollution + invalid keys)
    if (typeof target !== 'string' || !/^[A-Za-z0-9_-]+$/.test(target) || target.length > 80) {
      return res.status(400).json({ error: 'invalid target' });
    }
    if (text.trim().length > 500) return res.status(400).json({ error: 'text too long (max 500)' });

    if (!comments[target]) comments[target] = [];

    const comment = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: (name || '匿名').slice(0, 20),
      avatar: (avatar || '👤').slice(0, 8),
      text: text.trim().slice(0, 500),
      userId: userId || 'anon',
      likes: [],
      reported: 0,
      reportedBy: [],
      deleted: false,
      createdAt: new Date().toISOString(),
    };

    comments[target].push(comment);

    if (comments[target].length > 100) {
      comments[target] = comments[target].slice(-100);
    }

    saveComments();
    res.json({ ok: true, comment: { id: comment.id, name: comment.name, avatar: comment.avatar, text: comment.text, likes: 0, createdAt: comment.createdAt } });
  });

  // POST /comments/like  body: { target, commentId, userId }
  app.post('/comments/like', (req, res) => {
    const { target, commentId, userId } = req.body;
    if (!target || !commentId || !userId) return res.status(400).json({ error: 'missing fields' });

    const list = comments[target];
    if (!list) return res.status(404).json({ error: 'not found' });

    const comment = list.find(c => c.id === commentId);
    if (!comment || comment.deleted) return res.status(404).json({ error: 'comment not found' });

    const idx = comment.likes.indexOf(userId);
    if (idx >= 0) {
      comment.likes.splice(idx, 1);
    } else {
      comment.likes.push(userId);
    }

    res.json({ ok: true, likes: comment.likes.length, liked: idx < 0 });
  });

  // POST /comments/report  body: { target, commentId, userId }
  app.post('/comments/report', (req, res) => {
    const { target, commentId, userId } = req.body;
    if (!target || !commentId) return res.status(400).json({ error: 'missing fields' });

    const list = comments[target];
    if (!list) return res.status(404).json({ error: 'not found' });

    const comment = list.find(c => c.id === commentId);
    if (!comment || comment.deleted) return res.status(404).json({ error: 'comment not found' });

    // Prevent duplicate reports from same user
    if (!comment.reportedBy) comment.reportedBy = [];
    if (userId && comment.reportedBy.includes(userId)) {
      return res.json({ ok: true, alreadyReported: true });
    }

    comment.reported++;
    if (userId) comment.reportedBy.push(userId);

    // Notify on Discord when threshold reached
    if (comment.reported === REPORT_THRESHOLD) {
      notifyReportedComment(target, comment);
    }

    res.json({ ok: true });
  });

  // POST /comments/admin/dump  body: { secret }
  // 整包匯出（comments.json 只存在 Oracle VM 上，沒有任何備份也沒有列表 API）。
  app.post('/comments/admin/dump', (req, res) => {
    if (req.body?.secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'forbidden' });
    const targets = Object.keys(comments).sort();
    res.json({
      targets: targets.length,
      total: targets.reduce((n, t) => n + comments[t].length, 0),
      comments: Object.fromEntries(targets.map(t => [t, comments[t]])),
    });
  });

  // POST /comments/admin/rekey  body: { secret, map: { oldTarget: newTarget }, apply }
  // 搬 target key 用（舊的 `q_<id>` 沒有考試命名空間，跨考試撞題號）。
  // 不覆寫已有內容的目的地；舊 key 不存在就略過，因此可重複執行。
  app.post('/comments/admin/rekey', (req, res) => {
    const { secret, map, apply } = req.body || {};
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'forbidden' });
    if (!map || typeof map !== 'object' || Array.isArray(map)) return res.status(400).json({ error: 'map required' });

    const KEY = /^[A-Za-z0-9_-]{1,80}$/;
    const moved = [], skipped = [];
    for (const [from, to] of Object.entries(map)) {
      if (!KEY.test(from) || typeof to !== 'string' || !KEY.test(to)) { skipped.push([from, to, 'invalid key']); continue; }
      if (from === to) { skipped.push([from, to, 'same key']); continue; }
      if (!Object.prototype.hasOwnProperty.call(comments, from)) { skipped.push([from, to, 'source missing']); continue; }
      if (comments[to]?.length) { skipped.push([from, to, 'destination not empty']); continue; }
      if (apply) { comments[to] = comments[from]; delete comments[from]; }
      moved.push([from, to, comments[apply ? to : from].length]);
    }
    if (apply && moved.length) saveComments();
    res.json({ ok: true, applied: !!apply, moved, skipped });
  });

  // DELETE /comments/admin  body: { commentId, secret }
  // For admin to delete reported comments
  app.post('/comments/admin/delete', (req, res) => {
    const { commentId, secret } = req.body;
    if (secret !== process.env.ADMIN_SECRET) return res.status(403).json({ error: 'forbidden' });

    for (const target of Object.keys(comments)) {
      const comment = comments[target].find(c => c.id === commentId);
      if (comment) {
        comment.deleted = true;
        comment.text = '';
        saveComments();
        return res.json({ ok: true, target, commentId });
      }
    }
    res.status(404).json({ error: 'comment not found' });
  });
}

module.exports = { registerRoutes, saveComments };
