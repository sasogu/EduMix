#!/usr/bin/env python3
"""Smoke del modo de audio directo (el que se usa en iPhone/iPad sin Web Audio).

Comprueba que, mientras suena, se guardan la posición para «Continuar» y el
progreso del audiolibro sin esperar a que se cierre la página (iOS puede matar
la app sin avisar), y que «Al acabar el capítulo» para al final del capítulo interno de un M4B.

Uso: python3 tests/direct_mode_smoke.py [directorio]   (por defecto, el repo)
"""
import json, os, sys
from functools import partial
from http.server import ThreadingHTTPServer
import tempfile, threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from smoke import Quiet, make_wav, check  # noqa: E402
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    tmp = tempfile.mkdtemp()
    wav = os.path.join(tmp, 'tono directo.wav')
    make_wav(wav, seconds=30)
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=ROOT))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}/index.html?audio=direct'
    errors = []
    with sync_playwright() as p:
        kw = {'executable_path': '/usr/bin/chromium'} if os.path.exists('/usr/bin/chromium') else {}
        browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'], **kw)
        # Se presenta como un iPad: el modo directo solo se activa en iOS
        ipad_ua = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
        page = browser.new_context(user_agent=ipad_ua, has_touch=True).new_page()
        page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
        page.goto(url)
        page.wait_for_selector('#togglePlay')
        page.wait_for_function("(document.getElementById('appVersion')?.textContent || '').includes('audio directo')", timeout=5000)
        check(True, 'modo directo activo')

        page.click('#newPlaylist')
        page.fill('#appDialogInput', 'Directo')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('Directo')")
        page.set_input_files('#filePickerFiles', wav)
        page.wait_for_selector('#playlist li', timeout=10000)

        # Posición para «Continuar», sin pagehide
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.wait_for_timeout(7000)
        resume = page.evaluate("localStorage.getItem('edumix-resume')")
        pos = json.loads(resume)['position'] if resume else None
        check(pos is not None and pos > 1, f'posición guardada mientras suena, sin cerrar la página ({pos})')

        # Progreso del audiolibro, sin pagehide
        page.click('#toggleAudiobook')
        page.wait_for_timeout(6500)
        saved = page.evaluate("JSON.parse(localStorage.getItem('edumix-audiobook') || 'null')")
        books = list((saved or {}).get('books', {}).values())
        chapters = list(books[0].get('chapters', {}).values()) if books else []
        bpos = chapters[0].get('position') if chapters else None
        check(bool(books) and bpos and bpos > 1, f'progreso del audiolibro guardado mientras suena ({bpos})')
        page.click('#togglePlay')

        # Parar al acabar el capítulo interno de un M4B (capítulos de 10 s)
        page.click('#newPlaylist')
        page.fill('#appDialogInput', 'LibroM4B')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('LibroM4B')")
        page.click('#toggleAudiobook')
        page.set_input_files('#filePickerFiles', os.path.join(ROOT, 'tests', 'fixtures', 'libro-capitulos.m4b'))
        page.wait_for_selector('#playlist li', timeout=10000)
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.wait_for_function("!document.getElementById('chaptersDetails').hidden", timeout=5000)
        page.select_option('#sleepTimerSelect', 'end')
        page.wait_for_function("document.getElementById('togglePlay').textContent !== 'Pausar'", timeout=16000)
        page.evaluate("window.dispatchEvent(new Event('pagehide'))")
        saved = page.evaluate("JSON.parse(localStorage.getItem('edumix-audiobook'))")
        book = [b for b in saved['books'].values() if b.get('chapters')][-1]
        t = max(c['position'] for c in book['chapters'].values())
        check(9 <= t <= 10.6, f'se detiene al acabar el capítulo interno ({t} s)')

        browser.close()
    server.shutdown()
    for e in errors:
        print('ERROR', e)
    ok = not check.failed and not errors
    print('RESULTADO:', 'TODO OK' if ok else 'FALLOS')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
