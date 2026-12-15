import {applyTheme,currentTheme,saveTheme} from '../src/palette.ts';

function refresh(mode=currentTheme().mode) {
  const dark=applyTheme({family:'arcade',mode});
  const button=document.querySelector('#mode');
  if (!button) return;
  button.hidden=false;
  button.setAttribute('aria-pressed',String(dark));
  button.textContent=dark?'☀':'☾';
  button.title=dark?'Light mode':'Dark mode';
  button.onclick=()=>{
    const next=dark?'light':'dark';
    saveTheme({...currentTheme(),mode:next});
    refresh(next);
  };
  document.dispatchEvent(new Event('arcade-theme'));
}
refresh();
addEventListener('DOMContentLoaded',()=>refresh());
addEventListener('storage',()=>refresh());
matchMedia('(prefers-color-scheme: dark)').onchange=()=>refresh();

// Links to a project made before the app moved to /app still open it.
if (location.hash.startsWith('#/p/')) location.replace('/app' + location.hash);

// Documentation: on a narrow screen the contents start folded away, and on any screen the section being read is marked in them.
addEventListener('DOMContentLoaded', () => {
  const side = document.querySelector('.side');
  if (!side) return;
  const small=matchMedia('(max-width: 900px)');
  small.onchange=()=>{side.open=!small.matches};
  side.open=!small.matches;
  side.addEventListener('click', (event) => { if (event.target.closest('.sections a') && matchMedia('(max-width: 900px)').matches) side.open = false; });
  const links = new Map([...side.querySelectorAll('.sections a')].map((a) => [a.getAttribute('href').slice(1), a]));
  const heads = [...links.keys()].map((id) => document.getElementById(id)).filter(Boolean);
  const mark = () => {
    let now = heads[0];
    for (const head of heads) if (head.getBoundingClientRect().top < 120) now = head;
    for (const [id, a] of links) a.classList.toggle('here', now && id === now.id);
  };
  addEventListener('scroll', mark, { passive: true });
  mark();
});
