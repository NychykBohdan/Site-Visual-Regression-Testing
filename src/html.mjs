// Спільне для HTML-звітів (compare, compare-sites): екранування, стилі, панель фільтрів і пошуку.

export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const BASE_CSS = `
:root{--ok:#1a7f37;--warn:#b7791f;--fail:#c62828;--info:#667;--bg:#fafafa;--fg:#1b1f24;--card:#fff;--bd:#dde;--acc:#2b6fd6}
@media(prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e6e8ea;--card:#1d2125;--bd:#333a40;--acc:#6ea8ff}}
*{box-sizing:border-box}
body{font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg);margin:0 auto;padding:16px 16px 60px;max-width:1300px}
h1{font-size:20px;margin:0 0 4px}.meta{color:var(--info);margin-bottom:14px}
.sum{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}.sum div{background:var(--card);border:1px solid var(--bd);border-radius:8px;padding:8px 14px}.sum b{font-size:20px;display:block}
.filters{display:flex;gap:8px 14px;flex-wrap:wrap;align-items:center;margin:10px 0;position:sticky;top:0;background:var(--bg);padding:8px 0;z-index:5}
.fg{display:inline-flex;gap:4px;flex-wrap:wrap}
.filters button,.vt button{padding:3px 10px;border:1px solid var(--bd);background:var(--card);color:var(--fg);border-radius:14px;cursor:pointer;font:inherit;font-size:13px}
.filters button.on,.vt button.on{background:var(--acc);border-color:var(--acc);color:#fff}
.filters input[type=search]{padding:4px 10px;border:1px solid var(--bd);border-radius:14px;background:var(--card);color:var(--fg);font:inherit;min-width:220px}
.filters label{font-size:13px;color:var(--info);display:inline-flex;gap:4px;align-items:center}
.shown{font-size:12px;color:var(--info)}
.row{background:var(--card);border:1px solid var(--bd);border-left:5px solid var(--ok);border-radius:6px;margin:6px 0}
.row.WARN,.row.DIFF{border-left-color:var(--warn)}.row.FAIL{border-left-color:var(--fail)}
.row>summary{padding:8px 12px;cursor:pointer;display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row .body{padding:6px 14px 14px}
.badge{font-size:11px;font-weight:700;color:#fff;border-radius:4px;padding:1px 6px;background:var(--ok)}.badge.WARN,.badge.DIFF{background:var(--warn)}.badge.FAIL{background:var(--fail)}.badge.INFO{background:var(--info)}
.vp{color:var(--info);font-size:12px}.tag{font-size:11px;font-weight:700;text-transform:uppercase;border:1px solid var(--bd);border-radius:4px;padding:0 5px}
.cnt i{font-style:normal;font-size:11px;margin-left:4px}.cnt i.FAIL{color:var(--fail)}.cnt i.WARN{color:var(--warn)}.cnt i.INFO{color:var(--info)}
.issue{padding:3px 0;border-bottom:1px dashed var(--bd)}.noinfo .issue.INFO{display:none}
code{background:rgba(128,128,128,.18);padding:0 4px;border-radius:3px}
pre{white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto;background:rgba(128,128,128,.12);padding:8px;border-radius:4px;font-size:12px}
a{color:var(--acc)}.hide{display:none}.muted{color:var(--info);font-size:12px}
`;

// groups: [{ group: 'status', label: 'Статус', values: ['FAIL', 'WARN'] }]; рядки мають data-<group>="значення"
export function filterBar(groups, { hideInfo = false } = {}) {
  const g = groups.filter(x => x.values.length > 1).map(({ group, values, names = {} }) =>
    `<span class="fg"><button class="on" data-group="${esc(group)}" data-value="">Усі</button>${values.map(v => `<button data-group="${esc(group)}" data-value="${esc(v)}">${esc(names[v] || v)}</button>`).join('')}</span>`).join('');
  return `<div class="filters">${g}<input type="search" id="q" placeholder="Пошук: сторінка, URL, текст проблеми…">${hideInfo ? '<label><input type="checkbox" id="noinfo"> сховати INFO</label>' : ''}<span class="shown">показано <b id="shown"></b></span></div>`;
}

export const FILTER_JS = `
(()=>{const st={},q=document.getElementById('q'),ni=document.getElementById('noinfo');
const apply=()=>{const s=(q?.value||'').trim().toLowerCase();let n=0;
document.querySelectorAll('.row').forEach(r=>{let ok=Object.entries(st).every(([g,v])=>!v||r.dataset[g]===v);
if(ok&&s)ok=(r._t??=r.textContent.toLowerCase()).includes(s);r.classList.toggle('hide',!ok);if(ok)n++});
document.getElementById('shown').textContent=n};
document.querySelectorAll('.filters [data-group]').forEach(b=>b.onclick=()=>{const g=b.dataset.group;st[g]=b.dataset.value;
document.querySelectorAll('.filters [data-group="'+g+'"]').forEach(x=>x.classList.toggle('on',x===b));apply()});
q&&q.addEventListener('input',apply);ni&&ni.addEventListener('change',()=>document.body.classList.toggle('noinfo',ni.checked));apply()})();
`;
