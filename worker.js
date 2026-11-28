// 六都市長即時票數 — Cloudflare Worker(單一檔案,完整取代即可)
// 功能:1) 提供手機頁面 "/"  2) 代抓中選會 JSON "/api/data"(伺服器端抓取,避開瀏覽器 CORS;快取 25 分鐘)
// 3) "/api/debug" 回傳中選會原始 list JSON,方便核對 theme_id(未能實測時用)
// 可選環境變數:THEME_ID、LEGIS_ID、DATA_LEVEL(自動偵測失敗時手動指定)

const BASE = 'https://db.cec.gov.tw/static/elections';
const SUBJECT = 'C1'; // 直轄市長(來源:icaretw cec-scraper 文件,第三方整理,非中選會官方文件)
const TTL_SECONDS = 25 * 60;

// 台北 63_000 已由文件範例確認;其餘五都為依中選會行政區代碼慣例填入,尚未驗證
const CITIES = [
  { name: '臺北市', code: '63_000' },
  { name: '新北市', code: '65_000' },
  { name: '桃園市', code: '68_000' },
  { name: '臺中市', code: '66_000' },
  { name: '臺南市', code: '67_000' },
  { name: '高雄市', code: '64_000' },
];

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ← ' + url);
  return r.json();
}

// 遞迴找出所有含 theme_id 的物件(list JSON 的確切結構未經驗證,所以用容錯方式)
function collectThemes(node, out) {
  if (Array.isArray(node)) node.forEach((n) => collectThemes(n, out));
  else if (node && typeof node === 'object') {
    if (node.theme_id !== undefined) out.push(node);
    Object.values(node).forEach((v) => collectThemes(v, out));
  }
  return out;
}

async function resolveTheme(env) {
  if (env.THEME_ID) {
    return { theme: env.THEME_ID, legis: env.LEGIS_ID || '0', level: env.DATA_LEVEL || 'C' };
  }
  const list = await getJson(BASE + '/list/ELC_' + SUBJECT + '.json');
  const themes = collectThemes(list, []);
  if (!themes.length) throw new Error('list JSON 找不到 theme_id,請開 /api/debug 查看結構');
  const s = (t) => JSON.stringify(t);
  const t = themes.find((x) => /2026|115/.test(s(x))) || themes[themes.length - 1];
  return {
    theme: String(t.theme_id),
    legis: String(t.legislator_type_id ?? t.legis_id ?? '0'),
    level: String(t.data_level ?? 'C'),
    picked: t,
  };
}

function top2(json) {
  const rows = Array.isArray(json) ? json : Object.values(json)[0];
  if (!Array.isArray(rows)) throw new Error('票數 JSON 結構與預期不同');
  return rows
    .map((r) => ({
      no: r.cand_no,
      name: r.cand_name,
      party: r.party_name,
      votes: Number(r.ticket_num) || 0,
      pct: r.ticket_percent,
      victor: r.is_victor,
    }))
    .sort((a, b) => b.votes - a.votes)
    .slice(0, 2);
}

async function buildData(env) {
  const th = await resolveTheme(env);
  const cities = await Promise.all(
    CITIES.map(async (c) => {
      const url = BASE + '/data/tickets/ELC/' + SUBJECT + '/' + th.legis + '/' + th.theme + '/' + th.level + '/' + c.code + '_00_000_0000.json';
      try {
        return { city: c.name, top: top2(await getJson(url)) };
      } catch (e) {
        return { city: c.name, error: String(e.message || e) };
      }
    })
  );
  return { ok: true, fetchedAt: new Date().toISOString(), ttl: TTL_SECONDS, theme: th, cities };
}

