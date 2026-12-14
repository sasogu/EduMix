#!/usr/bin/env python3
"""Prueba de la vista compacta con Playwright.

Uso: python3 tests/compact_smoke.py [carpeta_capturas]
"""
import math, os, struct, sys, tempfile, threading, wave
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = sys.argv[1] if len(sys.argv) > 1 else None  # carpeta opcional para capturas
class Q(SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
tmp=tempfile.mkdtemp()
def mk(name, secs=20):
    path=os.path.join(tmp,name)
    with wave.open(path,'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000)
        w.writeframes(b''.join(struct.pack('<h',int(6000*math.sin(2*math.pi*440*i/8000))) for i in range(8000*secs)))
    return path
larga=[mk(f'Larga {i}.wav', 12) for i in range(1, 7)]
a=mk('Tema A uno.wav'); b2=mk('Tema A dos con un nombre bastante largo para ver el recorte.wav'); c=mk('Tema B.wav')
srv=ThreadingHTTPServer(('127.0.0.1',0),partial(Q,directory=ROOT)); threading.Thread(target=srv.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{srv.server_port}/index.html'
fails=0
def check(cond,m):
    global fails; print(('OK   ' if cond else 'FAIL ')+m); fails+=(not cond)
with sync_playwright() as p:
    kw={'executable_path':'/usr/bin/chromium'} if os.path.exists('/usr/bin/chromium') else {}
    br=p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'],**kw)
    ctx=br.new_context(viewport={'width':1180,'height':820}, service_workers='block'); pg=ctx.new_page(); errs=[]
    pg.on('pageerror',lambda e: errs.append(str(e)))
    pg.goto(url); pg.wait_for_selector('#togglePlay')
    def newlist(name):
        # en vista compacta el botó està amagat: es prem per JS
        pg.evaluate("document.getElementById('newPlaylist').click()"); pg.fill('#appDialogInput',name); pg.click('#appDialogConfirm')
        pg.wait_for_function(f"document.getElementById('playlistPickerLabel').textContent.includes('{name}')")
    newlist('Música A'); pg.set_input_files('#filePickerFiles',[a,b2]); pg.wait_for_function("document.querySelectorAll('#playlist li').length===2")
    newlist('Música B'); pg.set_input_files('#filePickerFiles',[c]); pg.wait_for_function("document.querySelectorAll('#playlist li').length===1")
    ev=pg.evaluate
    check(ev("document.getElementById('compactTabs').hidden"),'pestanyes amagades en vista normal')
    pg.click('#compactToggle')
    check(ev("document.body.classList.contains('is-compact')"),'activa la vista compacta')
    check(ev("getComputedStyle(document.getElementById('addSection')).display")=='none','amaga seccions secundàries')
    tabs=lambda: ev("[...document.querySelectorAll('#compactTabs .compact-tab')].map(b=>b.textContent)")
    check(tabs()==['Música B'],f'sense fixades només ix l\'activa: {tabs()}')
    pg.click('#compactTabs [data-action=pin]')
    check(ev("JSON.parse(localStorage.getItem('edumix-pinned-playlists')).length")==1,'fixa la llista')
    # anar a Música A amb «Més…»
    pg.click('#compactTabs [data-action=more]')
    check(ev("!document.getElementById('playlistSheet').hidden"),'«Más…» obri el selector')
    pg.click("#playlistSheetList .playlist-sheet-item:has-text('Música A')")
    pg.wait_for_function("document.querySelectorAll('#playlist li').length===2")
    pg.click('#compactTabs [data-action=pin]')
    check(tabs()==['Música A','Música B'] or tabs()==['Música B','Música A'],f'dues fixades: {tabs()}')
    pg.click('#togglePlay'); pg.wait_for_function("document.getElementById('togglePlay').textContent==='Pausar'",timeout=10000)
    pg.click("#compactTabs .compact-tab:has-text('Música B')")
    pg.wait_for_function("document.querySelectorAll('#playlist li').length===1")
    playing=ev("[...document.querySelectorAll('#compactTabs .compact-tab')].filter(b=>b.querySelector('.compact-tab-playing')).map(b=>b.textContent)")
    check(len(playing)==1 and 'Música A' in playing[0], f'▶ a la llista que sona mentre mire una altra: {playing}')
    check(ev("document.getElementById('togglePlay').textContent")=='Pausar','la reproducció continua en canviar de pestanya')
    ev("document.querySelector('main').style.minHeight='3000px'")
    ev("window.scrollTo(0, 1200)"); pg.wait_for_timeout(200)
    check(abs(ev("document.getElementById('nowPlayingSection').getBoundingClientRect().top"))<2,'reproductor fix a dalt en fer scroll')
    ev("document.querySelector('main').style.minHeight=''; window.scrollTo(0,0)")
    pg.click("#compactTabs .compact-tab:has-text('Música A')"); pg.wait_for_timeout(400)
    # Columna «A continuación»
    check(ev("getComputedStyle(document.getElementById('queueSection')).display")!='none' and ev("!document.getElementById('upNext').hidden"),'columna visible en pantalla ampla')
    newlist('Larga'); pg.set_input_files('#filePickerFiles',larga); pg.wait_for_function("document.querySelectorAll('#playlist li').length===6")
    pg.wait_for_function("[...document.querySelectorAll('#playlist .track-duration')].every(e=>e.textContent==='0:12')",timeout=10000)
    dur=ev("[...document.querySelectorAll('#playlist .track-duration')].map(e=>[e.textContent,getComputedStyle(e).display])")
    check(len(dur)==6 and all(d[0]=='0:12' and d[1]!='none' for d in dur), f'durada visible a cada fila: {dur[:2]}')
    row=ev("(()=>{const r=document.querySelector('#playlist li .track-duration').getBoundingClientRect(), a=document.querySelector('#playlist li .track-actions').getBoundingClientRect(); return a.left-r.right})()")
    check(0<=row<40, f'durada just abans dels botons ({row:.0f}px)')
    titles=lambda: ev("[...document.querySelectorAll('#upNextList .up-next-label')].map(e=>e.textContent)")
    pg.click('#playlist li:nth-child(1) [data-action=play]')
    pg.wait_for_function("document.getElementById('togglePlay').textContent==='Pausar'",timeout=10000)
    pg.wait_for_function("document.querySelectorAll('#upNextList li').length===5",timeout=5000)
    t=titles(); check(len(t)==5 and 'Larga 2' in t[0] and 'Larga 6' in t[4], f'les 5 següents en ordre: {t}')
    # una pista a la cua: després d'ella la llista continua des d'ella
    pg.click('#playlist li:nth-child(4) [data-action=queue-next]'); pg.wait_for_timeout(200)
    check(ev("document.querySelectorAll('#queueList li').length")==1,'la cua es veu a la columna')
    t=titles(); check(t and 'Larga 5' in t[0] and not any('Larga 4' in x for x in t), f'després de la cua: {t}')
    side=ev("[...document.querySelectorAll('#compactTabs .compact-side-toggle')].map(b=>getComputedStyle(b).display)")
    check(side==['none'], f'botó «Cola» amagat en pantalla ampla {side}')
    check(any('Cola (1)' in x for x in ev("[...document.querySelectorAll('#compactTabs button')].map(b=>b.textContent)")),'el botó «Cola» mostra quantes n\'hi ha')
    pg.click('#queueClear'); pg.wait_for_timeout(200)
    pg.click('#upNextList li:nth-child(3) button')
    pg.wait_for_function("document.getElementById('nowPlaying').textContent.includes('Larga 4')",timeout=10000)
    check(True,'clic a «Después» reprodueix eixa pista')
    t=titles(); check(t and 'Larga 5' in t[0], f'la llista s\'actualitza en canviar de pista: {t}')
    shuffle_before=t
    pg.click('#shuffleToggle'); pg.wait_for_timeout(300)
    t=titles(); check(len(t)==5 and not any('Larga 4' in x for x in t), f'aleatori: 5 de les altres, sense la que sona: {t}')
    OUT and pg.screenshot(path=os.path.join(OUT,'compact-ipad.png'))
    pg.click('#shuffleToggle')
    pg.reload(); pg.wait_for_selector('#togglePlay'); pg.wait_for_timeout(500)
    check(ev("document.body.classList.contains('is-compact')"),'es recorda en recarregar')
    pg.set_viewport_size({'width':390,'height':780}); pg.wait_for_timeout(300)
    OUT and pg.screenshot(path=os.path.join(OUT,'compact-mobil.png'))
    r=ev("document.getElementById('nowPlayingSection').getBoundingClientRect().bottom")
    check(abs(r-780)<2,f'mòbil: mini-player a baix ({r})')
    disp=lambda i: ev(f"getComputedStyle(document.getElementById('{i}')).display")
    check(disp('queueSection')=='none' and disp('playlist')!='none','mòbil: per defecte, la llista')
    mob=ev("(()=>{const e=document.querySelector('#playlist li .track-duration'), a=document.querySelector('#playlist li .track-actions'); return [e.textContent, getComputedStyle(e).display, a.getBoundingClientRect().left-e.getBoundingClientRect().right]})()")
    check(mob[0]=='0:12' and mob[1]!='none' and 0<=mob[2]<40, f'mòbil: durada alineada a la dreta {mob}')
    pg.click('#compactTabs .compact-side-toggle'); pg.wait_for_timeout(200)
    check(disp('queueSection')!='none' and disp('playlist')=='none','mòbil: «Cola» mostra la columna')
    OUT and pg.screenshot(path=os.path.join(OUT,'compact-mobil-cola.png'))
    pg.click('#compactTabs .compact-side-toggle'); pg.wait_for_timeout(200)
    check(disp('queueSection')=='none' and disp('playlist')!='none','mòbil: «Lista» torna a la llista')
    pg.set_viewport_size({'width':1180,'height':820})
    pg.click('#compactToggle')
    OUT and pg.screenshot(path=os.path.join(OUT,'normal.png'))
    check(not ev("document.body.classList.contains('is-compact')") and ev("getComputedStyle(document.getElementById('addSection')).display")!='none','torna a la vista completa')
    check(all(d=='none' for d in ev("[...document.querySelectorAll('#playlist .track-duration')].map(e=>getComputedStyle(e).display)")),'vista completa: sense durada duplicada')
    check(not errs, f'sense errors JS {errs[:2]}')
    br.close()
sys.exit(1 if fails else 0)
