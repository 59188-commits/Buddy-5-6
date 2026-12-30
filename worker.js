// Buddy ปีใหม่ ม.5/6 : Cloudflare Worker + D1 (binding: DB, secret: ADMIN_KEY)

import song from './song.mp3';
import santaPic from './santa.webp';
import teachers from './teachers.webp';
import teacher1 from './teacher1.webp';
import teacher2 from './teacher2.webp';

const json = (d, s = 200) => Response.json(d, { status: s });
const fail = (m, s = 400) => json({ error: m }, s);

async function hash(text) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

let ready;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, pin TEXT, salt TEXT, fails INTEGER DEFAULT 0, target INTEGER UNIQUE, opened INTEGER DEFAULT 0, wish TEXT DEFAULT \'\')'),
    db.prepare('CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)')
  ]);
  await db.prepare('CREATE TABLE IF NOT EXISTS prizes (id INTEGER PRIMARY KEY, pid INTEGER UNIQUE, name TEXT, prize TEXT)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, giver INTEGER, mine INTEGER, text TEXT)').run();
  try { await db.prepare("ALTER TABLE people ADD COLUMN msg TEXT DEFAULT ''").run(); } catch {}
  ready = true;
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
    ...clearShow(db), db.prepare('DELETE FROM chat'),
    ...ids.map((id, i) => db.prepare('UPDATE people SET target = ? WHERE id = ?').bind(ids[(i + 1) % ids.length], id))
  ]);
  return true;
}

// ---- เวทีเฉลย: จอ TV รีโมต และมือถือทุกเครื่องอ่านสถานะเดียวกันจากแถว 'stage' ----
const SUSPENSE = 5200; // เวลาลุ้น (มิลลิวินาที) ก่อนชื่อจริงถูกส่งออกไป
const AFTER = { drum: 'call', spin: 'prize' };
const SCENES = ['home', 'lucky', 'answer', 'win'];
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const putSetting = (db, k, v) => db.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)').bind(k, v);

function clearShow(db) {
  const now = Date.now();
  return [db.prepare("DELETE FROM settings WHERE k IN ('reveal', 'queue')"),
    putSetting(db, 'stage', JSON.stringify({ phase: 'idle', scene: 'home', v: now, at: now }))];
}

// หมดเวลาลุ้นแล้วเลื่อนไปช่วงถัดไปเอง จอ TV กับมือถือจึงเฉลยพร้อมกัน
function settle(st) {
  if (!st) return { phase: 'idle', scene: 'home', v: 0, at: 0 };
  if (!AFTER[st.phase] || Date.now() - st.at < SUSPENSE) return st;
  return { ...st, phase: AFTER[st.phase], v: st.v + 1, at: st.at + SUSPENSE };
}

// สิ่งที่ทุกคนเห็นได้: ตัดชื่อคนให้และผู้โชคดีออกจนกว่าจะถึงเวลาเฉลย
function view(st) {
  const out = { ...st, age: Date.now() - st.at };
  if (st.phase === 'ask' || st.phase === 'drum') delete out.giver;
  if (st.phase === 'spin') delete out.winner;
  if (AFTER[st.phase]) out.left = SUSPENSE - out.age;
  return out;
}

async function getStage(db) {
  const r = await db.prepare("SELECT v FROM settings WHERE k = 'stage'").first();
  return settle(r && JSON.parse(r.v));
}

async function setStage(db, old, next) {
  const now = Date.now(), st = { ...next, v: Math.max(now, old.v + 2), at: now };
  await putSetting(db, 'stage', JSON.stringify(st)).run();
  return st;
}

// คิวผู้รับ เรียงตามวง: คนที่เพิ่งออกมาให้ จะยืนรอรับเป็นคนต่อไป
async function getQueue(db) {
  const r = await db.prepare("SELECT v FROM settings WHERE k = 'queue'").first();
  if (r) return JSON.parse(r.v);
  const { results } = await db.prepare('SELECT id, target FROM people WHERE target IS NOT NULL ORDER BY id').all();
  const giverOf = new Map(results.map(p => [p.target, p.id])), seen = new Set(), order = [];
  for (const p of results) for (let x = p.id; giverOf.has(x) && !seen.has(x); x = giverOf.get(x)) { seen.add(x); order.push(x); }
  const cut = order.length ? rand(order.length) : 0;
  const q = { order: [...order.slice(cut), ...order.slice(0, cut)], done: [] };
  // จำจุดเริ่มไว้เลย เปิดสองเครื่องพร้อมกันก็ได้คิวเดียวกัน
  if (order.length) await db.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES ('queue', ?)").bind(JSON.stringify(q)).run();
  return q;
}

function hintFor(name, level) {
  const short = name.replace(/\s*\d+$/, '') || name;
  const g = [...new Intl.Segmenter('th', { granularity: 'grapheme' }).segment(short)].map(x => x.segment);
  return ['ชื่อยาว ' + g.length + ' ตัวอักษร', 'ขึ้นต้นด้วย “' + g[0] + '”', 'ลงท้ายด้วย “' + g[g.length - 1] + '”'].slice(0, level).join('  ·  ');
}

// มือถือถือสายรอไว้ ตอบกลับทันทีที่เวทีเปลี่ยน จึงใช้จำนวนคำขอน้อยกว่าการถามซ้ำ ๆ
async function live(db, q) {
  const tv = q.get('tv'), keys = tv === null ? "'stage'" : "'stage', 'c0', 'c1', 'c2', 'c3', 'c4'";
  for (let n = 0; ; n++) {
    const { results } = await db.prepare('SELECT k, v FROM settings WHERE k IN (' + keys + ')').all();
    const row = Object.fromEntries(results.map(r => [r.k, r.v]));
    const st = settle(row.stage && JSON.parse(row.stage));
    const cheers = [0, 1, 2, 3, 4].map(i => Number(row['c' + i]) || 0);
    if (String(st.v) !== q.get('v') || (tv !== null && cheers.join('.') !== tv) || n > 13)
      return json(tv === null ? { stage: view(st) } : { stage: view(st), cheers });
    const step = tv === null ? 1500 : 900;
    await sleep(AFTER[st.phase] ? Math.max(30, Math.min(step, st.at + SUSPENSE - Date.now() + 20)) : step);
  }
}

async function stageAct(db, body) {
  let st = await getStage(db);
  const act = String(body.act || ''), q = await getQueue(db);
  const people = (await db.prepare('SELECT id, name, target FROM people').all()).results;
  const { photo, ...base } = st;
  const go = async next => { st = await setStage(db, st, next); };
  const next = async id => {
    id = q.order.includes(id) ? id : q.order.find(x => !q.done.includes(x));
    await putSetting(db, 'queue', JSON.stringify(q)).run();
    if (id === undefined) return go({ phase: 'end', total: q.order.length });
    await go({
      phase: 'ask', rid: id, receiver: people.find(p => p.id === id).name, giver: people.find(p => p.target === id).name,
      n: q.done.filter(x => x !== id).length + 1, total: q.order.length
    });
  };
  if (act === 'scene') await go({ phase: 'idle', scene: SCENES.includes(body.scene) ? body.scene : 'home' });
  // กดซ้ำหรือกดพร้อมกันสองเครื่อง: รับเฉพาะคำสั่งที่เห็นสถานะล่าสุด
  else if (act && body.v === st.v) {
    if (['next', 'skip', 'restart'].includes(act) && !q.order.length) return fail('ยังไม่ได้สุ่มจับบัดดี้');
    if (act === 'next') await next(Number(body.id));
    else if (act === 'skip' && st.rid) {
      q.order = [...q.order.filter(x => x !== st.rid), st.rid];
      await next();
    } else if (act === 'restart') {
      q.done = [];
      await putSetting(db, 'queue', JSON.stringify(q)).run();
      await go({ phase: 'idle', scene: 'answer' });
    } else if (act === 'drum' && st.phase === 'ask') await go({ ...base, phase: 'drum' });
    else if (act === 'hint' && st.phase === 'ask') {
      const level = Math.min(3, (st.level || 0) + 1);
      await go({ ...base, level, hint: hintFor(st.giver, level) });
    } else if (act === 'call' && (st.phase === 'call' || st.phase === 'prize')) await go({ ...base, again: (st.again || 0) + 1 });
    else if (act === 'photo' && ['call', 'done', 'prize', 'end'].includes(st.phase)) await go({ ...base, photo: true });
    else if (act === 'done' && st.phase === 'call') {
      if (!q.done.includes(st.rid)) q.done.push(st.rid);
      await putSetting(db, 'queue', JSON.stringify(q)).run();
      await go({ ...base, phase: 'done' });
    }
  }
  const names = new Map(people.map(p => [p.id, p.name]));
  return json({ stage: view(st), queue: q.order.map(id => ({ id, name: names.get(id), done: q.done.includes(id) })) });
}

const PAIRS = 'SELECT a.name AS giver, b.name AS receiver FROM people a JOIN people b ON a.target = b.id ORDER BY a.id';