const HTML = `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>六都市長即時票數</title>
<style>
:root{--bg:#f4f5f7;--card:#fff;--tx:#1b1f24;--mu:#6b7280;--a:#2563eb;--b:#e5e7eb}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--tx:#e8eaed;--mu:#9aa0a6;--b:#2a2e36}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--tx);font:16px/1.4 -apple-system,"PingFang TC","Noto Sans TC",sans-serif;padding:env(safe-area-inset-top) 12px 24px}
h1{font-size:20px;margin:14px 0 2px}.sub{color:var(--mu);font-size:13px;margin-bottom:10px}
.card{background:var(--card);border:1px solid var(--b);border-radius:14px;padding:12px 14px;margin:10px 0}
.city{font-weight:700;margin-bottom:6px}.row{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:3px 0}
.nm{font-size:17px}.pt{color:var(--mu);font-size:12px;margin-left:6px}.v{font-variant-numeric:tabular-nums;font-weight:700;font-size:18px}
.bar{height:6px;border-radius:3px;background:var(--b);margin:2px 0 6px;overflow:hidden}.bar i{display:block;height:100%;background:var(--a)}
.lead{color:var(--mu);font-size:12px;margin-top:4px}.err{color:#d93025;font-size:13px}
button{background:var(--a);color:#fff;border:0;border-radius:10px;padding:10px 16px;font-size:15px}
.st{font-size:13px;color:var(--mu);margin:8px 0}
</style></head><body>
<h1>六都市長即時票數</h1>
<div class="sub">每 25 分鐘自動更新 · 資料來源:中央選舉委員會(以中選會公布為準)</div>
<button id="rf">立即更新</button><div class="st" id="st">載入中…</div><div id="out"></div>
<script>
var INTERVAL=25*60*1000,next=0;
function fmt(n){return Number(n).toLocaleString('en-US')}
function esc(s){return String(s==null?'':s).replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c]})}
function render(d){
  var h='';
  d.cities.forEach(function(c){
    h+='<div class="card"><div class="city">'+esc(c.city)+'</div>';
    if(c.error){h+='<div class="err">'+esc(c.error)+'</div></div>';return}
    var t=c.top,max=t[0]?t[0].votes:0;
    t.forEach(function(r,i){
      var w=max?Math.round(r.votes/max*100):0;
      h+='<div class="row"><span class="nm">'+(i+1)+'. '+esc(r.name)+'<span class="pt">'+esc(r.party)+'</span></span><span class="v">'+fmt(r.votes)+'</span></div>'
        +'<div class="bar"><i style="width:'+w+'%"></i></div>';
    });
    if(t.length>1)h+='<div class="lead">領先差距 '+fmt(t[0].votes-t[1].votes)+' 票</div>';
    h+='</div>';
  });
  document.getElementById('out').innerHTML=h;
}
function load(){
  document.getElementById('st').textContent='更新中…';
  fetch('/api/data').then(function(r){return r.json()}).then(function(d){
    if(!d.ok)throw new Error(d.error||'資料錯誤');
    render(d);
    next=Date.now()+INTERVAL;
    document.getElementById('st').textContent='資料時間 '+new Date(d.fetchedAt).toLocaleTimeString('zh-TW');
  }).catch(function(e){
    document.getElementById('st').innerHTML='<span class="err">更新失敗:'+esc(e.message)+'</span>';
    next=Date.now()+INTERVAL;
  });
}
document.getElementById('rf').onclick=load;
setInterval(function(){if(Date.now()>=next)load()},15000);
load();
</script></body></html>`;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/debug') {
      try {
        return Response.json(await getJson(BASE + '/list/ELC_' + SUBJECT + '.json'));
      } catch (e) {
        return Response.json({ ok: false, error: String(e.message || e) }, { status: 502 });
      }
    }
    if (url.pathname === '/api/data') {
      const cache = typeof caches !== 'undefined' ? caches.default : null;
      const key = new Request(url.origin + '/api/data');
      if (cache) {
        const hit = await cache.match(key);
        if (hit) return hit;
      }
      try {
        const body = JSON.stringify(await buildData(env));
        const res = new Response(body, {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=' + TTL_SECONDS },
        });
        if (cache) ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      } catch (e) {
        return Response.json({ ok: false, error: String(e.message || e) }, { status: 502 });
      }
    }
    return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  },
};
