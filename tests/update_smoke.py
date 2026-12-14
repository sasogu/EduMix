#!/usr/bin/env python3
"""Prueba del aviso «Actualizar»: publica una versión nueva en un servidor local
con max-age=600 (como GitHub Pages) y comprueba que el botón recarga a la nueva.

Uso: python3 tests/update_smoke.py
"""
import os, re, shutil, sys, tempfile, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright
SRC = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
root=tempfile.mkdtemp(); site=os.path.join(root,'EduMix')
shutil.copytree(SRC, site, ignore=shutil.ignore_patterns('.git','tests','test-sessions','testing-plans','docs'))
class H(SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
    def end_headers(self):
        self.send_header('Cache-Control','max-age=600')  # com GitHub Pages
        super().end_headers()
srv=ThreadingHTTPServer(('127.0.0.1',0),partial(H,directory=root)); threading.Thread(target=srv.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{srv.server_port}/EduMix/'
fails=0
CUR = re.search(r"'(\d+\.\d+\.\d+)'", open(os.path.join(SRC, 'version.js')).read()).group(1)
_maj, _min, _pat = CUR.split('.')
NEXT = f"{_maj}.{_min}.{int(_pat) + 1}"
def check(c,m):
    global fails; print(('OK   ' if c else 'FAIL ')+m); fails+=(not c)
def bump(v):
    for f in ('version.js',):
        p=os.path.join(site,f); s=open(p).read(); open(p,'w').write(re.sub(r"'\d+\.\d+\.\d+'",f"'{v}'",s))
    p=os.path.join(site,'service-worker.js'); s=open(p).read()
    open(p,'w').write(re.sub(r"(self\.EDUMIX_VERSION \|\| ')[^']*'",rf"\g<1>{v}'",s))
    # canvi visible a l'HTML per comprovar que index.html no ve de la caché HTTP
    p=os.path.join(site,'index.html'); s=open(p).read(); open(p,'w').write(s.replace('<main>',f'<main data-build="{v}">',1) if 'data-build' not in s else re.sub(r'data-build="[^"]*"',f'data-build="{v}"',s))
with sync_playwright() as p:
    kw={'executable_path':'/usr/bin/chromium'} if os.path.exists('/usr/bin/chromium') else {}
    b=p.chromium.launch(**kw); ctx=b.new_context(); pg=ctx.new_page(); errs=[]
    pg.on('pageerror',lambda e: errs.append(str(e)))
    foot=lambda: pg.evaluate("document.getElementById('appVersion').textContent")
    pg.goto(url); pg.wait_for_function("navigator.serviceWorker.controller || true")
    pg.evaluate("navigator.serviceWorker.ready"); pg.wait_for_timeout(800)
    pg.reload(); pg.wait_for_function("!!navigator.serviceWorker.controller",timeout=10000)
    v0=foot(); check(CUR in v0, f'versió inicial {v0!r}')
    check(pg.locator('.sw-update-notice').count()==0,'sense avís al primer ús')
    bump(NEXT)
    pg.reload(); pg.wait_for_selector('.sw-update-notice',timeout=15000)
    check(True,'apareix l\'avís d\'actualització')
    pg.wait_for_timeout(1500)  # el worker nou ja s'ha activat sol (skipWaiting)
    with pg.expect_navigation(timeout=10000):
        pg.click(".sw-update-notice button:has-text('Actualizar')")
    pg.wait_for_selector('#appVersion'); pg.wait_for_timeout(500)
    check(NEXT in foot(), f'després de prémer: {foot()!r}')
    check(pg.evaluate("document.querySelector('main').dataset.build")==NEXT,'index.html nou (no de la caché HTTP)')
    check(pg.locator('.sw-update-notice').count()==0,'l\'avís no torna a eixir')
    check(not errs, f'sense errors JS {errs[:2]}')
    b.close()
sys.exit(1 if fails else 0)
