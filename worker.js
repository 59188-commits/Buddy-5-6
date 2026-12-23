// Buddy ปีใหม่ ม.5/6 : Cloudflare Worker + D1 (binding: DB, secret: ADMIN_KEY)

import song from './song.mp3';

const json = (d, s = 200) => Response.json(d, { status: s });
const fail = (m, s = 400) => json({ error: m }, s);

async function hash(text) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function init(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, pin TEXT, salt TEXT, fails INTEGER DEFAULT 0, target INTEGER UNIQUE, opened INTEGER DEFAULT 0, wish TEXT DEFAULT \'\')'),
    db.prepare('CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)')
  ]);
  await db.prepare('CREATE TABLE IF NOT EXISTS prizes (id INTEGER PRIMARY KEY, pid INTEGER UNIQUE, name TEXT, prize TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, giver INTEGER, mine INTEGER, text TEXT)').run();
  try { await db.prepare("ALTER TABLE people ADD COLUMN msg TEXT DEFAULT ''").run(); } catch {}
}

function rand(n) {
  const a = new Uint32Array(1);
  const max = Math.floor(4294967296 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= max);
  return a[0] % n;
}

// สับรายชื่อแล้วต่อเป็นวงเดียว: ไม่จับได้ตัวเอง ไม่ซ้ำ ไม่จับกันเป็นคู่
async function shuffle(db) {
  const { results } = await db.prepare('SELECT id FROM people').all();
  const ids = results.map(r => r.id);
  if (ids.length < 3) return false;
  for (let i = ids.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  await db.batch([
    db.prepare('UPDATE people SET target = NULL, opened = 0, msg = \'\''),
    db.prepare("DELETE FROM settings WHERE k = 'reveal'"), db.prepare('DELETE FROM chat'),
    ...ids.map((id, i) => db.prepare('UPDATE people SET target = ? WHERE id = ?').bind(ids[(i + 1) % ids.length], id))
  ]);
  return true;
}

const PAIRS = 'SELECT a.name AS giver, b.name AS receiver FROM people a JOIN people b ON a.target = b.id ORDER BY a.id';

async function api(req, env, path) {
  const db = env.DB;
  await init(db);

  if (path === '/api/state') {
    const [p, s] = await db.batch([
      db.prepare('SELECT id, name, pin IS NOT NULL AS hasPin, opened, target IS NOT NULL AS ready FROM people ORDER BY id'),
      db.prepare('SELECT k, v FROM settings')
    ]);
    const w = await db.prepare('SELECT name, prize FROM prizes ORDER BY id DESC').all();
    const settings = Object.fromEntries(s.results.map(r => [r.k, r.v]));
    const answers = settings.reveal === '1' ? (await db.prepare(PAIRS).all()).results : [];
    return json({ answers, winners: w.results, people: p.results, settings });
  }
  if (req.method !== 'POST') return fail('ไม่พบหน้า', 404);
  const body = await req.json().catch(() => ({}));

  if (path === '/api/join') {
    const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const pin = String(body.pin || '');
    if (!name) return fail('พิมพ์ชื่อก่อน');
    if (!/^\d{4}$/.test(pin)) return fail('PIN ต้องเป็นตัวเลข 4 หลัก');
    const salt = crypto.randomUUID();
    // เพิ่มได้เฉพาะก่อนสุ่ม และไม่เกิน 80 คน
    const r = await db.prepare('INSERT OR IGNORE INTO people (name, pin, salt) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM people WHERE target IS NOT NULL) AND (SELECT COUNT(*) FROM people) < 80')
      .bind(name, await hash(salt + pin), salt).run();
    return r.meta.changes ? json({ message: 'ลงชื่อแล้ว จำ PIN ไว้ รอผู้ดูแลกดสุ่ม' }) : fail('ลงชื่อไม่ได้ ชื่อนี้มีแล้วหรือปิดรับชื่อแล้ว');
  }

  if (path === '/api/me') {
    const pin = String(body.pin || '');
    if (!/^\d{4}$/.test(pin)) return fail('PIN ต้องเป็นตัวเลข 4 หลัก');
    let me = await db.prepare('SELECT * FROM people WHERE id = ?').bind(Number(body.id)).first();
    if (!me) return fail('ไม่พบชื่อนี้');
    if (!me.target) return fail('ครูหรือหัวหน้าห้องยังไม่เปิดให้จับ');
    if (!me.pin) {
      const salt = crypto.randomUUID();
      await db.prepare('UPDATE people SET pin = ?, salt = ? WHERE id = ? AND pin IS NULL')
        .bind(await hash(salt + pin), salt, me.id).run();
      me = await db.prepare('SELECT * FROM people WHERE id = ?').bind(me.id).first();
    }
    // นับครั้งก่อนตรวจ เพื่อกันการเดา PIN พร้อมกันหลายคำขอ
    const t = await db.prepare('UPDATE people SET fails = fails + 1 WHERE id = ? AND fails < 5').bind(me.id).run();
    if (!t.meta.changes) return fail('ใส่ผิดเกิน 5 ครั้ง ให้ผู้ดูแลรีเซ็ต PIN', 429);
    if (await hash(me.salt + pin) !== me.pin) return fail('PIN ไม่ถูกต้อง', 401);

    const wish = typeof body.wish === 'string' ? body.wish.slice(0, 200) : null;
    await db.prepare('UPDATE people SET fails = 0, opened = 1, wish = COALESCE(?, wish) WHERE id = ?').bind(wish, me.id).run();
    const santa = await db.prepare('SELECT id FROM people WHERE target = ?').bind(me.id).first();
    const text = String(body.text || '').trim().slice(0, 200);
    if (text) {
      // mine = 1 คือข้อความจากคนให้, 0 คือจากคนรับ
      const toBuddy = body.to === 'buddy';
      await db.prepare('INSERT INTO chat (giver, mine, text) VALUES (?, ?, ?)').bind(toBuddy ? me.id : santa.id, toBuddy ? 1 : 0, text).run();
    }
    const thread = async (giver) => (await db.prepare('SELECT mine, text FROM (SELECT id, mine, text FROM chat WHERE giver = ? ORDER BY id DESC LIMIT 30) ORDER BY id').bind(giver).all()).results;
    const buddy = await db.prepare('SELECT name, wish FROM people WHERE id = ?').bind(me.target).first();
    return json({ name: me.name, wish: wish ?? me.wish, buddy, toBuddy: await thread(me.id), toSanta: await thread(santa.id) });
  }

  // ส่วนผู้ดูแล
  if (!env.ADMIN_KEY) return fail('ยังไม่ได้ตั้งค่า ADMIN_KEY', 500);
  if (await hash(String(body.key || '')) !== await hash(env.ADMIN_KEY)) return fail('รหัสผู้ดูแลไม่ถูกต้อง', 401);

  if (path === '/api/admin/check') return json({ ok: true });
  if (path === '/api/admin/names') {
    const names = [...new Set(String(body.names || '').split('\n').map(x => x.trim().slice(0, 60)).filter(Boolean))];
    if (names.length < 3 || names.length > 80) return fail('ใส่รายชื่อ 3 ถึง 80 คน (ชื่อห้ามซ้ำ)');
    await db.batch([
      db.prepare('DELETE FROM people'),
      db.prepare('DELETE FROM prizes'),
      db.prepare("DELETE FROM settings WHERE k = 'reveal'"), db.prepare('DELETE FROM chat'),
      ...names.map((n, i) => db.prepare('INSERT INTO people (id, name) VALUES (?, ?)').bind(i + 1, n))
    ]);
    return json({ message: 'บันทึก ' + names.length + ' คนแล้ว' });
  }
  if (path === '/api/admin/remove') {
    await db.batch([
      db.prepare('DELETE FROM people WHERE id = ?').bind(Number(body.id)),
      db.prepare("UPDATE people SET target = NULL, opened = 0, msg = ''"),
      db.prepare("DELETE FROM settings WHERE k = 'reveal'"), db.prepare('DELETE FROM chat')
    ]);
    return json({ message: 'ลบแล้ว ถ้าเคยสุ่มไปต้องกดสุ่มใหม่' });
  }
  if (path === '/api/admin/prize') {
    const prize = String(body.prize || '').trim().slice(0, 60);
    if (!prize) return fail('พิมพ์ชื่อรางวัลก่อน');
    const { results } = await db.prepare('SELECT id, name FROM people WHERE id NOT IN (SELECT pid FROM prizes)').all();
    if (!results.length) return fail('ทุกคนได้รางวัลแล้ว');
    const w = results[rand(results.length)];
    await db.prepare('INSERT INTO prizes (pid, name, prize) VALUES (?, ?, ?)').bind(w.id, w.name, prize).run();
    return json({ winner: w.name, prize });
  }
  if (path === '/api/admin/clearprize') {
    await db.prepare('DELETE FROM prizes').run();
    return json({ message: 'ล้างผลรางวัลแล้ว' });
  }
  if (path === '/api/admin/clearchat') {
    await db.prepare('DELETE FROM chat').run();
    return json({ message: 'ล้างข้อความแล้ว' });
  }
  if (path === '/api/admin/pairs') {
    const { results } = await db.prepare(PAIRS).all();
    return results.length ? json({ pairs: results }) : fail('ยังไม่ได้สุ่ม');
  }
  if (path === '/api/admin/reveal') {
    await db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('reveal', ?)").bind(body.on ? '1' : '0').run();
    return json({ message: body.on ? 'เปิดเฉลยแล้ว ทุกคนเห็นได้' : 'ปิดเฉลยแล้ว' });
  }
  if (path === '/api/admin/draw') {
    return await shuffle(db) ? json({ message: 'สุ่มเรียบร้อย เปิดให้จับแล้ว' }) : fail('ต้องมีรายชื่ออย่างน้อย 3 คน');
  }
  if (path === '/api/admin/resetpin') {
    await db.prepare('UPDATE people SET pin = NULL, salt = NULL, fails = 0 WHERE id = ?').bind(Number(body.id)).run();
    return json({ message: 'รีเซ็ต PIN แล้ว' });
  }
  if (path === '/api/admin/settings') {
    await db.batch(['budget', 'date'].map(k =>
      db.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)').bind(k, String(body[k] || '').slice(0, 60))));
    return json({ message: 'บันทึกการตั้งค่าแล้ว' });
  }
  return fail('ไม่พบคำสั่ง', 404);
}

const HTML = String.raw`<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>จับบัดดี้ปีใหม่ ม.5/6</title>
<link href="https://fonts.googleapis.com/css2?family=Mitr:wght@500&family=Sarabun:wght@400;600&display=swap" rel="stylesheet">
<style>
:root{--night:#101f4a;--card:#fffdf8;--ink:#1b2550;--red:#d62f4b;--deep:#a81d38;--gold:#ffcb52;--line:#e6dccb}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;color:var(--ink);font:17px/1.6 Sarabun,sans-serif;background:radial-gradient(circle,#ffcb52 2px,transparent 3px) 0 0/97px 113px,radial-gradient(circle,#fff 1px,transparent 2px) 31px 47px/59px 71px,radial-gradient(circle,#ff7a90 2px,transparent 3px) 53px 19px/131px 149px,linear-gradient(#101f4a,#27408b) fixed;background-color:var(--night)}
main{max-width:480px;margin:auto;padding:28px 16px 48px}
h1,h2{font-family:Mitr,sans-serif;margin:0 0 8px;line-height:1.3}
h1{color:#fff;font-size:2.1rem;text-align:center;text-shadow:0 3px 0 var(--deep)}
#info{color:var(--gold);margin:0 0 20px;text-align:center;font-weight:600}
.box{position:relative;width:104px;height:80px;margin:34px auto 18px;background:var(--red);border-radius:0 0 10px 10px}
.box::before{content:"";position:absolute;left:-8px;right:-8px;top:-6px;height:24px;background:#ee4a64;border-radius:6px;box-shadow:0 4px 6px #0003}
.box::after{content:"";position:absolute;left:43px;width:18px;top:-6px;bottom:0;background:var(--gold)}
.box i{position:absolute;bottom:86px;width:36px;height:28px;border:8px solid var(--gold);border-radius:50% 50% 8px 50%;left:18px;transform:rotate(15deg)}
.box i+i{left:50px;border-radius:50% 50% 50% 8px;transform:rotate(-15deg)}
section,details{background:var(--card);border-radius:20px;padding:20px;margin-bottom:18px;box-shadow:0 10px 30px #0004}
#login{border:3px solid var(--gold)}
select,input,textarea,button{width:100%;font:inherit;padding:12px 14px;margin-top:10px;border:2px solid var(--line);border-radius:12px;background:#fff;color:var(--ink)}
button{background:linear-gradient(var(--red),var(--deep));color:#fff;border:0;font-weight:600;cursor:pointer;box-shadow:0 4px 0 #6f1024}
button:active{transform:translateY(3px);box-shadow:0 1px 0 #6f1024}
:focus-visible{outline:3px solid var(--gold);outline-offset:2px}
small{display:block;margin-top:6px;color:#6b6480}
summary{cursor:pointer;font-weight:600}
#gift{text-align:center;border:3px dashed var(--red);animation:pop .5s cubic-bezier(.2,1.6,.4,1)}
#buddy{font:500 2.2rem Mitr,sans-serif;color:#fff;background:linear-gradient(135deg,var(--red),var(--deep));border:4px solid var(--gold);border-radius:16px;padding:18px 10px;margin:6px 0}
ul{list-style:none;padding:0;margin:0}
li{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-radius:10px}
li:nth-child(odd){background:#f6efe0}
li button{width:auto;margin:0 0 0 6px;padding:1px 10px;font-size:13px;box-shadow:none;background:var(--ink)}
[hidden]{display:none!important}
#count2{display:flex;gap:8px;justify-content:center;margin:0 0 20px;color:#fff;text-align:center}
#count2 b{display:block;min-width:68px;background:var(--card);color:var(--red);border-radius:12px;font:500 1.7rem Mitr,sans-serif;padding:6px}
#open{background:none;box-shadow:none;color:var(--ink)}
#open .box{display:block;margin:40px auto 14px}
.shake .box{animation:shake .45s}
@keyframes shake{20%,60%{transform:rotate(-12deg) scale(1.1)}40%,80%{transform:rotate(12deg) scale(1.1)}}
.bit{position:fixed;top:-12px;width:9px;height:14px;pointer-events:none;z-index:9;animation:fall linear forwards}
@keyframes fall{to{transform:translate(var(--x),105vh) rotate(720deg)}}
#inbox{background:#fdf0c8;border-radius:12px;padding:10px}
#mute{background:var(--ink)}
@media(prefers-reduced-motion:reduce){.bit{display:none}.shake .box{animation:none}}
@keyframes pop{from{transform:scale(.6);opacity:0}}
@media(prefers-reduced-motion:reduce){#gift{animation:none}}
body::after{content:"";position:fixed;inset:-200px 0 0;z-index:8;pointer-events:none;opacity:.7;background:radial-gradient(circle,#fff 2.5px,transparent 4px) 0 0/130px 200px,radial-gradient(circle,#fff 1.5px,transparent 3px) 60px 90px/90px 200px;animation:snow 9s linear infinite}
@keyframes snow{to{transform:translateY(200px)}}
main>.box,#open .box{animation:bob 2.4s ease-in-out infinite}
#open.shake .box{animation:shake .45s}
@keyframes bob{50%{transform:translateY(-10px) rotate(3deg)}}
h1{animation:glow 2.5s ease-in-out infinite alternate}
@keyframes glow{to{text-shadow:0 3px 0 #a81d38,0 0 22px #ffcb52}}
section,details{animation:rise .6s ease both}
#login{animation-delay:.1s}
@keyframes rise{from{transform:translateY(24px);opacity:0}}
button{transition:filter .2s,transform .1s}
button:hover{filter:brightness(1.12)}
#buddy.win{animation:win .7s cubic-bezier(.2,1.8,.4,1),halo 1.4s .7s ease-in-out infinite alternate}
@keyframes win{from{transform:scale(.3) rotate(-10deg)}}
@keyframes halo{to{box-shadow:0 0 28px 6px #ffcb52}}
@media(prefers-reduced-motion:reduce){body::after,h1,section,details,main>.box,#open .box,#buddy.win{animation:none!important}}
.tabs{display:flex;gap:8px;margin-bottom:16px}
.tabs button{margin:0;background:#ffffff26;box-shadow:none}
.tabs button.on{background:var(--gold);color:var(--ink)}
#step{color:#fff;text-align:center;font-weight:600}
#lucky{font:500 1.8rem Mitr,sans-serif;text-align:center;color:#fff;background:var(--red);border:4px solid var(--gold);border-radius:16px;padding:18px 10px;margin-top:12px}
button{position:relative;overflow:hidden}
.ripple{position:absolute;width:20px;height:20px;margin:-10px;border-radius:50%;background:#fff8;pointer-events:none;animation:ripple .6s ease-out forwards}
@keyframes ripple{to{transform:scale(16);opacity:0}}
#go,#bJoin,#bDraw,#bPrize{background:linear-gradient(110deg,var(--deep) 30%,#ff5d73 50%,var(--deep) 70%) 0 0/250% 100%;animation:shine 3s linear infinite}
@keyframes shine{to{background-position:-250% 0}}
button:disabled{filter:grayscale(.6);cursor:wait}
select,input,textarea{transition:border-color .2s,box-shadow .2s}
select:focus,input:focus,textarea:focus{border-color:var(--gold);box-shadow:0 0 0 5px #ffcb5244;outline:0}
#student:not([hidden]),#admin:not([hidden]){animation:slide .4s ease}
@keyframes slide{from{transform:translateX(24px);opacity:0}}
li{animation:slide .4s ease both}
li:nth-child(2){animation-delay:.05s}li:nth-child(3){animation-delay:.1s}li:nth-child(4){animation-delay:.15s}li:nth-child(n+5){animation-delay:.2s}
.box::before,.box i{transition:transform .4s cubic-bezier(.3,1.8,.5,1),opacity .4s}
#open.lift .box::before{transform:translate(-18px,-55px) rotate(-28deg)}
#open.lift .box i{opacity:0;transform:translateY(-60px)}
#toast{position:fixed;left:16px;right:16px;bottom:24px;max-width:440px;margin:auto;z-index:10;background:var(--card);color:var(--ink);border:3px solid var(--gold);border-radius:16px;padding:14px;text-align:center;font-weight:600;box-shadow:0 10px 30px #0006;transition:transform .35s cubic-bezier(.3,1.5,.5,1),opacity .3s,visibility .3s}
#toast:not(.on){transform:translateY(40px);opacity:0;visibility:hidden}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.ripple{display:none}}
#open .box{scale:1;transition:scale .35s cubic-bezier(.3,2,.5,1),filter .35s}
#open[data-n="1"] .box{scale:1.15;filter:drop-shadow(0 0 8px #ffcb52)}
#open[data-n="2"] .box{scale:1.3;filter:drop-shadow(0 0 18px #ffcb52)}
#open[data-n="3"] .box{scale:1.4;filter:drop-shadow(0 0 30px #ffcb52)}
#open[data-n]{min-height:190px}
.flash{position:fixed;inset:0;z-index:9;pointer-events:none;background:radial-gradient(circle,#fff,#ffcb5299 40%,transparent 70%);animation:flash .6s ease-out forwards}
@keyframes flash{from{opacity:0;transform:scale(.3)}30%{opacity:1}to{opacity:0;transform:scale(1.6)}}
#buddy.win{animation:spin3d .9s cubic-bezier(.2,1.4,.4,1),halo 1.4s .9s ease-in-out infinite alternate}
@keyframes spin3d{from{transform:perspective(600px) rotateY(540deg) scale(.3)}}
.tabs{position:relative;isolation:isolate;background:#ffffff1f;border-radius:16px;padding:5px;gap:0}
.tabs::before{content:"";position:absolute;z-index:-1;top:5px;bottom:5px;left:5px;width:calc(50% - 5px);background:var(--gold);border-radius:12px;transition:transform .4s cubic-bezier(.3,1.5,.5,1)}
.tabs:has(#tAdmin.on)::before{transform:translateX(100%)}
.tabs button,.tabs button.on{background:transparent;transition:color .25s,scale .15s}
button:active{scale:.96}
@media(prefers-reduced-motion:reduce){.flash{display:none}}
#tv{position:fixed;inset:0;z-index:7;overflow:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2vh;padding:80px 4vw 4vh;text-align:center;color:#fff;background:radial-gradient(circle at 50% 30%,#3552a8,#101f4a 70%)}
#tv nav{position:absolute;top:10px;left:10px;right:10px;display:flex;gap:6px;justify-content:center}
#tv nav button{width:auto;margin:0;font-size:14px;padding:8px 12px}
#tv h2{font-size:clamp(1.6rem,5vw,4rem)}
#tvBig{font:500 clamp(2.4rem,9vw,8rem)/1.35 Mitr,sans-serif;color:var(--gold);white-space:pre-line;text-shadow:0 6px 0 #a81d38}
#tvSub{font-size:clamp(1.1rem,2.6vw,2.2rem);margin:0;white-space:pre-line}
#tvPrize,#tvGo{max-width:420px}
#music{position:fixed;right:12px;bottom:12px;z-index:10;width:auto;margin:0;padding:6px 14px;font-size:14px;background:#101f4a;border:2px solid #ffcb52}
.lights{position:fixed;top:env(safe-area-inset-top,0);left:0;right:0;z-index:6;display:flex;justify-content:space-around;border-top:2px solid #ffffff55;pointer-events:none}
.lights b{width:9px;height:14px;border-radius:50%;background:var(--c);box-shadow:0 0 12px 3px var(--c);animation:twinkle 1.4s ease-in-out infinite alternate}
@keyframes twinkle{to{opacity:.25;box-shadow:0 0 2px var(--c)}}
.star{position:fixed;top:8%;left:-140px;width:120px;height:2px;z-index:6;pointer-events:none;background:linear-gradient(90deg,transparent,#fff);animation:shoot 7s ease-in infinite}
@keyframes shoot{0%{transform:translate(0,0) rotate(18deg)}18%,100%{transform:translate(140vw,46vw) rotate(18deg)}}
.spark{position:fixed;width:8px;height:8px;margin:-4px;z-index:11;pointer-events:none;background:#ffcb52;clip-path:polygon(50% 0,62% 38%,100% 50%,62% 62%,50% 100%,38% 62%,0 50%,38% 38%);animation:spark .7s ease-out forwards}
@keyframes spark{to{transform:translate(var(--x),var(--y)) scale(.2) rotate(180deg);opacity:0}}
section{transition:opacity .6s,translate .6s cubic-bezier(.3,1.4,.5,1)}
section.wait{opacity:0;translate:0 40px}
#count2 b.flip{animation:flip .5s ease}
@keyframes flip{from{transform:perspective(200px) rotateX(-90deg)}}
h2{background:linear-gradient(90deg,var(--ink) 40%,#d62f4b 50%,var(--ink) 60%) 0 0/300% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:sweep 5s linear infinite}
@keyframes sweep{from{background-position:100% 0}to{background-position:0 0}}
#tv h2{background:none;color:#fff}
#tv:not([hidden]) #tvBig{animation:breathe 2.2s ease-in-out infinite alternate}
@keyframes breathe{to{scale:1.05}}
#login{animation:rise .6s ease both,edge 2s ease-in-out infinite alternate}
@keyframes edge{to{box-shadow:0 0 28px 4px #ffcb52aa}}
@media(prefers-reduced-motion:reduce){.spark,.star{display:none}}
.chat{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto;margin-top:8px}
.chat p{margin:0;padding:6px 12px;border-radius:14px;background:#f0e8d6;align-self:flex-start;max-width:85%;overflow-wrap:anywhere;text-align:left}
.chat p.me{align-self:flex-end;background:#d62f4b;color:#fff}
#gift h2{margin-top:20px}
</style></head><body><main>
<div class="tabs"><button id="tStudent" class="on">หน้าเพื่อน</button><button id="tAdmin">ผู้ดูแล</button></div>
<div class="box" aria-hidden="true"><i></i><i></i></div>
<h1>จับบัดดี้ปีใหม่ ม.5/6</h1>
<p id="info"></p>
<div id="count2"></div>
<div id="student">
<p id="step"></p>
<section id="join" hidden>
<h2>ลงชื่อเข้าร่วม</h2>
<input id="jname" maxlength="60" placeholder="ชื่อเล่นและเลขที่ เช่น มายด์ 12">
<input id="jpin" type="password" inputmode="numeric" maxlength="4" placeholder="ตั้ง PIN 4 หลัก">
<button id="bJoin">ลงชื่อ</button>
</section>
<section id="login" hidden>
<h2>จับบัดดี้ของฉัน</h2>
<select id="who"></select>
<input id="pin" type="password" inputmode="numeric" maxlength="4" placeholder="PIN 4 หลัก">
<small>ใช้ PIN ที่ตั้งตอนลงชื่อ ถ้ายังไม่เคยตั้ง ให้ตั้งตอนนี้</small>
<button id="go">เปิดดูบัดดี้</button>
</section>
<section id="gift" hidden>
<button id="open"><span class="box" aria-hidden="true"><i></i><i></i></span><span id="tap"></span></button>
<div id="inside" hidden>
<p id="hello"></p><div id="buddy"></div><p id="bwish"></p>
<h2>แชตกับคนที่ฉันต้องให้</h2><small>เขาไม่รู้ว่าเป็นคุณ</small>
<div class="chat" id="c1"></div>
<input id="t1" maxlength="200" placeholder="พิมพ์ข้อความ"><button id="s1">ส่ง</button>
<h2>แชตกับคนที่ให้ของขวัญฉัน</h2><small>คุณไม่รู้ว่าเขาเป็นใคร</small>
<div class="chat" id="c2"></div>
<input id="t2" maxlength="200" placeholder="พิมพ์ข้อความ"><button id="s2">ส่ง</button>
<button id="reload">โหลดข้อความใหม่</button>
<textarea id="wish" maxlength="200" placeholder="ของขวัญที่ฉันอยากได้ (บัดดี้ที่จับได้เราจะเห็น)"></textarea>
<button id="save">บันทึกของที่อยากได้</button>
</div>
<button id="mute">ปิดเสียง</button>
<button id="close">ปิด</button>
</section>
<section><h2 id="count">สถานะ</h2><ul id="list"></ul></section>
<section id="abox" hidden><h2>เฉลย: ใครให้ใคร</h2><ul id="answers"></ul></section>
<section id="wbox" hidden><h2>ผู้ได้รับรางวัล</h2><ul id="winners"></ul></section>
</div>
<div id="admin" hidden>
<section id="gate"><h2>ผู้ดูแล</h2>
<input id="key" type="password" placeholder="รหัสผู้ดูแล">
<button id="bLogin">เข้าสู่ระบบ</button>
</section>
<div id="panel" hidden>
<section><h2>ตั้งค่า</h2>
<button id="bLogout">ออกจากระบบ</button>
<textarea id="names" rows="8" placeholder="รายชื่อ 1 คนต่อ 1 บรรทัด (40 คน)"></textarea>
<button id="bNames">บันทึกรายชื่อ (ล้างผลเดิม)</button>
<button id="bDraw">สุ่มจับและเปิดระบบ</button>
<input id="budget" placeholder="งบของขวัญ เช่น 100-200 บาท">
<label>วันและเวลาแลกของขวัญ<input id="date" type="datetime-local"></label>
<button id="bSet">บันทึกงบและวัน</button>
</section>
<section><button id="bTv">เปิดโหมดจอ TV</button></section>
<section><h2>เฉลยบัดดี้</h2>
<button id="bReveal">เปิดเฉลยให้ทุกคนเห็น</button>
<button id="bHide">ปิดเฉลย</button>
<button id="bChat">ล้างข้อความลับทั้งหมด</button>
</section>
<section><h2>สุ่มแจกรางวัล</h2>
<input id="prize" maxlength="60" placeholder="ชื่อรางวัล">
<button id="bPrize">สุ่มผู้โชคดี</button>
<div id="lucky" hidden></div>
<button id="bClear">ล้างผลรางวัล</button>
</section>
<section><h2>จัดการรายชื่อ</h2><ul id="alist"></ul></section>
</div>
</div>
</main><div id="tv" hidden>
<nav><button data-s="home">ต้อนรับ</button><button data-s="lucky">สุ่มรางวัล</button><button data-s="answer">เฉลย</button><button data-s="win">ผู้โชคดี</button><button id="tvExit">ออก</button></nav>
<h2 id="tvTitle"></h2><div id="tvBig"></div><p id="tvSub"></p>
<input id="tvPrize" maxlength="60" placeholder="ชื่อรางวัล" hidden>
<button id="tvGo" hidden></button>
</div>
<button id="music">เปิดเพลง</button>
<div id="toast" role="status"></div><script>
var $=function(i){return document.getElementById(i)};
async function call(path,data){
  var r=await fetch('/api/'+path,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:undefined);
  var j=await r.json().catch(function(){return{error:'เซิร์ฟเวอร์ขัดข้อง ลองใหม่'}});
  if(j.error)throw Error(j.error);
  return j;
}
function el(tag,text){var e=document.createElement(tag);e.textContent=text;return e}
var toastTimer;
function alert(m){var t=$('toast');t.textContent=m;t.classList.add('on');clearTimeout(toastTimer);toastTimer=setTimeout(function(){t.classList.remove('on')},3500)}
document.addEventListener('pointerdown',function(e){
  var b=e.target.closest('button');if(!b||b.id==='open'||b.disabled)return;
  var r=b.getBoundingClientRect(),d=el('span','');d.className='ripple';
  d.style.left=(e.clientX-r.left)+'px';d.style.top=(e.clientY-r.top)+'px';
  b.append(d);setTimeout(function(){d.remove()},600);
});
async function load(){
  var s=await call('state'),old=$('who').value,done=0;
  last=s;
  $('who').replaceChildren(new Option('เลือกชื่อของคุณ',''));
  $('list').replaceChildren();$('alist').replaceChildren();
  s.people.forEach(function(p){
    $('who').add(new Option(p.name,p.id));
    if(p.opened)done++;
    var state=p.opened?'จับแล้ว ':'ยังไม่จับ ';
    var row=el('li','');row.append(el('span',p.name),el('span',p.ready?state:'ลงชื่อแล้ว'));$('list').append(row);
    var li=el('li',''),right=el('span',state);
    if(p.hasPin){var b=el('button','รีเซ็ต PIN');b.onclick=function(){if($('key').value)admin('resetpin',{id:p.id});else alert('ใส่รหัสผู้ดูแลก่อน')};right.append(b)}
    var del=el('button','ลบ');del.onclick=function(){if(!$('key').value)alert('ใส่รหัสผู้ดูแลก่อน');else if(confirm('ลบ '+p.name+' ไหม ผลสุ่มเดิมจะถูกล้าง'))admin('remove',{id:p.id})};right.append(del);
    li.append(el('span',p.name),right);$('alist').append(li);
  });
  $('who').value=old;
  var drawn=s.people.some(function(p){return p.ready});
  $('join').hidden=drawn;
  $('login').hidden=!drawn||!$('gift').hidden;
  $('step').textContent=drawn?'ขั้นที่ 2: เลือกชื่อ ใส่ PIN แล้วเปิดดูบัดดี้':'ขั้นที่ 1: ลงชื่อ แล้วรอผู้ดูแลกดสุ่ม';
  $('count').textContent=drawn?'จับแล้ว '+done+' จาก '+s.people.length+' คน':'ลงชื่อแล้ว '+s.people.length+' คน';
  $('abox').hidden=!s.answers.length;
  $('answers').replaceChildren.apply($('answers'),s.answers.map(function(a){var li=el('li','');li.append(el('span',a.giver),el('span','ให้ '+a.receiver));return li}));
  $('wbox').hidden=!s.winners.length;
  $('winners').replaceChildren.apply($('winners'),s.winners.map(function(w){var li=el('li','');li.append(el('span',w.name),el('span',w.prize));return li}));
  var c=s.settings;
  $('info').textContent=c.budget?'งบของขวัญ '+c.budget:'';
  if(!$('budget').value)$('budget').value=c.budget||'';
  if(!$('date').value)$('date').value=c.date||'';
  when=c.date?new Date(c.date+'+07:00').getTime():0;
  tick();
}
async function run(fn){try{await fn()}catch(e){alert(e.message)}}
function admin(cmd,data){
  run(async function(){var r=await call('admin/'+cmd,Object.assign({key:$('key').value},data));alert(r.message);await load()});
}
function draw(id,list,side){
  var box=$(id);box.replaceChildren();
  list.forEach(function(m){var p=el('p',m.text);if(m.mine===side)p.className='me';box.append(p)});
  if(!list.length)box.append(el('small','ยังไม่มีข้อความ'));
  box.scrollTop=box.scrollHeight;
}
var when=0,taps=0,real='',spin=0,sound=true,audio;
function tick(){
  var box=$('count2'),prev=Array.from(box.querySelectorAll('b'),function(e){return e.textContent});box.replaceChildren();
  if(!when)return;
  var t=Math.floor((when-Date.now())/1000);
  if(t<=0){box.textContent='ถึงเวลาแลกของขวัญแล้ว';return}
  [[t/86400,'วัน'],[t/3600%24,'ชั่วโมง'],[t/60%60,'นาที'],[t%60,'วินาที']].forEach(function(x,i){
    var v=Math.floor(x[0]),n=el('b',v),d=el('div',x[1]);if(prev[i]!==String(v))n.className='flip';d.prepend(n);box.append(d);
  });
}
setInterval(tick,1000);
function beep(f,at,len){
  if(!sound)return;
  try{
    audio=audio||new (window.AudioContext||window.webkitAudioContext)();
    audio.resume();
    var o=audio.createOscillator(),g=audio.createGain(),t=audio.currentTime+at;
    o.type='triangle';o.frequency.value=f;
    g.gain.setValueAtTime(.2,t);g.gain.exponentialRampToValueAtTime(.001,t+len);
    o.connect(g);g.connect(audio.destination);o.start(t);o.stop(t+len);
  }catch(e){}
}
function party(){
  [523,659,784,1047].forEach(function(f,i){beep(f,i*.12,.5)});
  for(var i=0;i<100;i++){
    var b=document.createElement('i');b.className='bit';
    b.style.left=Math.random()*100+'vw';
    b.style.background=['#ffcb52','#d62f4b','#4cc9f0','#80ed99','#ff7ab6'][i%5];
    b.style.setProperty('--x',(Math.random()*160-80)+'px');
    b.style.animationDuration=(2+Math.random()*2)+'s';
    document.body.append(b);
    setTimeout(function(x){x.remove()},4500,b);
  }
}
function me(extra){
  run(async function(){
    var d={id:$('who').value,pin:$('pin').value};
    if(!d.id)throw Error('เลือกชื่อก่อน');
    Object.assign(d,extra);
    var r=await call('me',d);
    $('login').hidden=true;$('gift').hidden=false;
    if(!extra){taps=0;$('open').classList.remove('lift','shake');$('open').removeAttribute('data-n');$('inside').hidden=true;$('open').hidden=false;$('tap').textContent='แตะกล่อง 3 ครั้งเพื่อเปิด'}
    draw('c1',r.toBuddy,1);draw('c2',r.toSanta,0);
    $('hello').textContent=r.name+' คุณต้องให้ของขวัญ';
    clearTimeout(spin);real=r.buddy.name;$('buddy').textContent=real;
    $('bwish').textContent='อยากได้: '+(r.buddy.wish||'ยังไม่ได้บอก');
    $('wish').value=r.wish;
    if(extra&&extra.wish!==undefined)alert('บันทึกแล้ว');
    if(extra&&extra.text){$('t1').value='';$('t2').value=''}
    await load();
  });
}
function lock(){$('panel').hidden=true;$('gate').hidden=false;$('key').value='';$('names').value=''}
$('bLogin').onclick=function(){
  run(async function(){
    if(!$('key').value)throw Error('ใส่รหัสผู้ดูแลก่อน');
    await call('admin/check',{key:$('key').value});
    $('gate').hidden=true;$('panel').hidden=false;
  });
};
$('key').onkeydown=function(e){if(e.key==='Enter')$('bLogin').click()};
$('bLogout').onclick=lock;
function tab(a){
  if(!a)lock();
  $('admin').hidden=!a;$('student').hidden=a;
  $('tAdmin').className=a?'on':'';$('tStudent').className=a?'':'on';
  run(load);
}
$('tAdmin').onclick=function(){tab(true)};
$('tStudent').onclick=function(){tab(false)};
$('bPrize').onclick=function(){
  var btn=this,box=$('lucky'),names=Array.from($('who').options).slice(1).map(function(o){return o.text});
  btn.disabled=true;
  run(async function(){
    var r=await call('admin/prize',{key:$('key').value,prize:$('prize').value});
    box.hidden=false;
    for(var n=0;n<22;n++){
      box.textContent=names[Math.floor(Math.random()*names.length)];beep(500+n*20,0,.06);
      await new Promise(function(ok){setTimeout(ok,50+n*n*.6)});
    }
    box.textContent=r.winner+' ได้ '+r.prize;party();await load();
  }).finally(function(){btn.disabled=false});
};
$('bClear').onclick=function(){if(confirm('ล้างรายชื่อผู้ได้รางวัลทั้งหมดไหม')){$('lucky').hidden=true;admin('clearprize')}};
var order=null,current=null,scene='home',busy=false,last=null;
function paint(){
  if(busy||$('tv').hidden||!last)return;
  var t=$('tvTitle'),b=$('tvBig'),p=$('tvSub');
  $('tvPrize').hidden=scene!=='lucky';
  $('tvGo').hidden=scene!=='lucky'&&scene!=='answer';
  $('tvGo').textContent=scene==='lucky'?'สุ่มผู้โชคดี':(current?'เฉลยคนให้':'คนต่อไป');
  if(scene==='home'){
    t.textContent='จับบัดดี้ปีใหม่ ม.5/6';
    b.textContent=last.people.length+' คน';
    var left=Math.max(0,Math.floor((when-Date.now())/1000));
    p.textContent='เข้าร่วมที่ '+location.host+(when?'\nแลกของขวัญในอีก '+Math.floor(left/86400)+' วัน '+Math.floor(left/3600%24)+' ชั่วโมง '+Math.floor(left/60%60)+' นาที '+(left%60)+' วินาที':'');
  }else if(scene==='win'){
    t.textContent='ผู้โชคดี';b.textContent='';
    p.textContent=last.winners.map(function(w){return w.name+' ได้ '+w.prize}).join('\n')||'ยังไม่มีผู้ได้รางวัล';
  }
}
function show(n){
  if(busy)return;
  scene=n;$('tvTitle').textContent=n==='lucky'?'สุ่มแจกรางวัล':'เฉลยบัดดี้';order=null;current=null;
  $('tvBig').textContent='พร้อมไหม';$('tvSub').textContent='';paint();
}
function spinTo(text){
  var names=last.people.map(function(x){return x.name});busy=true;
  return new Promise(function(done){
    (function step(n){
      if(n>=24){$('tvBig').textContent=text;busy=false;party();return done()}
      $('tvBig').textContent=names[Math.floor(Math.random()*names.length)];beep(500+n*20,0,.06);
      setTimeout(step,50+n*n*.6,n+1);
    })(0);
  });
}
$('bTv').onclick=function(){
  if(!$('key').value)return alert('ใส่รหัสผู้ดูแลก่อน');
  $('tv').hidden=false;show('home');
  var f=document.documentElement.requestFullscreen;if(f)f.call(document.documentElement).catch(function(){});
};
$('tvExit').onclick=function(){$('tv').hidden=true;if(document.fullscreenElement)document.exitFullscreen()};
document.querySelectorAll('#tv [data-s]').forEach(function(x){x.onclick=function(){show(x.dataset.s);run(load)}});
$('tvGo').onclick=function(){
  var btn=this;btn.disabled=true;
  run(async function(){
    if(scene==='lucky'){
      var r=await call('admin/prize',{key:$('key').value,prize:$('tvPrize').value});
      $('tvSub').textContent='';await spinTo(r.winner);$('tvSub').textContent='ได้รับ '+r.prize;await load();
    }else if(current){
      $('tvSub').textContent='';await spinTo(current.giver);$('tvSub').textContent='เป็นคนให้ '+current.receiver;current=null;
    }else{
      if(!order){
        if(!confirm('จะเฉลยบนจอ ทำในวันแลกของขวัญเท่านั้น ต่อไหม'))return;
        // เรียงตามวง: คนที่เพิ่งเฉลยว่าเป็นคนให้ จะเป็นผู้รับคนต่อไป
        var list=(await call('admin/pairs',{key:$('key').value})).pairs,by={},done={};
        list.forEach(function(p){by[p.receiver]=p});order=[];
        list.forEach(function(p){for(var x=p;x&&!done[x.receiver];x=by[x.giver]){done[x.receiver]=1;order.push(x)}});
      }
      current=order.shift()||null;
      $('tvBig').textContent=current?current.receiver:'เฉลยครบแล้ว';
      $('tvSub').textContent=current?'ใครเป็นคนให้ของขวัญคนนี้':'';
    }
    paint();
  }).finally(function(){btn.disabled=false});
};
setInterval(paint,1000);
setInterval(function(){if(!$('tv').hidden&&!busy)run(load)},5000);
$('bReveal').onclick=function(){if(confirm('ทุกคนจะเห็นว่าใครให้ใคร เปิดเฉลยไหม'))admin('reveal',{on:true})};
$('bHide').onclick=function(){admin('reveal',{on:false})};
$('go').onclick=function(){me()};
$('bJoin').onclick=function(){run(async function(){
  var r=await call('join',{name:$('jname').value,pin:$('jpin').value});
  $('jname').value='';$('jpin').value='';alert(r.message);await load();
})};
$('save').onclick=function(){me({wish:$('wish').value})};
$('s1').onclick=function(){if($('t1').value.trim())me({to:'buddy',text:$('t1').value})};
$('s2').onclick=function(){if($('t2').value.trim())me({to:'santa',text:$('t2').value})};
$('reload').onclick=function(){me({})};
$('bChat').onclick=function(){if(confirm('ลบข้อความลับของทุกคนไหม'))admin('clearchat')};
$('open').onclick=function(){
  if(taps>2)return;
  taps++;beep(220+taps*110,0,.2);this.dataset.n=taps;
  if(navigator.vibrate)navigator.vibrate(30*taps);
  var o=$('open');o.classList.remove('shake');void o.offsetWidth;o.classList.add('shake');
  if(taps<3){$('tap').textContent='อีก '+(3-taps)+' ครั้ง';return}
  o.classList.add('lift');$('tap').textContent='เปิดแล้ว';
  var f=document.createElement('div');f.className='flash';document.body.append(f);setTimeout(function(){f.remove()},700);
  setTimeout(function(){if($('gift').hidden)return;o.hidden=true;$('inside').hidden=false;roll(0)},800);
};
function roll(n){
  var b=$('buddy'),list=$('who').options;
  if(n>=22){b.textContent=real;b.classList.add('win');party();return}
  b.classList.remove('win');
  b.textContent=list[1+Math.floor(Math.random()*(list.length-1))].text;
  beep(500+n*20,0,.06);
  spin=setTimeout(roll,50+n*n*.6,n+1);
}
$('mute').onclick=function(){sound=!sound;this.textContent=sound?'ปิดเสียง':'เปิดเสียง'};
$('close').onclick=function(){clearTimeout(spin);$('gift').hidden=true;$('login').hidden=false;$('pin').value='';$('buddy').textContent='';$('wish').value='';$('t1').value='';$('t2').value='';$('c1').replaceChildren();$('c2').replaceChildren()};
$('bNames').onclick=function(){if(confirm('รายชื่อ ผลจับ และ PIN เดิมจะถูกลบทั้งหมด ยืนยันไหม'))admin('names',{names:$('names').value})};
$('bDraw').onclick=function(){if(confirm('สุ่มใหม่จะเปลี่ยนคู่ทุกคน ยืนยันไหม'))admin('draw')};
$('bSet').onclick=function(){admin('settings',{budget:$('budget').value,date:$('date').value})};
// เพลงพื้นหลัง: ใช้ Web Audio เพื่อให้คุมความดัง 25% ได้บน iPhone และวนต่อเนื่อง
var musicOn=true,musicGain,songData=fetch('/song.mp3').then(function(r){return r.arrayBuffer()});
function startMusic(){
  audio=audio||new (window.AudioContext||window.webkitAudioContext)();
  if(musicOn)audio.resume();
  if(musicGain)return;
  musicGain=audio.createGain();musicGain.gain.value=.25;musicGain.connect(audio.destination);
  songData.then(function(d){return new Promise(function(ok,no){audio.decodeAudioData(d,ok,no)})}).then(function(buf){
    var src=audio.createBufferSource();src.buffer=buf;src.loop=true;src.connect(musicGain);src.start();
    $('music').textContent=musicOn?'ปิดเพลง':'เปิดเพลง';
  }).catch(function(){alert('โหลดเพลงไม่ได้')});
}
document.addEventListener('click',function(e){
  if(e.target.id!=='music')return startMusic();
  if(musicGain)musicOn=!musicOn;
  startMusic();
  musicGain.gain.value=musicOn?.25:0;
  e.target.textContent=musicOn?'ปิดเพลง':'เปิดเพลง';
},true);
// ของตกแต่ง: ไฟประดับ ดาวตก ประกายตอนแตะ และการ์ดเลื่อนเข้าตอนปัดถึง
var lights=el('div','');lights.className='lights';
for(var i=0;i<16;i++){var bulb=el('b','');bulb.style.setProperty('--c',['#ffcb52','#ff5d73','#4cc9f0','#80ed99'][i%4]);bulb.style.animationDelay=(i%4)*.35+'s';lights.append(bulb)}
var star=el('div','');star.className='star';document.body.append(lights,star);
document.addEventListener('pointerdown',function(e){
  for(var i=0;i<8;i++){
    var p=el('i',''),a=i*Math.PI/4;p.className='spark';
    p.style.left=e.clientX+'px';p.style.top=e.clientY+'px';
    p.style.setProperty('--x',Math.cos(a)*45+'px');p.style.setProperty('--y',Math.sin(a)*45+'px');
    document.body.append(p);setTimeout(function(x){x.remove()},700,p);
  }
});
if(window.IntersectionObserver){
  var seen=new IntersectionObserver(function(list){list.forEach(function(x){if(x.isIntersecting){x.target.classList.remove('wait');seen.unobserve(x.target)}})});
  document.querySelectorAll('section').forEach(function(x){x.classList.add('wait');seen.observe(x)});
}
run(load);
</script></body></html>`;

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === '/song.mp3') return new Response(song, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400' } });
    if (!path.startsWith('/api/')) return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    try {
      return await api(req, env, path);
    } catch (e) {
      console.error(e);
      return fail('เกิดข้อผิดพลาด ตรวจว่าผูก D1 ชื่อ DB แล้ว', 500);
    }
  }
};
