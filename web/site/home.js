const $ = s=>document.querySelector(s)
const root = document.documentElement
$('dialog').onclose=()=>{ if($('dialog').returnValue==='reset') {
  history.replaceState(null,'','#demo')
  location.reload()
}}
// Both panes share one take. Play only the most visible recording.
const reduced=matchMedia('(prefers-reduced-motion: reduce)')
const films=Array.from(document.querySelectorAll('.reel'),figure=>{
  const video=figure.querySelector('video')
  const button=figure.querySelector('.motion')
  const item={name:figure.dataset.shot, video, button, paused:reduced.matches}
  const label=button.getAttribute('aria-label').slice(5)
  function update(){
    button.textContent=video.paused?'Play':'Pause'
    button.setAttribute('aria-label',button.textContent+' '+label)
  }
  video.onplay=video.onpause=update
  video.onloadeddata=()=>checkVisibility()
  button.onclick=()=>{
    item.paused=!video.paused
    checkVisibility(item)
  }
  return item
})
function checkVisibility(preferred){
  let active=null
  let best=0
  if(!document.hidden && !root.classList.contains('expanded')){
    for(const item of films){
      const box=item.video.getBoundingClientRect()
      const key=item.name+(root.dataset.theme==='arcade-dark'?'-night':'-day')
      if(box.bottom>-300 && box.top<innerHeight+300 && item.key!==key){
        item.key=key
        const video=item.video
        video.poster='/clips/'+key+'.jpg'
        video.preload='auto'
        video.src='/clips/'+key+(video.canPlayType('video/webm; codecs="vp9"')?'.webm':'.mp4')
      }
      const visible=(Math.min(innerHeight,box.bottom)-Math.max(0,box.top))/Math.min(innerHeight,box.height)
      if(visible>0 && preferred===item){active=item;break}
      if(visible>best && visible>=0.45){active=item;best=visible}
    }
  }
  for(const item of films){
    const video=item.video
    if(item!==active || item.paused) video.pause()
    else if(video.paused && video.readyState>=2) video.play().catch(error=>{
      if(error.name==='NotAllowedError')item.paused=true
    })
  }
}
reduced.onchange=()=>{for(const item of films)item.paused=reduced.matches;checkVisibility()}
document.addEventListener('visibilitychange',checkVisibility)
addEventListener('scroll',checkVisibility,{passive:true})
addEventListener('resize',checkVisibility)
document.addEventListener('arcade-theme',checkVisibility)
checkVisibility()
const initial='harbor.bdtalk'
async function start(){
  const {mount}=await import('/demo.js')
  const reset=document.createElement('button')
  reset.textContent='Reset'
  reset.onclick=()=>$('dialog').showModal()
  const caption=$('.caption span:last-child')
  const hint=caption.innerHTML
  let selectGreeting=false
  function opened(path){
    if(path==='fares.csv') caption.innerHTML='Set the price above 8, then <button id="return">try buying a ticket</button>.'
    else caption.innerHTML=hint
    if(selectGreeting && path===initial) editFirstLine()
    selectGreeting=false
  }
  const expand=document.createElement('button')
  expand.textContent='Expand'
  const ws=await mount($('#app'),[reset,expand],opened)
  const {hasFile,EditorView}=ws
  function resize(full){
    $('#demo').classList.toggle('full',full)
    expand.textContent=full?'Exit':'Expand'
    root.classList.toggle('expanded',full)
    checkVisibility()
    for(const el of document.querySelectorAll('.mast,.site>section:not(#demo),.caption,.resources,footer')) el.inert=full
  }
  expand.onclick=()=>resize(!root.classList.contains('expanded'))
  addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&!$('dialog').open&&!$('.files-open')&&!$('.cm-search')){
      if(!$('.panel').hidden) $('.panel-head button').click()
      else if(root.classList.contains('expanded')) resize(false)
    }
  })
  const play=$('.filebar button[title^="Play this"]')
  const box=$('.talk-play')
  const stage=$('.stage')
  const announce=document.createElement('span')
  announce.setAttribute('role','status')
  announce.className='sr-only'
  $('#demo').append(announce)
  new MutationObserver(()=>{
    const spoken=box.querySelector('.talk-play-text,.talk-play-end')
    if(spoken) announce.textContent=spoken.textContent
  }).observe(box,{childList:true})
  function go(path){
    $('.files-open .close-files')?.click()
    $('.panel-head button')?.click()
    ws.navigate(path)
  }
  function clearSearch(){
    const field=$('.file-filter')
    if(field?.value){field.value='';field.dispatchEvent(new Event('input'))}
  }
  function showPrice(){
    clearSearch()
    if(hasFile('fares.csv'))go('fares.csv')
    else $('dialog').showModal()
    $('#demo').scrollIntoView({block:'center'})
    requestAnimationFrame(()=>$('.grid input[data-row="1"][data-column="1"]')?.select())
  }
  function editFirstLine(){
      const editor=$('.cm-editor')
      if(editor){
        const view=EditorView.findFromDOM(editor)
        for(let n=1;n<=view.state.doc.lines;n++){
          const line=view.state.doc.line(n)
          const at=line.text.indexOf(': ')
          if(at<0) continue
          view.dispatch({selection:{anchor:line.from+at+2,head:line.to},scrollIntoView:true})
          break
        }
        view.focus()
        if(!play.hidden&&box.hidden) play.click()
      }
      $('#demo').scrollIntoView({block:'center'})
  }
  return action=>{
    if(action==='try-price'||action==='fares') return showPrice()
    if(action==='try-doc'){clearSearch();if(hasFile('design.md'))go('design.md');else $('dialog').showModal();$('#demo').scrollIntoView({block:'center'});return}
    if(action==='return' && hasFile(initial)){clearSearch();go(initial);$('#demo').scrollIntoView({block:'center'});return}
    clearSearch()
    $('.panel-head button')?.click()
    const link=$('.row-main[title="harbor.bdtalk"]')
    if(!link) {
      $('#demo').scrollIntoView({block:'center'})
      $('dialog').showModal()
      return
    }
    if(link.closest('.current') && stage.querySelector('[contenteditable=true]')) return editFirstLine()
    selectGreeting=true
    go(initial)
  }
}
let ready
function load(){
  return ready??=start().catch(error=>{
    console.error(error)
    $('#app').innerHTML='<p class="loading">Couldn’t load the demo. <a href="/#demo" id="reload">Reload</a> or <a href="/app">open the app</a>.</p>'
    $('#reload').onclick=()=>location.reload()
  })
}
const observer=new IntersectionObserver(entries=>{
  if(entries.some(e=>e.isIntersecting)){observer.disconnect();load()}
},{rootMargin:'500px'})
observer.observe($('#demo'))
document.addEventListener('click',async event=>{
  if(!['try','try-price','try-doc','fares','return'].includes(event.target.id))return
  event.preventDefault()
  const run=await load()
  run?.(event.target.id)
})
