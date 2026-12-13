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
        pg.click('#newPlaylist'); pg.fill('#appDialogInput',name); pg.click('#appDialogConfirm')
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
    OUT and pg.screenshot(path=os.path.join(OUT,'compact-ipad.png'))
    pg.reload(); pg.wait_for_selector('#togglePlay'); pg.wait_for_timeout(500)
    check(ev("document.body.classList.contains('is-compact')"),'es recorda en recarregar')
    pg.set_viewport_size({'width':390,'height':780}); pg.wait_for_timeout(300)
    OUT and pg.screenshot(path=os.path.join(OUT,'compact-mobil.png'))
    r=ev("document.getElementById('nowPlayingSection').getBoundingClientRect().bottom")
    check(abs(r-780)<2,f'mòbil: mini-player a baix ({r})')
    pg.set_viewport_size({'width':1180,'height':820})
    pg.click('#compactToggle')
    OUT and pg.screenshot(path=os.path.join(OUT,'normal.png'))
    check(not ev("document.body.classList.contains('is-compact')") and ev("getComputedStyle(document.getElementById('addSection')).display")!='none','torna a la vista completa')
    check(not errs, f'sense errors JS {errs[:2]}')
    br.close()
sys.exit(1 if fails else 0)