async function api(req, env, path) {
  const db = env.DB;
  await init(db);
  if (path === '/api/live') return live(db, new URL(req.url).searchParams);

  if (path === '/api/state') {
    const [p, s] = await db.batch([
      db.prepare('SELECT id, name, pin IS NOT NULL AS hasPin, opened, target IS NOT NULL AS ready FROM people ORDER BY id'),
      // ห้ามส่ง settings ทั้งหมด: แถว stage มีชื่อคนให้ที่ยังไม่เฉลย
      db.prepare("SELECT k, v FROM settings WHERE k IN ('budget', 'date', 'reveal')")
    ]);
    const w = await db.prepare('SELECT name, prize FROM prizes ORDER BY id DESC').all();
    const settings = Object.fromEntries(s.results.map(r => [r.k, r.v]));
    const answers = settings.reveal === '1' ? (await db.prepare(PAIRS).all()).results : [];
    return json({ answers, winners: w.results, people: p.results, settings });
  }
  if (req.method !== 'POST') return fail('ไม่พบหน้า', 404);
  const body = await req.json().catch(() => ({}));

  if (path === '/api/cheer') {
    // กำลังใจจากมือถือ: 0-3 คืออีโมจิ, 4 คือคนให้กด "กำลังไป"
    const add = [0, 1, 2, 3, 4].map(i => Math.max(0, Math.min(20, Math.floor(Number(body.c?.[i]) || 0))));
    const sql = add.flatMap((n, i) => n ? [db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + ?').bind('c' + i, String(n), n)] : []);
    if (sql.length) await db.batch(sql);
    return json({ ok: true });
  }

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
      ...clearShow(db), db.prepare('DELETE FROM chat'),
      ...names.map((n, i) => db.prepare('INSERT INTO people (id, name) VALUES (?, ?)').bind(i + 1, n))
    ]);
    return json({ message: 'บันทึก ' + names.length + ' คนแล้ว' });
  }
  if (path === '/api/admin/remove') {
    await db.batch([
      db.prepare('DELETE FROM people WHERE id = ?').bind(Number(body.id)),
      db.prepare("UPDATE people SET target = NULL, opened = 0, msg = ''"),
      ...clearShow(db), db.prepare('DELETE FROM chat')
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
    await setStage(db, await getStage(db), { phase: 'spin', winner: w.name, prize });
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
    await setStage(db, await getStage(db), body.on ? { phase: 'all' } : { phase: 'idle', scene: 'home' });
    return json({ message: body.on ? 'เปิดเฉลยแล้ว ทุกคนเห็นได้' : 'ปิดเฉลยแล้ว' });
  }
  if (path === '/api/admin/stage') return stageAct(db, body);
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
#inbox{background:#fdf0c8;border-radius:12px;padding:10px}
#mute{background:var(--ink)}
@media(prefers-reduced-motion:reduce){.shake .box{animation:none}}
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
#login{animation:rise .6s ease both,edge 2s ease-in-out infinite alternate}
@keyframes edge{to{box-shadow:0 0 28px 4px #ffcb52aa}}
@media(prefers-reduced-motion:reduce){.spark,.star{display:none}}
.chat{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto;margin-top:8px}
.chat p{margin:0;padding:6px 12px;border-radius:14px;background:#f0e8d6;align-self:flex-start;max-width:85%;overflow-wrap:anywhere;text-align:left}
.chat p.me{align-self:flex-end;background:#d62f4b;color:#fff}
#gift h2{margin-top:20px}
/* ---- จอ TV: เวทีมีม่าน ---- */
#fx{position:fixed;inset:0;width:100%;height:100%;z-index:9;pointer-events:none}
#tv #fx{z-index:2}#live>:not(#fx){position:relative;z-index:1}#live #fx{z-index:0}
#tv{position:fixed;inset:0;z-index:7;overflow:hidden;color:#fff;text-align:center;background:radial-gradient(ellipse 60% 26% at 50% 100%,#f7c65a55,transparent),radial-gradient(circle at 50% 36%,#3f60c4,#182b66 48%,#0b1638 86%)}
#tv .beam{position:absolute;top:-12vh;left:50%;width:46vh;height:130vh;margin-left:-23vh;transform-origin:50% 0;background:linear-gradient(#ffe9ad66,#ffe9ad00 88%);clip-path:polygon(44% 0,56% 0,100% 100%,0 100%);transform:rotate(24deg);mix-blend-mode:screen;animation:sway 7s ease-in-out infinite alternate}
#tv .beam+.beam{transform:rotate(-24deg);animation-name:sway2}
@keyframes sway{to{transform:rotate(8deg)}}
@keyframes sway2{to{transform:rotate(-8deg)}}
#tv .cur{position:absolute;top:0;bottom:0;width:50.5%;z-index:1;background:linear-gradient(#0000 70%,#0006),repeating-linear-gradient(90deg,#5f0c20 0,#a81d38 1.6vw,#dc3a56 2.6vw,#a81d38 3.7vw,#5f0c20 5.05vw);box-shadow:0 0 50px #000a;transition:transform 1.7s cubic-bezier(.65,0,.2,1)}
#tv .cur.l{left:0;transform-origin:0 0}#tv .cur.r{right:0;transform-origin:100% 0}
#tv:not(.shut) .cur{transform:scaleX(.17)}
#tv .valance{position:absolute;top:0;left:0;right:0;height:11vh;z-index:2;background:radial-gradient(ellipse 50% 100% at 50% 0,#c22a46 0 88%,#ffcb52 89% 97%,transparent 98%) 0 0/12.5vw 100%;filter:drop-shadow(0 8px 10px #0007)}
#tvMain{position:absolute;inset:13vh 11vw 12.5vh;z-index:3;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1.6vh}
#tv.shut #tvMain{inset:13vh 5vw 12.5vh}
#tv.shut .cur{filter:brightness(.62)}
#tvMain>*{max-width:100%}
.t1{font:500 clamp(1.1rem,4.4vh,3.4rem)/1.5 Mitr,sans-serif}
.t2{font-size:clamp(1rem,3.2vh,2.4rem);line-height:1.5}
.dim{opacity:.82}
.name{font:500 9rem/1.4 Mitr,sans-serif;color:#ffcb52;text-shadow:0 .05em 0 #a81d38,0 .12em .3em #0008;white-space:nowrap;width:100%;overflow-wrap:anywhere}
.name.in{animation:land .8s cubic-bezier(.2,1.5,.4,1) .7s both}
@keyframes land{from{transform:translateY(-30vh) scale(.5);opacity:0}}
.name.roll{color:#fff;opacity:.9;animation:tremble .18s linear infinite}
@keyframes tremble{25%{transform:translate(4px,-3px)}75%{transform:translate(-4px,3px)}}
.tag{display:inline-block;background:#ffcb52;color:#1b2550;border-radius:99px;padding:.1em 1em;font:500 clamp(1rem,3vh,2.2rem)/1.6 Mitr,sans-serif}
#tv .box,#live .box{flex:none;animation:bob 2.4s ease-in-out infinite}
#tv .box{zoom:max(.75,100vh/660px);margin:40px auto 8px}
.box u{position:absolute;inset:0;z-index:1;display:grid;place-items:center;font:500 46px/1 Mitr,sans-serif;color:#fff;text-decoration:none;text-shadow:0 3px 0 #6f1024}
.box.quake{animation:quake .5s ease-in-out infinite!important}
@keyframes quake{25%{transform:rotate(-9deg) translateY(-5px)}75%{transform:rotate(9deg) translateY(-5px)}}
.box.lift::before{transform:translate(-18px,-55px) rotate(-28deg)}
.box.lift i{opacity:0;transform:translateY(-60px)}
.hintline{background:#0b1638cc;border-radius:14px;padding:.2em 1.2em}
.walk{min-height:1.6em;color:#9df5b4;font-weight:600}
.pair{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:2vw;width:100%}
.pair .name{font-size:5rem}
#tv .pair .box{animation:handover 1.5s cubic-bezier(.5,0,.3,1) both}
@keyframes handover{from{transform:translateX(-20vw) rotate(-14deg)}60%{transform:translateX(0) translateY(-34px) rotate(8deg)}}
.home{display:grid;grid-template-columns:auto auto;align-items:center;justify-content:center;gap:5vw;text-align:left}
.qr{background:#fffdf8;border-radius:22px;padding:1.6vh;box-shadow:0 0 0 5px #ffcb52,0 16px 40px #0008}
.qr svg{display:block;width:clamp(120px,34vh,420px);height:auto}
.big{font:500 clamp(2.6rem,13vh,9rem)/1.25 Mitr,sans-serif;color:#ffcb52;text-shadow:0 .05em 0 #a81d38}
.clock{display:flex;gap:1vw}
.clock b{display:block;min-width:2em;text-align:center;background:#fffdf8;color:#d62f4b;border-radius:12px;font:500 clamp(1.3rem,5.4vh,3.6rem)/1.5 Mitr,sans-serif}
.clock div{text-align:center;font-size:clamp(.8rem,2.2vh,1.5rem)}
.wall{display:flex;flex-wrap:wrap;gap:.9vh;justify-content:center;max-height:24vh;overflow:hidden;margin-top:1.5vh}
.wall span{border-radius:99px;padding:.1em .9em;font-size:calc(var(--n,1)*clamp(.8rem,2.3vh,1.6rem));background:#ffffff24;border:2px solid #ffffff40}
.wall span.on{background:#ffcb52;color:#1b2550;border-color:#ffcb52;font-weight:600}
.wall span.new{animation:pop .6s cubic-bezier(.2,1.8,.4,1)}
.board{columns:3;column-gap:2vw;width:100%;text-align:left;max-height:62vh}
.board.few{columns:1;width:auto;text-align:center}
.board div{break-inside:avoid;padding:.12em .6em;border-radius:8px;font-size:var(--fs,2rem);line-height:1.45;overflow-wrap:anywhere}
.board div:nth-child(odd){background:#ffffff1a}
.board b{color:#ffcb52}
#tvMeter{position:absolute;left:12vw;right:12vw;bottom:8vh;z-index:4;height:2.6vh;min-height:16px;border-radius:99px;background:#0b1638cc;border:2px solid #ffffff66;overflow:hidden}
#tvMeter i{position:absolute;inset:0;background:linear-gradient(90deg,#4cc9f0,#ffcb52 60%,#ff5d73);transform-origin:0 0;transform:scaleX(0);transition:transform .5s cubic-bezier(.3,1.4,.5,1)}
#tvMeter span{position:absolute;inset:0;display:grid;place-items:center;font:600 clamp(11px,1.8vh,20px)/1 Sarabun,sans-serif;text-shadow:0 1px 3px #000}
#tvShot{position:absolute;inset:0;z-index:6;display:grid;place-items:center;pointer-events:none;font:500 55vh/1 Mitr,sans-serif;text-shadow:0 3vh 0 #a81d38}
#tvShot b{animation:snap 1s ease-out both;font-weight:500}
@keyframes snap{from{transform:scale(1.8);opacity:0}30%{opacity:1;transform:scale(1)}85%{opacity:1}to{opacity:0}}
#tvShot.white{background:#fff;animation:fade 1s .12s ease-out both}
@keyframes fade{to{opacity:0}}
.bar{display:flex;flex-wrap:wrap;gap:6px;justify-content:center;align-items:center}
.bar button,.bar input{width:auto;margin:0;font-size:15px;padding:8px 14px}
.bar button{background:#ffffff26;box-shadow:none}
.bar button.main{background:#ffcb52;color:#1b2550;font-size:17px;padding:10px 22px}
.bar button.on{outline:2px solid #ffcb52}
#tvBar{position:absolute;left:0;right:0;bottom:0;z-index:8;padding:12px;background:#0b1638f2;display:grid;gap:8px;transition:transform .35s,visibility .35s}
#tv.quiet{cursor:none}
#tv.quiet #tvBar{transform:translateY(100%);visibility:hidden}
body.tvon #music{display:none}
body.tvon{overflow:hidden}
body.tvon::after,body.tvon .star{display:none}
#tvPick{position:absolute;inset:0;z-index:7;background:#0b1638f5;padding:4vh 5vw 150px;overflow:auto}
#tvPick .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px;margin-top:2vh}
#tvPick .grid button{margin:0;background:#ffffff1f;box-shadow:none;overflow-wrap:anywhere}
#tvPick .grid button.did{background:#2c7a4b}
@media(max-width:700px){.home{grid-template-columns:1fr;text-align:center;gap:2vh;justify-items:center}.qr svg{width:22vh}.board{columns:1;overflow:auto}.pair{grid-template-columns:1fr}#tvMain,#tv.shut #tvMain{inset:11vh 6vw 16vh}#tv:not(.shut) .cur{transform:scaleX(.06)}.clock{justify-content:center}}
/* ---- รีโมตในหน้าผู้ดูแล ---- */
#remote .bar{margin-top:10px}
#remote .bar button{background:var(--ink)}
#remote .bar button.main{background:var(--gold);width:100%;font-size:19px;padding:16px}
#remote .bar input{width:100%}
#rcNow{background:#fdf0c8;border-radius:12px;padding:10px 14px;margin:6px 0 0;font-weight:600;white-space:pre-line}
/* ---- มือถือตอนเฉลย ---- */
#live{position:fixed;inset:0;z-index:7;overflow:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:64px 20px 28px;text-align:center;color:#fff;background:radial-gradient(circle at 50% 38%,var(--a,#3552a8),var(--b,#101f4a) 75%);transition:background .5s}
#live::before{content:"";position:fixed;inset:-60vmax;z-index:-1;opacity:0;background:repeating-conic-gradient(#fff3 0 12deg,transparent 12deg 24deg)}
#live.hot::before{opacity:1;animation:rays 16s linear infinite}
@keyframes rays{to{transform:rotate(1turn)}}
#live.alarm{animation:alarm 1.1s ease-in-out infinite alternate}
@keyframes alarm{to{box-shadow:inset 0 0 90px 24px #ffcb52}}
#live.beat #lvBig{animation:beat 1s ease-in-out infinite}
@keyframes beat{15%,45%{transform:scale(1.09)}30%{transform:scale(1)}}
#lvTop{font-weight:600;font-size:1.1rem;margin:0}
#lvBig{font:500 2.6rem/1.45 Mitr,sans-serif;color:#ffcb52;text-shadow:0 3px 0 #0005;overflow-wrap:anywhere;max-width:100%}
#lvSub{margin:0;font-size:1.15rem;white-space:pre-line}
#live .box{margin:44px auto 10px;transition:margin .4s}#live .box.lift{margin-top:96px}
#live>#lvX{position:absolute;top:22px;right:14px;width:auto;margin:0;padding:6px 16px;background:#0004;box-shadow:none}
#lvGo{max-width:340px;background:#ffcb52;color:#1b2550;font-size:1.3rem;box-shadow:0 5px 0 #b57a10}
#lvReact{display:flex;gap:10px;margin-top:8px}
#lvReact button{width:66px;height:66px;margin:0;padding:0;font-size:32px;line-height:1;border-radius:50%;background:#ffffff2e;box-shadow:none}
#lvWho{width:100%;max-width:340px}
#lvWho small{color:#fff}
@media(prefers-reduced-motion:reduce){#tv *,#live,#live *{animation:none!important}}
/* ---- ครูซานต้า ---- */
.santa{display:block;position:relative;margin:0 0 20px;border:4px solid var(--gold);border-radius:22px;overflow:hidden;cursor:pointer;animation:float 4s ease-in-out infinite,halo 2s ease-in-out infinite alternate}
.santa img{display:block;width:100%;animation:drift 9s ease-in-out infinite alternate}
.santa::after{content:"";position:absolute;inset:0;background:linear-gradient(110deg,#0000 40%,#fff5 50%,#0000 60%) 0 0/300% 100%;animation:shine 4s linear infinite}
.home .santa{width:min(34vw,62vh);margin:0}
.home:has(.santa){grid-template-columns:auto auto auto;gap:3vw}
@keyframes float{50%{translate:0 -8px}}
@keyframes drift{to{transform:scale(1.07)}}
.sleigh{position:fixed;top:5%;left:0;z-index:8;pointer-events:none;display:flex;align-items:flex-end;white-space:nowrap;font-size:34px;animation:fly 16s linear infinite}
.sleigh img{height:64px;margin-left:4px}
.sleigh span{animation:float .7s ease-in-out infinite}
@keyframes fly{from{transform:translate(100vw,30px)}30%{transform:translate(45vw,-6px)}60%,to{transform:translate(-320px,24px)}}
/* ครูซานต้าตัดพื้นหลัง: เลื่อนเข้าออกเอง และใช้นิ้วลากย้ายได้ */
.bud{position:fixed;bottom:0;height:130px;z-index:8;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;filter:drop-shadow(0 0 6px #ffcb52);animation:slideL 6s ease-in-out infinite}
.bud.l{left:0}.bud.r{right:0;animation-name:slideR}
#tv .bud{position:absolute;height:24vh;bottom:var(--bar,0px);z-index:4;transition:bottom .35s}
@keyframes slideL{0%,100%{transform:translateX(-45%) rotate(-4deg)}50%{transform:translateX(0) rotate(3deg)}}
@keyframes slideR{0%,100%{transform:translateX(45%) rotate(4deg)}50%{transform:translateX(0) rotate(-3deg)}}
body.tvon>.bud,body.tvon .sleigh{display:none}
main{padding-bottom:160px}
/* จอ TV: เนื้อหาหลบแถบปุ่ม */
#tv #tvMain{bottom:max(12.5vh,calc(var(--bar,0px) + 1vh));justify-content:safe center;overflow:hidden auto}
#tv #tvMeter{bottom:calc(var(--bar,0px) + 2vh)}
@media(max-height:600px){
#tvBar{padding:6px;gap:5px}
#tvBar .bar{flex-wrap:nowrap;overflow-x:auto;justify-content:safe center}
#tvBar .bar button{flex:none;font-size:13px;padding:5px 10px}
#tv #tvMain{top:12vh;gap:1vh}
#tv #tvMain .box{zoom:.55;margin:40px auto 4px}
}
@media(prefers-reduced-motion:reduce){.sleigh{display:none}.santa,.santa *,.santa::after,.bud{animation:none!important}}
</style></head><body><main>
<div class="tabs"><button id="tStudent" class="on">หน้าเพื่อน</button><button id="tAdmin">ผู้ดูแล</button></div>
<div class="box" aria-hidden="true"><i></i><i></i></div>
<h1>จับบัดดี้ปีใหม่ ม.5/6</h1>
<p id="info"></p>
<div class="santa"><img src="/santa.webp" alt="ครูซานต้าบนรถเลื่อนกวางเรนเดียร์"></div>
<div id="count2"></div>
<div id="student">
<canvas id="gifts" role="img" aria-label="กองของขวัญปีใหม่ แตะเพื่อโปรยกระดาษสี" style="display:block;width:100%;aspect-ratio:800/520;border-radius:24px;box-shadow:0 12px 34px #0007;margin:8px 0 16px;touch-action:manipulation"></canvas>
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
<section id="remote"><h2>จอ TV หน้าห้อง</h2>
<button id="bTv">เปิดโหมดจอ TV บนเครื่องนี้</button>
<small>เปิดจอบนคอมหนึ่งเครื่อง แล้วใช้มือถือผู้ดูแลเป็นรีโมตคุมจากปุ่มด้านล่างได้</small>
<p id="rcNow"></p><div class="bar" id="rcDo"></div><div class="bar" id="rcNav"></div>
</section>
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
</main><canvas id="fx" aria-hidden="true"></canvas>
<div id="live" hidden>
<button id="lvX">ปิด</button>
<p id="lvTop"></p><div class="box" id="lvBox" aria-hidden="true"><i></i><i></i><u></u></div>
<div id="lvBig" role="status"></div><p id="lvSub"></p>
<button id="lvGo" hidden>กำลังไป</button>
<div id="lvReact"><button aria-label="ปรบมือ">👏</button><button aria-label="ส่งหัวใจ">❤️</button><button aria-label="ฉลอง">🎉</button><button aria-label="หัวเราะ">😂</button></div>
<label id="lvWho"><small>เลือกชื่อของคุณ แล้วจอนี้จะเรียกตอนถึงคิว</small><select id="lvName"></select></label>
</div>
<div id="tv" hidden><canvas id="tvGifts" aria-hidden="true" style="position:absolute;inset:0;width:100%;height:100%;z-index:0;pointer-events:none"></canvas>
<div class="beam"></div><div class="beam"></div><div class="cur l"></div><div class="cur r"></div><div class="valance"></div>
<div id="tvMain"></div><img class="bud l" src="/teacher1.webp" alt="ครูซานต้า" draggable="false"><img class="bud r" src="/teacher2.webp" alt="ครูซานต้า" draggable="false">
<div id="tvMeter" hidden><i></i><span></span></div>
<div id="tvShot" hidden></div>
<div id="tvPick" hidden></div>
<div id="tvBar"><div class="bar" id="tvDo"></div><div class="bar" id="tvNav"></div></div>
</div>
<button id="music">เปิดเพลง</button>
<div class="sleigh" aria-hidden="true"><span>🦌</span><span>🦌</span><span>🛷</span><img src="/teachers.webp" alt=""></div>
<img class="bud l" src="/teacher1.webp" alt="ครูซานต้า" draggable="false"><img class="bud r" src="/teacher2.webp" alt="ครูซานต้า" draggable="false">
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
  pop(110,innerWidth/2,innerHeight*.6);
}
function me(extra){
  run(async function(){
    var d={id:$('who').value,pin:$('pin').value};
    if(!d.id)throw Error('เลือกชื่อก่อน');
    Object.assign(d,extra);
    var r=await call('me',d);
    $('login').hidden=true;$('gift').hidden=false;iAm(r.name);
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
    $('gate').hidden=true;$('panel').hidden=false;$('live').hidden=true;hostFx(document.body);dry();
    await act('');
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
// ---- เอฟเฟกต์บนผืนผ้าใบเดียว ใช้ทั้งจอ TV และมือถือ ----
var calm=matchMedia('(prefers-reduced-motion:reduce)').matches,bits=[],raining=[],drawing=false;
var HUES=['#ffcb52','#ff5d73','#4cc9f0','#80ed99','#ff9ad0','#ffffff'];
var REACT=['👏','❤️','🎉','😂'];
function pickOne(a){return a[Math.floor(Math.random()*a.length)]}
function bit(kind,x,y,o){
  if(calm||bits.length>700)return;
  var up=kind==='heart'||kind==='balloon'||kind==='emoji',W=innerWidth,H=innerHeight,k=Math.max(1,Math.min(W,H)/520);
  var b={kind:kind,x:x===undefined?Math.random()*W:x,y:y===undefined?(up?H+40:-40):y,k:k,
    vx:(Math.random()-.5)*60*k,vy:(up?-1:1)*(90+Math.random()*130)*k,g:0,a:Math.random()*6,va:(Math.random()-.5)*(up?.6:5),
    s:(kind==='confetti'||kind==='snow'?5+Math.random()*5:13+Math.random()*12)*k,c:pickOne(HUES),life:9,t:0,w:Math.random()*6};
  if(up)b.a=0;
  bits.push(Object.assign(b,o));
  if(!drawing){drawing=true;clockAt=performance.now();requestAnimationFrame(frame)}
}
var clockAt=0;
function frame(now){
  var c=$('fx'),g=c.getContext('2d'),W=innerWidth,H=innerHeight,r=Math.min(devicePixelRatio||1,1.5),dt=Math.min(.05,(now-clockAt)/1000);clockAt=now;
  if(c.width!==Math.round(W*r)||c.height!==Math.round(H*r)){c.width=Math.round(W*r);c.height=Math.round(H*r)}
  g.setTransform(r,0,0,r,0,0);g.clearRect(0,0,W,H);
  bits=bits.filter(function(b){
    b.t+=dt;b.vy+=b.g*dt;b.x+=(b.vx+Math.sin(b.t*2+b.w)*24*b.k)*dt;b.y+=b.vy*dt;b.a+=b.va*dt;
    if(b.kind==='rocket'){
      if(b.t<b.life){bit('ember',b.x,b.y,{vx:0,vy:40,life:.4,s:2.5*b.k,c:'#ffe9ad'})}
      else{for(var i=0;i<46;i++){var a=i/46*6.283,v=(150+Math.random()*190)*b.k;bit('ember',b.x,b.y,{vx:Math.cos(a)*v,vy:Math.sin(a)*v,g:190*b.k,life:1.1+Math.random()*.6,s:3.4*b.k,c:Math.random()<.3?'#fff':b.c})}return false}
    }
    if(b.t>b.life||b.y>H+80||b.y<-160)return false;
    g.save();g.translate(b.x,b.y);g.rotate(b.a);g.globalAlpha=Math.min(1,(b.life-b.t)*1.6);shape(g,b);g.restore();return true;
  });
  if(bits.length||raining.length)requestAnimationFrame(frame);else{drawing=false;g.clearRect(0,0,W,H)}
}
function shape(g,b){
  var s=b.s;g.fillStyle=b.c;g.beginPath();
  if(b.kind==='confetti'){g.scale(1,Math.cos(b.t*7+b.w));g.fillRect(-s/2,-s,s,s*2)}
  else if(b.kind==='snow'){g.fillStyle='#fff';g.arc(0,0,s*.6,0,7);g.fill()}
  else if(b.kind==='heart'){g.moveTo(0,s*.8);g.bezierCurveTo(-s*1.6,-s*.3,-s*.7,-s*1.3,0,-s*.45);g.bezierCurveTo(s*.7,-s*1.3,s*1.6,-s*.3,0,s*.8);g.fill()}
  else if(b.kind==='star'){for(var i=0;i<10;i++){var r=i%2?s*.45:s,a=i*Math.PI/5;g.lineTo(Math.sin(a)*r,-Math.cos(a)*r)}g.closePath();g.fillStyle='#ffcb52';g.fill()}
  else if(b.kind==='gift'){g.fillRect(-s,-s*.7,s*2,s*1.6);g.fillStyle=b.c==='#ffcb52'?'#d62f4b':'#ffcb52';g.fillRect(-s*.2,-s*.7,s*.4,s*1.6);g.fillRect(-s*1.1,-s*.8,s*2.2,s*.35);g.beginPath();g.ellipse(-s*.4,-s*1.1,s*.42,s*.24,.5,0,7);g.ellipse(s*.4,-s*1.1,s*.42,s*.24,-.5,0,7);g.fill()}
  else if(b.kind==='balloon'){g.ellipse(0,0,s*1.1,s*1.4,0,0,7);g.fill();g.fillStyle='#fff7';g.beginPath();g.ellipse(-s*.4,-s*.5,s*.18,s*.36,.5,0,7);g.fill();g.strokeStyle='#fff9';g.lineWidth=1.5;g.beginPath();g.moveTo(0,s*1.4);g.quadraticCurveTo(s*.5,s*2.2,0,s*3);g.stroke()}
  else if(b.kind==='emoji'){g.font=s*2.2+'px sans-serif';g.textAlign='center';g.fillStyle='#fff';g.fillText(b.c,0,0)}
  else{g.arc(0,0,s,0,7);g.fill()}
}
function one(kind){
  if(kind!=='firework')return bit(kind);
  var life=.7+Math.random()*.5;bit('rocket',innerWidth*(.12+Math.random()*.76),innerHeight,{vx:0,vy:-innerHeight*(.5+Math.random()*.25)/life,life:life,s:3.5*Math.max(1,innerHeight/620)});
}
function rain(kind,n,ms){
  if(calm)return;
  var i=0,t=setInterval(function(){one(kind);if(++i>=n){clearInterval(t);raining=raining.filter(function(x){return x!==t})}},ms/n);raining.push(t);
}
function dry(){raining.forEach(clearInterval);raining=[];bits.forEach(function(b){if(b.kind!=='emoji')b.life=Math.min(b.life,b.t+.6)})}
// ให้ของที่โปรยอยู่หลังตัวอักษร ไม่บังชื่อ
function hostFx(h){if($('fx').parentNode!==h)h.prepend($('fx'))}
function pop(n,x,y){for(var i=0;i<n;i++)bit(i%6?'confetti':'star',x,y,{vx:(Math.random()-.5)*innerWidth*1.1,vy:-innerHeight*(.35+Math.random()*.75),g:innerHeight*.95,life:4,s:(5+Math.random()*7)*Math.max(1,Math.min(innerWidth,innerHeight)/520)})}
// ---- เสียง ----
function noise(at,len,freq,vol,q){
  if(!sound)return;
  try{
    audio=audio||new (window.AudioContext||window.webkitAudioContext)();
    var n=Math.floor(audio.sampleRate*len),b=audio.createBuffer(1,n,audio.sampleRate),d=b.getChannelData(0);
    for(var i=0;i<n;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/n,2);
    var s=audio.createBufferSource(),f=audio.createBiquadFilter(),g=audio.createGain();
    s.buffer=b;f.type=q||'bandpass';f.frequency.value=freq;g.gain.value=vol;
    s.connect(f);f.connect(g);g.connect(audio.destination);s.start(audio.currentTime+at);
  }catch(e){}
}
function crash(){noise(0,1.8,5000,.5,'highpass');noise(0,.35,120,1.2,'lowpass');[523,659,784,1047,1319].forEach(function(f,i){beep(f,i*.09,.9)})}
function chime(){[784,988,1175].forEach(function(f,i){beep(f,i*.16,.7)})}
function clap(){for(var i=0;i<7;i++)noise(i*.05+Math.random()*.04,.09,1300+Math.random()*900,.5)}
function duck(v){if(musicGain)musicGain.gain.setTargetAtTime(musicOn?v:0,audio.currentTime,.15)}
var voiceOn=true;
function say(text){
  var s=window.speechSynthesis;if(!voiceOn||!s)return;
  var th=s.getVoices().find(function(v){return /^th/i.test(v.lang)});if(!th)return;
  s.cancel();var u=new SpeechSynthesisUtterance(text);u.voice=th;u.lang=th.lang;u.rate=.92;
  u.onstart=function(){duck(.05)};u.onend=u.onerror=function(){duck(.25)};
  setTimeout(function(){s.speak(u)},900);
}
if(window.speechSynthesis)speechSynthesis.getVoices();
function buzz(p){if(navigator.vibrate)try{navigator.vibrate(p)}catch(e){}}
var awake=null;
function stayAwake(){if(navigator.wakeLock&&!awake&&!document.hidden)navigator.wakeLock.request('screen').then(function(w){awake=w;w.onrelease=function(){awake=null}}).catch(function(){})}
// ---- QR ของหน้าเว็บนี้ (แบบไบต์ รุ่น 1-5 ระดับ L) ----
function qr(text){
  var data=new TextEncoder().encode(text),v=[17,32,53,78,106].findIndex(function(n){return data.length<=n})+1;if(!v)return null;
  var cap=[19,34,55,80,108][v-1],ec=[7,10,15,20,26][v-1],size=17+4*v,bin='0100'+data.length.toString(2).padStart(8,'0');
  data.forEach(function(b){bin+=b.toString(2).padStart(8,'0')});bin+='0000';while(bin.length%8)bin+='0';
  var w=bin.match(/.{8}/g).map(function(x){return parseInt(x,2)}).slice(0,cap);for(var p=0;w.length<cap;p++)w.push(p%2?17:236);
  var ex=[1],lg=[],i,j,x,y;for(i=1;i<256;i++){x=ex[i-1]*2;ex[i]=x>255?x^285:x}for(i=0;i<255;i++)lg[ex[i]]=i;
  function mul(a,b){return a&&b?ex[(lg[a]+lg[b])%255]:0}
  var gen=[1];for(i=0;i<ec;i++){var ng=gen.concat(0);for(j=0;j<gen.length;j++)ng[j+1]^=mul(gen[j],ex[i]);gen=ng}
  var rem=w.concat(Array(ec).fill(0));for(i=0;i<cap;i++){var f=rem[i];if(f)for(j=0;j<gen.length;j++)rem[i+j]^=mul(gen[j],f)}
  var all=w.concat(rem.slice(cap)),m=[],fix=[];for(y=0;y<size;y++){m.push(Array(size).fill(0));fix.push(Array(size).fill(0))}
  function put(x,y,d){if(x>=0&&y>=0&&x<size&&y<size){m[y][x]=d?1:0;fix[y][x]=1}}
  for(i=0;i<size;i++){put(6,i,i%2===0);put(i,6,i%2===0)}
  [[3,3],[size-4,3],[3,size-4]].forEach(function(c){for(var dy=-4;dy<5;dy++)for(var dx=-4;dx<5;dx++){var r=Math.max(Math.abs(dx),Math.abs(dy));put(c[0]+dx,c[1]+dy,r!==2&&r!==4)}});
  if(v>1){var a=4*v+10;for(y=-2;y<3;y++)for(x=-2;x<3;x++)put(a+x,a+y,Math.max(Math.abs(x),Math.abs(y))!==1)}
  var F=0x77c4;function fb(i){return F>>i&1}
  for(i=0;i<6;i++)put(8,i,fb(i));put(8,7,fb(6));put(8,8,fb(7));put(7,8,fb(8));for(i=9;i<15;i++)put(14-i,8,fb(i));
  for(i=0;i<8;i++)put(size-1-i,8,fb(i));for(i=8;i<15;i++)put(8,size-15+i,fb(i));put(8,size-8,1);
  var k=0;for(var right=size-1;right>0;right-=2){if(right===6)right=5;for(i=0;i<size;i++)for(j=0;j<2;j++){x=right-j;y=((right+1)&2)===0?size-1-i:i;if(!fix[y][x]){var d=k<all.length*8?all[k>>3]>>(7-(k&7))&1:0;m[y][x]=d^((x+y)%2===0?1:0);k++}}}
  var path='';m.forEach(function(r,y){r.forEach(function(d,x){if(d)path+='M'+x+' '+y+'h1v1h-1z'})});
  var NS='http://www.w3.org/2000/svg',svg=document.createElementNS(NS,'svg'),e=document.createElementNS(NS,'path');
  svg.setAttribute('viewBox','-2 -2 '+(size+4)+' '+(size+4));svg.setAttribute('shape-rendering','crispEdges');svg.setAttribute('role','img');svg.setAttribute('aria-label','QR ไปที่ '+text);e.setAttribute('d',path);e.setAttribute('fill','#101f4a');svg.append(e);return svg;
}
// ---- รับสถานะเวทีสด ๆ ----
var stage={v:0,phase:'idle',scene:'home'},queue=[],cheers=null,power=0,last=null,line=null;
var myName='';try{myName=localStorage.getItem('me')||''}catch(e){}
function iAm(n){if(n!==myName&&!$('pin').value)real='';myName=n;try{localStorage.setItem('me',n)}catch(e){}}
function tvOn(){return !$('tv').hidden}
function nap(ms){return new Promise(function(ok){setTimeout(ok,ms)})}
function relisten(){if(line)line.abort()}
async function listen(){
  for(;;){
    if(document.hidden){await nap(700);continue}
    var c=line=new AbortController();
    try{
      var r=await fetch('/api/live?v='+stage.v+(tvOn()?'&tv='+(cheers?cheers.join('.'):'x'):''),{signal:c.signal,cache:'no-store'}),j=await r.json();
      if(!j.stage)throw Error();
      if(j.cheers&&tvOn())cheer(j.cheers);
      if(!take(j.stage)&&j.stage.v!==stage.v)await nap(600);
    }catch(e){await nap(c.signal.aborted?50:4000)}
  }
}
document.addEventListener('visibilitychange',function(){if(!document.hidden){relisten();if(tvOn())stayAwake()}});
function take(s,q){
  if(q)queue=q;
  if(s.v===stage.v||(s.v&&s.v<stage.v))return false;
  var old=stage;stage=s;
  if(!q&&!$('panel').hidden)act('').catch(function(){});
  controls();
  if(tvOn())tvScene(old);else phone(old);
  return true;
}
async function act(name,more){
  var r=await call('admin/stage',Object.assign({key:$('key').value,act:name,v:stage.v},more));
  if(!take(r.stage,r.queue)){queue=r.queue;controls()}
}
// ---- ปุ่มคุมเวที: ชุดเดียวกันบนจอ TV และในรีโมต ----
function moves(){
  var p=stage.phase,left=queue.filter(function(x){return !x.done}).length,did=queue.length-left;
  if(p==='ask')return[['เปิดม่านเฉลยคนให้','drum'],['คำใบ้ (H)','hint'],['ข้ามไปก่อน (S)','skip']];
  if(p==='call')return[['มอบของขวัญแล้ว','done'],['เรียกอีกครั้ง (R)','call'],['ถ่ายรูป 3 2 1 (P)','photo'],['ยังไม่มา ข้ามก่อน (S)','skip']];
  if(p==='done')return[[left?'คู่ต่อไป':'จบการเฉลย','next'],['ถ่ายรูป 3 2 1 (P)','photo']];
  if(p==='prize')return[['สุ่มรางวัลต่อไป','scene',{scene:'lucky'}],['เรียกอีกครั้ง (R)','call'],['ถ่ายรูป 3 2 1 (P)','photo']];
  if(p==='end')return[['เปิดเฉลยบนมือถือทุกคน','reveal'],['ถ่ายรูป 3 2 1 (P)','photo']];
  if(p==='all')return[['กลับหน้าต้อนรับ','scene',{scene:'home'}]];
  if(p==='idle'&&stage.scene==='lucky')return[['สุ่มผู้โชคดี','prize']];
  if(p==='idle'&&stage.scene==='answer')return[[did?(left?'เฉลยต่อ เหลือ '+left+' คู่':'จบการเฉลย'):'เริ่มเฉลยคู่แรก','next']].concat(did?[['เริ่มใหม่ทั้งหมด','restart']]:[]);
  return [];
}
var acting=false;
function doMove(m,prize){
  if(acting)return;acting=true;
  document.querySelectorAll('.bar button').forEach(function(b){b.disabled=true});
  run(async function(){
    if(!$('key').value)throw Error('ใส่รหัสผู้ดูแลก่อน');
    $('tvPick').hidden=true;
    if(m[1]==='prize'){await call('admin/prize',{key:$('key').value,prize:prize});await act('')}
    else if(m[1]==='reveal'){await call('admin/reveal',{key:$('key').value,on:true});await load();await act('')}
    else await act(m[1],m[2]);
  }).finally(function(){acting=false;document.querySelectorAll('.bar button').forEach(function(b){b.disabled=false})});
}
function controls(){
  [['tvDo',tvOn()],['rcDo',!$('panel').hidden]].forEach(function(x){
    var box=$(x[0]);if(!x[1])return;
    var typed=box.querySelector('input'),keep=typed?typed.value:'',list=moves();box.replaceChildren();
    list.forEach(function(m,i){
      var b=el('button',x[0]==='rcDo'?m[0].replace(/ \([A-Z]\)$/,''):m[0]),inp=null;
      if(m[1]==='prize'){inp=el('input','');inp.maxLength=60;inp.placeholder='ชื่อรางวัล';inp.value=keep;inp.setAttribute('aria-label','ชื่อรางวัล');inp.onkeydown=function(e){if(e.key==='Enter')b.click()};box.append(inp)}
      if(!i)b.className='main';b.onclick=function(){doMove(m,inp&&inp.value)};box.append(b);
    });
  });
  document.querySelectorAll('[data-scene]').forEach(function(b){b.classList.toggle('on',stage.phase==='idle'&&stage.scene===b.dataset.scene)});
  var s=stage,t={ask:'ของขวัญของ '+s.receiver+'\nรอเปิดม่าน',drum:'กำลังลุ้น…',spin:'กำลังสุ่ม…',call:s.giver+' มอบให้ '+s.receiver,done:'มอบแล้ว: '+s.receiver,prize:s.winner+' ได้ '+s.prize,end:'เฉลยครบทุกคู่แล้ว',all:'เปิดเฉลยบนมือถือทุกคนแล้ว'}[s.phase]||{home:'หน้าต้อนรับ',lucky:'สุ่มแจกรางวัล',answer:'พร้อมเฉลย',win:'รายชื่อผู้โชคดี'}[s.scene];
  $('rcNow').textContent='บนจอตอนนี้: '+t;
}
function sceneButtons(box){
  [['home','ต้อนรับ'],['lucky','สุ่มรางวัล'],['answer','เฉลย'],['win','ผู้โชคดี']].forEach(function(x){
    var b=el('button',x[1]);b.dataset.scene=x[0];b.onclick=function(){doMove(['','scene',{scene:x[0]}])};box.append(b);
  });
}
// ---- ฉากบนจอ TV ----
var rolling=0,homeSeen=null,shotTimer=0;
function div(cls,text){var e=el('div',text||'');e.className=cls;return e}
function giftBox(mark){var b=div('box');b.append(el('i',''),el('i',''),el('u',mark||''));return b}
function fit(e,vh){
  var s=innerHeight*vh/100,min=s*.42;e.style.whiteSpace='nowrap';e.style.fontSize=s+'px';
  while(e.scrollWidth>e.clientWidth+1&&s>min){s*=.94;e.style.fontSize=s+'px'}
  if(e.scrollWidth>e.clientWidth+1)e.style.whiteSpace='normal';
}
function put(list){$('tvMain').replaceChildren.apply($('tvMain'),list)}
function tvScene(old){
  var s=stage,p=s.phase,k=p==='idle'?s.scene:p,fresh=!old||old.phase!==p||old.rid!==s.rid||old.again!==s.again||p==='idle'||p==='all';
  if(s.photo&&old&&old.v)return shoot();
  if(!fresh&&p!=='ask')return;
  clearInterval(rolling);dry();
  $('tv').classList.toggle('shut',k==='ask'||k==='drum'||k==='answer'||k==='spin');
  $('tvMeter').hidden=!(k==='call'||k==='done'||k==='prize'||k==='end'||k==='all');
  if(k==='ask'||k==='spin'||k==='all')power=0;meter();
  if(k==='home'){homeSeen=null;home()}
  else if(k==='lucky'){
    put([div('tag','สุ่มแจกรางวัล'),giftBox('?'),div('t1','ใครจะเป็นผู้โชคดี'),div('t2 dim','พิมพ์ชื่อรางวัลด้านล่าง แล้วกดสุ่ม')]);
  }else if(k==='answer'){
    var left=queue.filter(function(x){return !x.done}).length;
    put([div('tag','เฉลยบัดดี้'),giftBox('?'),div('t1','ใครเป็นคนให้ของขวัญใคร'),div('t2 dim',queue.length?(left?'เหลืออีก '+left+' จาก '+queue.length+' คู่':'เฉลยครบทุกคู่แล้ว'):'')]);
  }else if(k==='win')winners();
  else if(k==='ask'){
    var n=div('name'+(fresh?' in':''),s.receiver);
    put([div('tag','คู่ที่ '+s.n+' จาก '+s.total),div('t1','ของขวัญชิ้นนี้เป็นของ'),n,giftBox('?'),s.hint?div('t2 hintline','คำใบ้คนให้: '+s.hint):div('t2 dim','ใครกันนะ เป็นคนให้')]);fit(n,17);
    if(fresh){chime();say('ของขวัญชิ้นต่อไป เป็นของ '+s.receiver+' เชิญออกมาหน้าห้อง')}else beep(880,0,.4);
  }else if(k==='drum'||k==='spin'){
    var r=div('name roll',''),g=giftBox('?'),names=(last?last.people:[]).map(function(x){return x.name}),i=0,t0=Date.now();g.classList.add('quake');
    put([div('t1',k==='drum'?'คนที่ให้ของขวัญ '+s.receiver+' คือ':'ผู้โชคดีที่ได้รับ '+s.prize+' คือ'),r,g]);duck(.06);
    rolling=setInterval(function(){
      var q=Math.min(1,(Date.now()-t0)/5000);noise(0,.09,170,.35+q*.6,'lowpass');
      if(i++%2===0&&names.length){r.textContent=pickOne(names);fit(r,17)}
      if(i%8===0)beep(300+q*500,0,.08);
    },85);
  }else if(k==='call'){
    var who=div('name in',s.giver),to=div('t1','มามอบของขวัญให้ '+s.receiver+' ที่หน้าห้อง');
    put([div('tag','ขอเชิญ'),who,to,giftBox(),div('t2 walk')]);fit(who,19);duck(.25);
    if(s.again)chime();else{crash();setTimeout(function(){pop(120,innerWidth/2,innerHeight*.55);rain('confetti',130,3500)},500)}
    say('ขอเชิญ '+s.giver+' มามอบของขวัญให้ '+s.receiver+' ที่หน้าห้อง');
  }else if(k==='prize'){
    var w=div('name in',s.winner);
    put([div('tag','ผู้โชคดี'),w,div('t1','ได้รับ '+s.prize),giftBox(),div('t2','เชิญรับรางวัลที่หน้าห้อง')]);fit(w,19);duck(.25);
    if(s.again)chime();else{crash();rain('firework',12,5000);rain('star',50,4000)}
    say('ขอเชิญ '+s.winner+' มารับรางวัล '+s.prize+' ที่หน้าห้อง');load().catch(function(){});
  }else if(k==='done'){
    var a=div('name',s.giver),b=div('name',s.receiver),pr=div('pair');pr.append(a,giftBox(),b);
    put([div('tag','ส่งมอบความสุขแล้ว'),pr,div('t2 dim','คู่ที่ '+s.n+' จาก '+s.total)]);fit(a,13);fit(b,13);
    clap();setTimeout(clap,350);setTimeout(clap,700);[659,784,988,1319].forEach(function(f,i){beep(f,.2+i*.13,.6)});rain('heart',70,4000);setTimeout(function(){pop(80,innerWidth*.7,innerHeight*.6)},900);
  }else if(k==='end'){
    put([div('tag','ครบทุกคู่แล้ว'),div('big','สวัสดีปีใหม่'),div('t1','ขอบคุณบัดดี้ทุกคน'),giftBox()]);
    crash();rain('firework',40,18000);rain('balloon',50,16000);
  }else if(k==='all'){
    put([div('tag','เฉลย: ใครให้ใคร')]);crash();rain('firework',24,12000);load().then(function(){if(stage===s)pairsBoard()}).catch(function(){});
  }
}
function board(items){
  var b=div('board'+(items.length<9?' few':'')),n=items.length<9?items.length:Math.ceil(items.length/3);
  b.style.setProperty('--fs',Math.max(12,Math.min(innerHeight*.055,innerHeight*.6/n/1.75))+'px');
  items.forEach(function(x){var d=div('');d.append(el('b',x[0]),x[1]+x[2]);b.append(d)});return b;
}
function pairsBoard(){put([div('tag','เฉลย: ใครให้ใคร'),board(last.answers.map(function(a){return[a.giver,' ให้ ',a.receiver]}))])}
function winners(){put([div('tag','ผู้โชคดี'),last&&last.winners.length?board(last.winners.map(function(w){return[w.name,' ได้ ',w.prize]})):div('t1','ยังไม่มีผู้ได้รางวัล')])}
function home(){
  if(!last)return;
  var first=!homeSeen,h=div('home'),q=div('qr'),r=div(''),code=qr(location.origin+'/'),wall=div('wall'),now={};
  if(first){
    var pic=div('santa'),im=el('img','');im.src='/santa.webp';im.alt='ครูซานต้า';pic.append(im);h.append(pic);
    if(code){q.append(code);h.append(q)}
    r.append(div('t2','สแกนหรือเข้า '+location.host),div('big',''),div('clock'));h.append(r);
    put([div('t1','จับบัดดี้ปีใหม่ ม.5/6'),h,wall]);
  }
  var m=$('tvMain'),drawn=last.people.some(function(p){return p.ready}),done=last.people.filter(function(p){return p.opened}).length;
  m.querySelector('.big').textContent=drawn?'จับแล้ว '+done+'/'+last.people.length:last.people.length+' คน';
  wall=m.querySelector('.wall');wall.replaceChildren.apply(wall,last.people.map(function(p){
    var key=p.name+(p.opened?'*':''),s=el('span',p.name),fresh=homeSeen&&!homeSeen[key];now[key]=1;
    s.className=(p.opened?'on':'')+(fresh?' new':'');if(fresh){beep(988,0,.3);beep(1319,.1,.4);pop(26,innerWidth/2,innerHeight*.75)}return s;
  }));
  wall.style.setProperty('--n',Math.min(1,Math.sqrt(30/last.people.length)));homeSeen=now;tvClock();
}
function tvClock(){
  var c=$('tvMain').querySelector('.clock');if(!c||!tvOn())return;
  var t=Math.floor((when-Date.now())/1000);c.replaceChildren();if(!when)return;
  if(t<=0)return c.append(div('t1','ถึงเวลาแลกของขวัญแล้ว'));
  [[t/86400,'วัน'],[t/3600%24,'ชั่วโมง'],[t/60%60,'นาที'],[t%60,'วินาที']].forEach(function(x){var d=el('div',x[1]);d.prepend(el('b',Math.floor(x[0])));c.append(d)});
}
function shoot(){
  var s=$('tvShot');clearTimeout(shotTimer);s.hidden=false;s.className='';quiet(true);
  (function step(n){
    if(n){s.replaceChildren(el('b',n));beep(660,0,.18);shotTimer=setTimeout(step,1000,n-1);return}
    s.replaceChildren();s.className='white';noise(0,.12,3000,.8);noise(.13,.1,1800,.6);
    shotTimer=setTimeout(function(){s.hidden=true;pop(70,innerWidth/2,innerHeight*.7)},1200);
  })(3);
}
function meter(){$('tvMeter').querySelector('i').style.transform='scaleX('+(power%60)/60+')';$('tvMeter').querySelector('span').textContent='เสียงเชียร์จากมือถือ '+power}
function cheer(c){
  var old=cheers;cheers=c;if(!old)return;
  var before=power;
  for(var i=0;i<4;i++){
    var n=Math.max(0,c[i]-old[i]);power+=n;
    for(var j=0;j<Math.min(n,14);j++)setTimeout(function(e){bit('emoji',undefined,undefined,{c:e,life:5,s:(15+Math.random()*12)*Math.max(1,innerHeight/620),vy:-innerHeight*(.22+Math.random()*.2)})},Math.random()*900,REACT[i]);
    if(i===0&&n)clap();
  }
  if(Math.floor(power/60)>Math.floor(before/60)){rain('firework',5,1500);chime()}
  meter();
  if(c[4]>old[4]&&stage.phase==='call'){var w=$('tvMain').querySelector('.walk');if(w){w.textContent=stage.giver+' กำลังเดินมา';beep(988,0,.3);beep(1319,.12,.4)}}
}
function pickList(){
  var box=$('tvPick'),g=div('grid');if(!box.hidden){box.hidden=true;return}
  queue.forEach(function(x){var b=el('button',x.name+(x.done?' (แล้ว)':''));if(x.done)b.className='did';b.onclick=function(){doMove(['','next',{id:x.id}])};g.append(b)});
  box.replaceChildren(div('t1',queue.length?'เลือกคนที่จะรับของขวัญเป็นคนต่อไป':'ยังไม่ได้สุ่มจับบัดดี้'),g);box.hidden=false;
}
var quietTimer;
function quiet(now){
  clearTimeout(quietTimer);var hide=function(){if(tvOn()&&$('tvPick').hidden&&!$('tv').querySelector('input:focus'))$('tv').classList.add('quiet')};
  if(now)return hide();$('tv').classList.remove('quiet');quietTimer=setTimeout(hide,4500);
}
['pointermove','pointerdown'].forEach(function(e){$('tv').addEventListener(e,function(x){if(e==='pointerdown'||x.movementX||x.movementY)quiet()})});
// แตะครูซานต้าแล้วมีเสียงกระดิ่งกับพลุ
document.addEventListener('click',function(e){if(e.target.closest('.santa,.bud')){chime();pop(60,e.clientX,e.clientY)}});
// ลากครูซานต้าไปวางตรงไหนก็ได้
document.querySelectorAll('.bud').forEach(function(b){
  var x=0,y=0,from=null;
  b.addEventListener('pointerdown',function(e){e.preventDefault();from=[e.clientX-x,e.clientY-y];b.setPointerCapture(e.pointerId)});
  b.addEventListener('pointermove',function(e){if(!from)return;x=e.clientX-from[0];y=e.clientY-from[1];b.style.translate=x+'px '+y+'px'});
  b.onpointerup=b.onpointercancel=function(){from=null};
});
// บอกความสูงแถบปุ่มให้จอ TV ขยับเนื้อหาหนี
function barRoom(){$('tv').style.setProperty('--bar',($('tv').classList.contains('quiet')?0:$('tvBar').offsetHeight)+'px')}
new ResizeObserver(barRoom).observe($('tvBar'));
new MutationObserver(barRoom).observe($('tv'),{attributes:true,attributeFilter:['class']});
sceneButtons($('tvNav'));sceneButtons($('rcNav'));
[['เลือกคน (L)',pickList],['เสียงประกาศ: เปิด',function(){voiceOn=!voiceOn;if(!voiceOn&&window.speechSynthesis)speechSynthesis.cancel();this.textContent='เสียงประกาศ: '+(voiceOn?'เปิด':'ปิด')}],['เปิด/ปิดเพลง',function(){$('music').click()}],['เต็มจอ (F)',fullscreen],['ออก',function(){leaveTv()}]].forEach(function(x){var b=el('button',x[0]);b.onclick=x[1];$('tvNav').append(b)});
function fullscreen(){var d=document;if(d.fullscreenElement)return d.exitFullscreen();var f=d.documentElement.requestFullscreen;if(f)f.call(d.documentElement).catch(function(){})}
function leaveTv(){$('tv').hidden=true;hostFx(document.body);document.body.classList.remove('tvon');clearInterval(rolling);dry();cheers=null;relisten();if(document.fullscreenElement)document.exitFullscreen()}
$('bTv').onclick=function(){
  run(async function(){
    if(!$('key').value)throw Error('ใส่รหัสผู้ดูแลก่อน');
    fullscreen();dry();bits=[];$('live').hidden=true;$('tv').hidden=false;hostFx($('tv'));document.body.classList.add('tvon');cheers=null;stayAwake();
    await load();await act('');controls();tvScene(null);relisten();quiet();
  });
};
document.addEventListener('keydown',function(e){
  if(!tvOn()||e.target.tagName==='INPUT'||e.ctrlKey||e.metaKey||e.altKey)return;
  var k=e.code,m=moves(),find=function(n){return m.find(function(x){return x[1]===n})};
  if(['Space','Enter','ArrowRight','PageDown'].includes(k)){e.preventDefault();if(!e.repeat&&m[0]&&m[0][1]!=='prize'&&m[0][1]!=='reveal')doMove(m[0]);else if(m[0])quiet();return}
  var name={KeyH:'hint',KeyS:'skip',KeyR:'call',KeyP:'photo'}[k];
  if(name&&find(name))doMove(find(name));
  else if(k==='KeyL')pickList();else if(k==='KeyF')fullscreen();
  else if(k==='Escape')$('tvPick').hidden=true;
});
addEventListener('resize',function(){if(tvOn())$('tvMain').querySelectorAll('.name').forEach(function(e){fit(e,e.closest('.pair')?13:20)})});
setInterval(tvClock,1000);
setInterval(function(){if(tvOn()&&stage.phase==='idle'&&(stage.scene==='home'||stage.scene==='win'))load().then(function(){if(stage.phase!=='idle')return;if(stage.scene==='home')home();if(stage.scene==='win')winners()}).catch(function(){})},5000);
// ---- มือถือ: เอฟเฟกต์ตามบทบาทของเจ้าของเครื่อง ----
var LOOKS=[['snow','#3f74c9','#12265c'],['heart','#c23a6b','#571236'],['star','#6a4bc4','#251450'],['gift','#c2413a','#5a1418'],['balloon','#168a83','#073f47'],['confetti','#3f8f4e','#12401f']];
function myLook(){var h=0;for(var i=0;i<myName.length;i++)h=(h*31+myName.charCodeAt(i))>>>0;return LOOKS[h%LOOKS.length]}
var liveTimer;
function phone(old){
  var s=stage,p=s.phase,L=$('live'),box=$('lvBox'),mark=box.querySelector('u'),fresh=!old||old.phase!==p||old.rid!==s.rid,look=myLook();
  var seen='';try{seen=localStorage.getItem('seen')}catch(e){}
  if(tvOn()||!$('panel').hidden||p==='idle'||s.age>1800000||(p==='all'&&seen===String(s.v))){clearTimeout(liveTimer);if(!L.hidden)duck(.25);L.hidden=true;hostFx(document.body);dry();return}
  if(!fresh&&L.hidden&&s.again===(old&&old.again))return;
  var me=p==='prize'?s.winner:'',giver=myName&&myName===s.giver,receiver=myName&&myName===s.receiver,winner=myName&&myName===me;
  if(!fresh&&p!=='ask'&&!((giver||winner)&&s.again!==old.again))return;
  clearTimeout(liveTimer);dry();L.hidden=false;hostFx(L);L.className='';box.className='box';mark.textContent='';stayAwake();duck(.03);
  $('lvGo').hidden=true;$('lvReact').hidden=p==='ask'||p==='drum'||p==='spin';$('lvWho').hidden=!!myName;
  var colour=function(a,b){L.style.setProperty('--a',a);L.style.setProperty('--b',b)},text=function(a,b,c){$('lvTop').textContent=a;$('lvBig').textContent=b;$('lvSub').textContent=c||''};
  colour(look[1],look[2]);
  if(p==='ask'){
    mark.textContent='?';
    if(receiver){colour('#e8a21c','#8a3d05');L.className='hot';text('ถึงคิวคุณแล้ว',s.receiver,'ออกมารอรับของขวัญที่หน้าห้องได้เลย'+(s.hint?'\nคำใบ้คนให้: '+s.hint:''));if(fresh){rain('gift',40,5000);buzz([200,100,200,100,400]);chime()}}
    else{
      text('ของขวัญชิ้นต่อไปเป็นของ',s.receiver,(s.hint?'คำใบ้คนให้: '+s.hint:'ใครกันนะ เป็นคนให้')+(real&&real===s.receiver?'\n\nเตรียมของขวัญไว้ใกล้ตัวนะ':''));
      if(fresh&&real&&real===s.receiver)buzz(120);
    }
  }else if(p==='drum'||p==='spin'){
    mark.textContent='?';L.className='beat';box.classList.add('quake');
    text(p==='drum'?'คนให้ของขวัญ '+s.receiver+' คือ':'ใครจะได้ '+s.prize,'ลุ้น…',p==='drum'?'ดูที่จอหน้าห้อง':'อาจเป็นคุณก็ได้');buzz([80,120,80,720,80,120,80,720,80,120,80,720,80,120,80]);
  }else if(p==='call'){
    if(giver){
      colour('#f0425e','#7a0d25');L.className='alarm hot';text('ถึงตาคุณแล้ว',s.giver,'ถือของขวัญออกมามอบให้ '+s.receiver+' ที่หน้าห้อง');
      $('lvGo').hidden=false;$('lvGo').disabled=false;$('lvGo').textContent='กำลังไป';$('lvReact').hidden=true;
      rain('star',70,6000);buzz([500,150,500,150,900]);[0,.7,1.4].forEach(function(t){beep(880,t,.3);beep(1175,t+.25,.35)});
    }else if(receiver){colour('#d9487f','#5c1035');L.className='hot';text('คนที่ให้ของขวัญคุณคือ',s.giver,'กำลังเอาของขวัญมาให้ที่หน้าห้อง');rain('heart',70,6000);buzz([100,60,100,60,300]);chime()}
    else{text('เฉลยแล้ว',s.giver,'เป็นคนให้ของขวัญ '+s.receiver+'\nกดส่งกำลังใจขึ้นจอหน้าห้อง');pop(50,innerWidth/2,innerHeight*.5);rain(look[0],36,4000)}
  }else if(p==='done'){
    box.classList.add('lift');
    if(giver||receiver){colour('#e8a21c','#8a3d05');L.className='hot';text('ส่งมอบความสุขแล้ว',giver?'ขอบคุณที่ให้':'ยินดีด้วย',giver?s.receiver+' ได้รับของขวัญจากคุณแล้ว':'ได้ของขวัญจาก '+s.giver);rain('firework',10,5000);buzz(200)}
    else{text(s.giver+' ให้ '+s.receiver,'ปรบมือ','กดส่งกำลังใจขึ้นจอหน้าห้อง');rain(look[0],24,3000)}
  }else if(p==='prize'){
    if(winner){colour('#e8a21c','#7a3a00');L.className='alarm hot';text('คุณคือผู้โชคดี',s.prize,'ออกมารับรางวัลที่หน้าห้องได้เลย');box.classList.add('lift');rain('firework',16,7000);rain('star',50,6000);buzz([300,100,300,100,900]);crash()}
    else{text('ผู้โชคดีคือ',s.winner,'ได้รับ '+s.prize);rain(look[0],24,3000)}
  }else if(p==='end'){L.className='hot';text('ครบทุกคู่แล้ว','สวัสดีปีใหม่','ขอให้เป็นปีที่ดีของ ม.5/6');rain('firework',14,9000);rain(look[0],50,9000)}
  else if(p==='all'){
    L.className='beat';box.classList.add('quake');mark.textContent='?';$('lvReact').hidden=true;text('เปิดเฉลยแล้ว','ลุ้น…','ใครเป็นคนให้ของขวัญคุณ');buzz([80,120,80,600,80,120,80]);
    load().catch(function(){}).then(function(){liveTimer=setTimeout(function(){
      if(stage!==s)return;
      try{localStorage.setItem('seen',s.v)}catch(e){}
      var list=last?last.answers:[],from=list.find(function(a){return a.receiver===myName}),to=list.find(function(a){return a.giver===myName});
      box.className='box lift';mark.textContent='';L.className='hot';$('lvReact').hidden=false;
      if(from)text(myName+' คนที่ให้ของขวัญคุณคือ',from.giver,to?'และคุณเป็นคนให้ '+to.receiver:'');
      else text('เปิดเฉลยแล้ว','ใครให้ใคร','ปิดหน้านี้แล้วดูรายชื่อทั้งหมดด้านล่าง');
      pop(90,innerWidth/2,innerHeight*.45);rain(look[0],110,12000);buzz([100,60,300]);crash();
    },2400)});
  }
  if($('lvName').options.length<2)names();
}
function names(){var n=$('lvName');n.replaceChildren(new Option('เลือกชื่อ',''));if(last)last.people.forEach(function(p){n.add(new Option(p.name,p.name))})}
$('lvName').onchange=function(){if(this.value){iAm(this.value);try{localStorage.removeItem('seen')}catch(e){}phone(null)}};
$('lvX').onclick=function(){clearTimeout(liveTimer);$('live').hidden=true;hostFx(document.body);dry();duck(.25);if(stage.phase==='all')try{localStorage.setItem('seen',stage.v)}catch(e){}};
var sent=[0,0,0,0,0];
document.querySelectorAll('#lvReact button').forEach(function(b,i){b.onclick=function(){var r=b.getBoundingClientRect();sent[i]++;bit('emoji',r.left+33,r.top,{c:REACT[i],life:2.2,vy:-260})}});
$('lvGo').onclick=function(){sent[4]=1;this.disabled=true;this.textContent='แจ้งจอหน้าห้องแล้ว';pop(40,innerWidth/2,innerHeight*.7)};
setInterval(function(){if(!sent.some(Boolean))return;var c=sent;sent=[0,0,0,0,0];call('cheer',{c:c}).catch(function(){})},1100);
$('bReveal').onclick=function(){if(confirm('ทุกคนจะเห็นว่าใครให้ใคร เปิดเฉลยไหม'))admin('reveal',{on:true})};
$('bHide').onclick=function(){admin('reveal',{on:false})};
$('go').onclick=function(){me()};
$('bJoin').onclick=function(){run(async function(){
  var r=await call('join',{name:$('jname').value,pin:$('jpin').value});
  iAm($('jname').value.trim().replace(/\s+/g,' '));$('jname').value='';$('jpin').value='';alert(r.message);await load();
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
run(load).then(listen);
// ---- ฉากกองของขวัญหน้าเพื่อน (แตะเพื่อจุดพลุกระดาษ) ----
(function(){
var cv=document.getElementById('gifts'),g=cv.getContext('2d'),W=800,H=520,still=matchMedia('(prefers-reduced-motion:reduce)').matches;
cv.width=W;cv.height=H;
var COL=['#ffcb52','#ff5d73','#4cc9f0','#80ed99','#c77dff','#ffffff'];
function r(a,b){return a+Math.random()*(b-a)}
var bits=[],lights=[],i;
for(i=0;i<70;i++)lights.push([r(0,W),r(0,150),r(3,9),COL[i%6],r(0,6)]);
function bit(x,y,vx,vy){bits.push({x:x,y:y,vx:vx,vy:vy,a:r(0,6),c:COL[Math.floor(r(0,6))],s:r(4,9)})}
for(i=0;i<130;i++)bit(r(0,W),r(0,H),r(-.4,.4),r(.5,1.6));
// x, ฐาน y, กว้าง, สูง, สีกล่อง, สีลาย, สีริบบิ้น, ลาย
var B=[[470,345,82,115,'#27963f','#27963f','#ffd23f',0],[345,335,92,90,'#8e2bc4','#fff','#ffd23f',1],[440,350,88,88,'#fdf6ee','#e03a3e','#d62839',1],[560,400,86,112,'#1f49b6','#fff','#e8eefc',3],
[250,400,92,84,'#fdf6ee','#e03a3e','#d62839',1],[330,420,96,86,'#c1121f','#c1121f','#ffd23f',0],[235,475,110,82,'#171a35','#ffd23f','#ffd23f',2],[505,440,98,108,'#d62828','#ffd23f','#ffd23f',2],
[405,440,102,86,'#d62828','#ffd23f','#ffd23f',2],[310,485,112,74,'#fdfdfd','#20a4b4','#e8f6ff',4],[505,490,116,66,'#e9e9ee','#e9e9ee','#2563c9',0],[408,500,112,90,'#fdf6ee','#e03a3e','#d62839',1]];
function poly(p,c){g.fillStyle=c;g.beginPath();g.moveTo(p[0],p[1]);for(var k=2;k<p.length;k+=2)g.lineTo(p[k],p[k+1]);g.fill()}
function star(x,y,s){var p=[],k;for(k=0;k<10;k++){var a=k*Math.PI/5-Math.PI/2,d=k%2?s*.45:s;p.push(x+Math.cos(a)*d,y+Math.sin(a)*d)}poly(p,g.fillStyle)}
function box(b){
var w=b[2],h=b[3],x=b[0]-w/2,y=b[1]-h,d=16,k,j;
poly([x+w,y,x+w+d,y-d*.7,x+w+d,y+h-d*.7,x+w,y+h],b[4]);poly([x+w,y,x+w+d,y-d*.7,x+w+d,y+h-d*.7,x+w,y+h],'rgba(0,0,20,.35)');
poly([x,y,x+d,y-d*.7,x+w+d,y-d*.7,x+w,y],b[4]);poly([x,y,x+d,y-d*.7,x+w+d,y-d*.7,x+w,y],'rgba(255,255,255,.3)');
g.fillStyle=b[4];g.fillRect(x,y,w,h);
g.save();g.beginPath();g.rect(x,y,w,h);g.clip();g.fillStyle=b[5];g.strokeStyle=b[5];
for(j=0;j<6;j++)for(k=0;k<6;k++){var px=x+k*24+(j%2)*12+6,py=y+j*22+12;
if(b[7]===1){g.beginPath();g.arc(px,py,5,0,7);g.fill()}
if(b[7]===2)star(px,py,7);
if(b[7]===3){g.lineWidth=1.5;for(var a=0;a<3;a++){g.beginPath();g.moveTo(px-Math.cos(a*1.05)*7,py-Math.sin(a*1.05)*7);g.lineTo(px+Math.cos(a*1.05)*7,py+Math.sin(a*1.05)*7);g.stroke()}}}
if(b[7]===4)for(j=0;j<6;j++){g.lineWidth=8;g.beginPath();for(k=0;k<9;k++)g.lineTo(x+k*15,y+j*24+(k%2)*14);g.stroke()}
var s=g.createLinearGradient(x,0,x+w,0);s.addColorStop(0,'rgba(255,255,255,.18)');s.addColorStop(1,'rgba(0,0,30,.22)');g.fillStyle=s;g.fillRect(x,y,w,h);g.restore();
g.fillStyle=b[6];g.fillRect(x+w/2-8,y,16,h);g.fillStyle='rgba(0,0,0,.18)';g.fillRect(x,y+20,w,4);
g.strokeStyle=b[6];g.lineWidth=7;var cx=b[0]+d/2,cy=y-d*.5;
[-2.6,-1.9,-1.25,-.55].forEach(function(a){g.beginPath();g.ellipse(cx+Math.cos(a)*13,cy+Math.sin(a)*10,14,7,a,0,7);g.stroke()});
g.fillStyle=b[6];g.beginPath();g.arc(cx,cy-3,7,0,7);g.fill()}
function tree(x,y,s){for(var k=0;k<4;k++){var ty=y-k*s*.55,w=s*(1-k*.18);poly([x-w,ty,x,ty-s,x+w,ty],k%2?'#1f5c4a':'#174a3d');poly([x-w*.5,ty-s*.5,x,ty-s,x+w*.5,ty-s*.5,x+w*.15,ty-s*.42,x-w*.2,ty-s*.55],'#e8f1ff')}}
function glow(x,y,s,c,a){g.globalAlpha=a*.3;g.fillStyle=c;g.beginPath();g.arc(x,y,s*2.4,0,7);g.fill();g.globalAlpha=a;g.beginPath();g.arc(x,y,s,0,7);g.fill();g.globalAlpha=1}
function draw(t){
var bg=g.createLinearGradient(0,0,0,H);bg.addColorStop(0,'#2a2550');bg.addColorStop(.55,'#8a6a86');bg.addColorStop(1,'#3d3a66');g.fillStyle=bg;g.fillRect(0,0,W,H);
g.save();g.translate(405,330);for(var k=0;k<9;k++){g.rotate(0);var a=-Math.PI+.2+k*.34+Math.sin(t/900+k)*.04;poly([0,0,Math.cos(a-.06)*420,Math.sin(a-.06)*420,Math.cos(a+.06)*420,Math.sin(a+.06)*420],'rgba(255,222,150,.13)')}g.restore();
lights.forEach(function(l){glow(l[0],l[1],l[2],l[3],.45+.35*Math.sin(t/400+l[4]))});
tree(60,340,70);tree(150,320,62);tree(245,285,42);tree(590,290,46);tree(670,335,66);tree(755,350,74);
var fl=g.createLinearGradient(0,380,0,H);fl.addColorStop(0,'#8d86b0');fl.addColorStop(1,'#4b4878');g.fillStyle=fl;g.beginPath();g.ellipse(400,H+20,560,170,0,0,7);g.fill();
g.strokeStyle='#ffe3a1';g.shadowColor='#ffcb52';g.shadowBlur=18;g.lineWidth=4;g.beginPath();g.ellipse(405,455,270,58,0,0,7);g.stroke();g.shadowBlur=0;
B.forEach(box);
if(!still)[80,720].forEach(function(x){for(var k=0;k<34;k++){var p=(t/700+k/34)%1;glow(x+Math.sin(k*7.3)*p*38,495-Math.sin(p*2.4)*200,2.6*(1-p)+.6,k%3?'#fff3c4':'#ffcb52',1-p)}});
if(bits.length>130&&bits[130].y>H)bits.splice(130,1);
bits.forEach(function(b,n){if(!still){b.x+=b.vx;b.y+=b.vy;b.a+=.08;if(n>=130){b.vy+=.12;b.vx*=.98}else if(b.y>H){b.y=-10;b.x=r(0,W)}}
g.save();g.translate(b.x,b.y);g.rotate(b.a);g.scale(1,Math.cos(b.a*2));g.fillStyle=b.c;g.fillRect(-b.s/2,-b.s,b.s,b.s*1.8);g.restore()})}
cv.onclick=function(){if(bits.length<500)for(var k=0;k<110;k++)bit(405,300,r(-9,9),r(-11,1));if(still)draw(0)};
// จอ TV: กล่องหล่นเด้งทีละกล่อง พลุ ไฟส่องกวาด ดาวตก (เล่นใหม่ทุกครั้งที่เปิดจอ)
var tc=document.getElementById('tvGifts'),tg=tc.getContext('2d'),t0=0,fw=[],conf=[],nextFw=0;
function bounce(p){var n=7.5625,d=2.75;if(p<1/d)return n*p*p;if(p<2/d){p-=1.5/d;return n*p*p+.75}if(p<2.5/d){p-=2.25/d;return n*p*p+.9375}p-=2.625/d;return n*p*p+.984375}
function tvDraw(now){
if(!tc.offsetParent){t0=0;return}
if(!t0){t0=now;fw=[];conf=[];nextFw=now+1400}
var w=tc.clientWidth,h=tc.clientHeight,t=still?9000:now-t0,keep=g,k;
if(tc.width!==w||tc.height!==h){tc.width=w;tc.height=h}
g=tg;g.clearRect(0,0,w,h);
[0,1,2,3].forEach(function(n){var x=w*(n+.5)/4,a=Math.PI/2+Math.sin(t/1300+n*1.7)*.5;poly([x,-20,x+Math.cos(a-.09)*h*1.3,Math.sin(a-.09)*h*1.3,x+Math.cos(a+.09)*h*1.3,Math.sin(a+.09)*h*1.3],['rgba(255,214,120,.12)','rgba(120,200,255,.11)','rgba(255,130,190,.11)','rgba(160,255,170,.1)'][n])});
for(k=0;k<60;k++)glow((k*131)%w,8+(k*47)%(h*.22),2+k%3,COL[k%6],.4+.5*Math.sin(t/300+k));
var sp=(t%5200)/900;if(sp<1&&!still){var sx=w*sp,sy=h*.08+h*.22*sp;for(k=0;k<18;k++)glow(sx-k*9,sy-k*2.6,3-k*.15,'#fff6d5',1-k/18)}
var s=Math.min(w/900,h*.3/240),bar=document.getElementById("tvBar"),base=h-(bar&&getComputedStyle(bar).visibility!=="hidden"?bar.offsetHeight:0)-6;
g.save();g.translate(w/2,base);g.scale(s,s);g.translate(-405,-505);
tree(120,470,70);tree(690,470,70);tree(60,505,52);tree(750,505,52);
g.strokeStyle='#ffe3a1';g.shadowColor='#ffcb52';g.shadowBlur=24;for(k=0;k<3;k++){var p=((t/1800)+k/3)%1;g.globalAlpha=1-p;g.lineWidth=4;g.beginPath();g.ellipse(405,455,240+p*170,52+p*30,0,0,7);g.stroke()}g.globalAlpha=1;g.shadowBlur=0;
B.forEach(function(b,n){var p=Math.max(0,Math.min(1,(t-200-n*190)/900));if(!p)return;var idle=t>3600?Math.max(0,Math.sin(t/260-n*2.1)-.93)*260:0;g.save();g.translate(0,-(1-bounce(p))*650-idle);box(b);g.restore()});
[90,720].forEach(function(x){for(var k=0;k<40;k++){var p=(t/650+k/40)%1;glow(x+Math.sin(k*7.3)*p*45,505-Math.sin(p*2.5)*240,3*(1-p)+.6,k%3?'#fff3c4':'#ffcb52',1-p)}});
g.restore();
if(!still&&now>nextFw){nextFw=now+r(550,1300);var fx=r(.08,.92)*w,fy=r(.12,.45)*h,c=COL[Math.floor(r(0,5))];for(k=0;k<54;k++){var a=k/54*6.283,v=k%2?r(2,3):r(4,5.5);fw.push({x:fx,y:fy,vx:Math.cos(a)*v,vy:Math.sin(a)*v,l:1,c:c})}}
fw=fw.filter(function(f){f.x+=f.vx;f.y+=f.vy;f.vy+=.05;f.vx*=.97;f.vy*=.97;f.l-=.015;if(f.l>0)glow(f.x,f.y,2.4*f.l+.5,f.c,f.l);return f.l>0});
if(!still&&conf.length<110)conf.push({x:r(0,w),y:-10,v:r(1,2.6),a:r(0,6),c:COL[Math.floor(r(0,6))],s:r(5,11)});
conf=conf.filter(function(c){c.y+=c.v;c.x+=Math.sin(c.a)*.9;c.a+=.07;g.save();g.translate(c.x,c.y);g.rotate(c.a);g.scale(1,Math.cos(c.a*1.7));g.fillStyle=c.c;g.fillRect(-c.s/2,-c.s,c.s,c.s*1.7);g.restore();return c.y<h+20});
g=keep}
function loop(t){if(!still&&cv.offsetParent&&!document.hidden)draw(t);if(!document.hidden)tvDraw(t);requestAnimationFrame(loop)}
if(still)draw(0);requestAnimationFrame(loop);
})();
</script></body></html>`;

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === '/song.mp3') return new Response(song, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'public, max-age=86400' } });
    const pic = { '/santa.webp': santaPic, '/teachers.webp': teachers, '/teacher1.webp': teacher1, '/teacher2.webp': teacher2 }[path];
    if (pic) return new Response(pic, { headers: { 'content-type': 'image/webp', 'cache-control': 'public, max-age=3600' } });
    if (!path.startsWith('/api/')) return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    try {
      return await api(req, env, path);
    } catch (e) {
      console.error(e);
      return fail('เกิดข้อผิดพลาด ตรวจว่าผูก D1 ชื่อ DB แล้ว', 500);
    }
  }
};
