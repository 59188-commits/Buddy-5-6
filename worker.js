// Buddy ปีใหม่ ม.5/6 : Cloudflare Worker + D1 (binding: DB, secret: ADMIN_KEY)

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
}

function rand(n) {
  const a = new Uint32Array(1);
  const max = Math.floor(4294967296 / n) * n;
  do crypto.getRandomValues(a); while (a[0] >= max);
  return a[0] % n;
}

// สับรายชื่อแล้วต่อเป็นวงเดียว: ไม่จับได้ตัวเอง ไม่ซ้ำ ไม่มีใครตกค้าง
async function shuffle(db) {
  const { results } = await db.prepare('SELECT id FROM people').all();
  const ids = results.map(r => r.id);
  if (ids.length < 3) return false;
  for (let i = ids.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  await db.batch([
    db.prepare('UPDATE people SET target = NULL, opened = 0'),
    ...ids.map((id, i) => db.prepare('UPDATE people SET target = ? WHERE id = ?').bind(ids[(i + 1) % ids.length], id))
  ]);
  return true;
}

async function api(req, env, path) {
  const db = env.DB;
  await init(db);

  if (path === '/api/state') {
    const [p, s] = await db.batch([
      db.prepare('SELECT id, name, pin IS NOT NULL AS hasPin, opened, target IS NOT NULL AS ready FROM people ORDER BY id'),
      db.prepare('SELECT k, v FROM settings')
    ]);
    return json({ people: p.results, settings: Object.fromEntries(s.results.map(r => [r.k, r.v])) });
  }
  if (req.method !== 'POST') return fail('ไม่พบหน้า', 404);
  const body = await req.json().catch(() => ({}));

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
    const buddy = await db.prepare('SELECT name, wish FROM people WHERE id = ?').bind(me.target).first();
    return json({ name: me.name, wish: wish ?? me.wish, buddy });
  }

  // ส่วนผู้ดูแล
  if (!env.ADMIN_KEY) return fail('ยังไม่ได้ตั้งค่า ADMIN_KEY', 500);
  if (await hash(String(body.key || '')) !== await hash(env.ADMIN_KEY)) return fail('รหัสผู้ดูแลไม่ถูกต้อง', 401);

  if (path === '/api/admin/names') {
    const names = [...new Set(String(body.names || '').split('\n').map(x => x.trim().slice(0, 60)).filter(Boolean))];
    if (names.length < 3 || names.length > 80) return fail('ใส่รายชื่อ 3 ถึง 80 คน (ชื่อห้ามซ้ำ)');
    await db.batch([
      db.prepare('DELETE FROM people'),
      ...names.map((n, i) => db.prepare('INSERT INTO people (id, name) VALUES (?, ?)').bind(i + 1, n))
    ]);
    return json({ message: 'บันทึก ' + names.length + ' คนแล้ว' });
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
[hidden]{display:none}
@keyframes pop{from{transform:scale(.6);opacity:0}}
@media(prefers-reduced-motion:reduce){#gift{animation:none}}
</style></head><body><main>
<div class="box" aria-hidden="true"><i></i><i></i></div>
<h1>จับบัดดี้ปีใหม่ ม.5/6</h1>
<p id="info"></p>
<section id="login">
<h2>จับบัดดี้ของฉัน</h2>
<select id="who"></select>
<input id="pin" type="password" inputmode="numeric" maxlength="4" placeholder="PIN 4 หลัก">
<small>ครั้งแรกให้ตั้ง PIN เอง จำไว้ใช้เปิดดูครั้งต่อไป</small>
<button id="go">เปิดดูบัดดี้</button>
</section>
<section id="gift" hidden>
<p id="hello"></p><div id="buddy"></div><p id="bwish"></p>
<textarea id="wish" maxlength="200" placeholder="ของขวัญที่ฉันอยากได้ (บัดดี้ที่จับได้เราจะเห็น)"></textarea>
<button id="save">บันทึกของที่อยากได้</button>
<button id="close">ปิด</button>
</section>
<section><h2 id="count">สถานะ</h2><ul id="list"></ul></section>
<details><summary>ผู้ดูแล</summary>
<input id="key" type="password" placeholder="รหัสผู้ดูแล">
<textarea id="names" rows="8" placeholder="รายชื่อ 1 คนต่อ 1 บรรทัด (40 คน)"></textarea>
<button id="bNames">บันทึกรายชื่อ (ล้างผลเดิม)</button>
<button id="bDraw">สุ่มจับและเปิดระบบ</button>
<input id="budget" placeholder="งบของขวัญ เช่น 100-200 บาท">
<input id="date" placeholder="วันแลกของขวัญ">
<button id="bSet">บันทึกงบและวัน</button>
</details>
</main><script>
var $=function(i){return document.getElementById(i)};
async function call(path,data){
  var r=await fetch('/api/'+path,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:undefined);
  var j=await r.json().catch(function(){return{error:'เซิร์ฟเวอร์ขัดข้อง ลองใหม่'}});
  if(j.error)throw Error(j.error);
  return j;
}
function el(tag,text){var e=document.createElement(tag);e.textContent=text;return e}
async function load(){
  var s=await call('state'),old=$('who').value,done=0;
  $('who').replaceChildren(new Option('เลือกชื่อของคุณ',''));
  $('list').replaceChildren();
  s.people.forEach(function(p){
    $('who').add(new Option(p.name,p.id));
    if(p.opened)done++;
    var li=el('li',''),right=el('span',p.opened?'จับแล้ว ':'ยังไม่จับ ');
    if(p.hasPin){var b=el('button','รีเซ็ต PIN');b.onclick=function(){if($('key').value)admin('resetpin',{id:p.id});else alert('ใส่รหัสผู้ดูแลก่อน')};right.append(b)}
    li.append(el('span',p.id+'. '+p.name),right);$('list').append(li);
  });
  $('who').value=old;
  $('count').textContent='จับแล้ว '+done+' จาก '+s.people.length+' คน';
  var c=s.settings;
  $('info').textContent=[c.budget&&'งบ '+c.budget,c.date&&'แลกของขวัญ '+c.date].filter(Boolean).join(' / ');
}
async function run(fn){try{await fn()}catch(e){alert(e.message)}}
function admin(cmd,data){
  run(async function(){var r=await call('admin/'+cmd,Object.assign({key:$('key').value},data));alert(r.message);await load()});
}
function me(wish){
  run(async function(){
    var d={id:$('who').value,pin:$('pin').value};
    if(!d.id)throw Error('เลือกชื่อก่อน');
    if(wish!==undefined)d.wish=wish;
    var r=await call('me',d);
    $('login').hidden=true;$('gift').hidden=false;
    $('hello').textContent=r.name+' บัดดี้ของคุณคือ';
    $('buddy').textContent=r.buddy.name;
    $('bwish').textContent='อยากได้: '+(r.buddy.wish||'ยังไม่ได้บอก');
    $('wish').value=r.wish;
    if(wish!==undefined)alert('บันทึกแล้ว');
    await load();
  });
}
$('go').onclick=function(){me()};
$('save').onclick=function(){me($('wish').value)};
$('close').onclick=function(){$('gift').hidden=true;$('login').hidden=false;$('pin').value='';$('buddy').textContent=''};
$('bNames').onclick=function(){if(confirm('รายชื่อ ผลจับ และ PIN เดิมจะถูกลบทั้งหมด ยืนยันไหม'))admin('names',{names:$('names').value})};
$('bDraw').onclick=function(){if(confirm('สุ่มใหม่จะเปลี่ยนคู่ทุกคน ยืนยันไหม'))admin('draw')};
$('bSet').onclick=function(){admin('settings',{budget:$('budget').value,date:$('date').value})};
run(load);
</script></body></html>`;

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (!path.startsWith('/api/')) return new Response(HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    try {
      return await api(req, env, path);
    } catch (e) {
      console.error(e);
      return fail('เกิดข้อผิดพลาด ตรวจว่าผูก D1 ชื่อ DB แล้ว', 500);
    }
  }
};
