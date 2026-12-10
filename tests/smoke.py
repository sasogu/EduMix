#!/usr/bin/env python3
"""Smoke test de EduMix con Playwright (Python) y un servidor estático local.

Uso: python3 tests/smoke.py   (requiere `pip install playwright` y un Chromium)
"""
import math, os, shutil, struct, sys, tempfile, threading, wave
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


def make_wav(path, seconds=30):
    rate = 8000
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes(b''.join(struct.pack('<h', int(8000 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(rate * seconds)))


def check(cond, msg):
    print(('OK   ' if cond else 'FAIL ') + msg)
    if not cond:
        check.failed += 1
check.failed = 0


def main():
    tmp = tempfile.mkdtemp()
    wav = os.path.join(tmp, 'tono de prueba.wav')
    make_wav(wav)
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Quiet, directory=ROOT))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}/index.html'
    errors = []
    with sync_playwright() as p:
        kw = {'executable_path': '/usr/bin/chromium'} if os.path.exists('/usr/bin/chromium') else {}
        browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required'], **kw)
        ctx = browser.new_context()
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
        page.on('console', lambda m: m.type == 'error' and errors.append(f'console: {m.text} @ {m.location.get("url", "")}'))
        page.goto(url)
        page.wait_for_selector('#togglePlay')

        # Tema y barra de módulos
        page.click('#themeToggle')
        check(page.evaluate("document.documentElement.getAttribute('data-theme')") in ('dark', 'light'), 'cambio de tema')
        page.evaluate("localStorage.removeItem('edumix-theme')")
        n_toolbars = page.locator('.module-toolbar').count()
        check(n_toolbars >= 3, f'barras de módulos ({n_toolbars})')
        first_collapse = page.locator('.module-toolbar-btn').nth(2)
        first_collapse.click()
        check(page.locator('section.module-card.is-collapsed').count() == 1, 'plegar un módulo')
        first_collapse.click()

        # Listas: crear y renombrar
        page.click('#newPlaylist')
        page.fill('#appDialogInput', 'Prueba smoke')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('Prueba smoke')")
        check(True, 'crear lista')
        page.click('#renamePlaylist')
        page.fill('#appDialogInput', 'Smoke 2')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('Smoke 2')")
        check(True, 'renombrar lista')

        # Pista local
        page.set_input_files('#filePickerFiles', wav)
        page.wait_for_selector('#playlist li', timeout=10000)
        check(page.locator('#playlist li').count() == 1, 'añadir pista local')

        # Reproducir 7 s y recargar: debe ofrecer continuar
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        check(True, 'reproducir')
        title = page.evaluate("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title")
        check(title == 'tono de prueba', f'Media Session con el título de la pista ({title!r})')
        page.wait_for_timeout(7500)
        page.click('#togglePlay')
        page.evaluate("window.dispatchEvent(new Event('pagehide'))")
        resume = page.evaluate("localStorage.getItem('edumix-resume')")
        check(bool(resume), 'posición guardada en localStorage')
        page.reload()
        page.wait_for_selector('#togglePlay')
        try:
            page.wait_for_function("document.getElementById('nowPlaying').textContent.startsWith('Continuar:')", timeout=5000)
        except Exception:
            print('DEBUG', page.inner_text('#nowPlaying'), page.evaluate("localStorage.getItem('edumix-resume')"), page.evaluate("JSON.parse(localStorage.getItem('edumix-playlist')).activePlaylistId"), page.locator('#playlist li').count())
            raise
        check(True, 'tras recargar ofrece «Continuar»')

        # Temporizador de sueño
        page.select_option('#sleepTimerSelect', '15')
        check('15 min' in page.inner_text('#sleepTimerStatus'), 'temporizador de sueño activado')
        page.select_option('#sleepTimerSelect', '0')
        check(page.inner_text('#sleepTimerStatus').strip() == '', 'temporizador cancelado')

        # Audiolibro: marcar la lista, saltos, marcador, velocidad por libro y progreso
        page.click('#toggleAudiobook')
        check(page.evaluate("!document.getElementById('skipBack').hidden && !document.getElementById('audiobookPanel').hidden"), 'audiolibro: controles visibles')
        check(page.evaluate("document.getElementById('shuffleToggle').disabled"), 'audiolibro: aleatorio desactivado')
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.evaluate("document.getElementById('speedSlider').value = '2'; document.getElementById('speedSlider').dispatchEvent(new Event('input'))")
        check(page.evaluate("document.getElementById('speedSlider').max") == '3', 'audiolibro: velocidad hasta 3×')
        page.click('#skipBack')
        page.wait_for_timeout(300)
        page.click('#addBookmark')
        page.fill('#appDialogInput', 'nota')
        page.click('#appDialogConfirm')
        check(page.locator('#bookmarksList li').count() == 1, 'audiolibro: marcador añadido')
        page.evaluate("window.dispatchEvent(new Event('pagehide'))")
        saved = page.evaluate("JSON.parse(localStorage.getItem('edumix-audiobook'))")
        book = next(iter(saved['books'].values()))
        check(book['rate'] == 2 and len(book['bookmarks']) == 1 and book['trackId'], 'audiolibro: progreso, velocidad y marcador guardados')
        page.click('#toggleAudiobook')
        check(page.evaluate("document.getElementById('skipBack').hidden && document.getElementById('speedSlider').max") == '1.5' or page.evaluate("document.getElementById('speedSlider').max") == '1.5', 'audiolibro: se desmarca y vuelve la velocidad normal')

        # Audiolibro de un solo archivo con capítulos internos (M4B)
        page.click('#newPlaylist')
        page.fill('#appDialogInput', 'LibroM4B')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('LibroM4B')")
        page.click('#toggleAudiobook')
        page.set_input_files('#filePickerFiles', os.path.join(ROOT, 'tests', 'fixtures', 'libro-capitulos.m4b'))
        page.wait_for_selector('#playlist li', timeout=10000)
        page.wait_for_function("!document.getElementById('chaptersDetails').hidden || document.querySelectorAll('#playlist li').length", timeout=5000)
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.wait_for_function("!document.getElementById('chaptersDetails').hidden", timeout=5000)
        check(page.inner_text('#chaptersCount') == '3', 'm4b: 3 capítulos internos detectados')
        page.click('#nextTrack')
        page.wait_for_timeout(300)
        page.evaluate("window.dispatchEvent(new Event('pagehide'))")
        books = page.evaluate("JSON.parse(localStorage.getItem('edumix-audiobook')).books")
        positions = [c['position'] for bk in books.values() for c in bk['chapters'].values()]
        check(any(10 <= x <= 12 for x in positions), f'm4b: «siguiente» salta al capítulo 2 (posiciones {positions})')

        # Temporizador «al acabar el capítulo»: estando en el capítulo 2 (10–20 s), se para en el 20
        if page.inner_text('#togglePlay') != 'Pausar':
            page.click('#togglePlay')
            page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.select_option('#sleepTimerSelect', 'end')
        check('capítulo' in page.inner_text('#sleepTimerStatus'), 'temporizador: «al acabar el capítulo» activo')
        # Los reproductores no están en el DOM: se espera a que el capítulo 2 llegue a su fin (≈ 9 s)
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Reproducir'", timeout=15000)
        page.evaluate("window.dispatchEvent(new Event('pagehide'))")
        books = page.evaluate("JSON.parse(localStorage.getItem('edumix-audiobook')).books")
        positions = [c['position'] for bk in books.values() for c in bk['chapters'].values()]
        check(any(19 <= x <= 21 for x in positions), f'temporizador: se para al final del capítulo 2 (posiciones {positions})')
        check(page.inner_text('#sleepTimerStatus').strip() == '', 'temporizador: se desactiva tras pararse')

        # Eliminar la lista (limpieza + comprobación)
        page.click('#deletePlaylist')
        page.click('#appDialogConfirm')
        page.wait_for_function("!document.getElementById('playlistPickerLabel').textContent.includes('Smoke 2')")
        check(True, 'eliminar lista')

        # Cola de reproducción
        page.evaluate("localStorage.clear()")
        qfiles = []
        for name in ('cola1', 'cola2', 'cola3'):
            path = os.path.join(tmp, name + '.wav')
            make_wav(path, 4)
            qfiles.append(path)
        page.click('#newPlaylist')
        page.fill('#appDialogInput', 'ListaCola')
        page.click('#appDialogConfirm')
        page.wait_for_function("document.getElementById('playlistPickerLabel').textContent.includes('ListaCola')")
        page.set_input_files('#filePickerFiles', qfiles)
        page.wait_for_function("document.querySelectorAll('#playlist li').length === 3")
        rows = page.locator('#playlist li')
        rows.nth(2).locator('button[data-action="queue-add"]').click()
        rows.nth(1).locator('button[data-action="queue-add"]').click()
        check(page.locator('#queueList li').count() == 2, 'cola: dos pistas añadidas')
        check('cola' in page.inner_text('#queueList li:nth-child(1)') and page.inner_text('#queueCount') == '2', 'cola: contador y listado')
        page.locator('#queueList li').nth(1).locator('button[data-queue-action="up"]').click()
        first_after_move = page.inner_text('#queueList li:nth-child(1)')
        rows = page.locator('#playlist li')
        rows.nth(0).locator('button[data-action="play"]').click()
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.click('#nextTrack')
        page.wait_for_function("document.getElementById('queueList').children.length === 1 && document.getElementById('nowPlaying').textContent !== 'cola1'", timeout=8000)
        now = page.inner_text('#nowPlaying')
        check(now in first_after_move, f'cola: «Siguiente» toma la primera de la cola ({now!r})')
        page.click('#queueClear')
        check(page.locator('#queueList li').count() == 0 and page.is_visible('#queueEmpty'), 'cola: vaciar')
        page.click('#togglePlay')

        # Cambio de lista mientras suena: la nueva lista debe tomar el relevo y actualizar título y Media Session
        extra = []
        for name, secs, freq in (('cancion A1', 5, 440), ('cancion A2', 5, 550), ('tema B1', 6, 660), ('tema B2', 6, 770)):
            path = os.path.join(tmp, name + '.wav')
            make_wav(path, secs)
            extra.append(path)

        def new_list(name, files):
            page.click('#newPlaylist')
            page.fill('#appDialogInput', name)
            page.click('#appDialogConfirm')
            page.wait_for_function("t => document.getElementById('playlistPickerLabel').textContent.includes(t)", arg=name)
            page.set_input_files('#filePickerFiles', files)
            page.wait_for_function("document.querySelectorAll('#playlist li').length === 2")

        new_list('ListaA', extra[:2])
        new_list('ListaB', extra[2:])
        opts = page.evaluate("Array.from(document.querySelectorAll('#playlistPicker option')).map(o => [o.value, o.textContent])")
        pick = lambda txt: page.select_option('#playlistPicker', [v for v, t in opts if txt in t][0])
        pick('ListaA')
        page.wait_for_timeout(300)
        page.click('#togglePlay')
        page.wait_for_function("document.getElementById('togglePlay').textContent === 'Pausar'", timeout=10000)
        page.wait_for_timeout(1000)
        pick('ListaB')
        page.wait_for_function("document.getElementById('nowPlaying').textContent.includes('cambiando lista')", timeout=3000)
        check(True, 'cambio de lista: se avisa «(cambiando lista...)» y sigue la pista actual')
        page.wait_for_function("document.getElementById('nowPlaying').textContent.startsWith('tema B')", timeout=12000)
        ms_title = page.evaluate("navigator.mediaSession.metadata && navigator.mediaSession.metadata.title")
        check(ms_title and ms_title.startswith('tema B'), f'cambio de lista: toma el relevo la nueva lista ({ms_title!r})')
        page.click('#togglePlay')

        # Offline: el service worker debe servir la app completa
        page.evaluate("navigator.serviceWorker.ready.then(() => 1)")
        page.wait_for_function("navigator.serviceWorker.controller !== null || true")
        page.reload()
        page.wait_for_function("navigator.serviceWorker.controller !== null", timeout=10000)
        names = page.evaluate("caches.keys().then(async ks => { const c = await caches.open(ks[0]); return (await c.keys()).map(r => new URL(r.url).pathname); })")
        check(any(n.endswith('dropbox-sync.js') for n in names) and any(n.endswith('webdav-sync.js') for n in names),
              'caché contiene los módulos de sincronización')
        ctx.set_offline(True)
        page.reload()
        page.wait_for_selector('#togglePlay', timeout=10000)
        check(True, 'arranca sin conexión')
        # Se ignoran fallos de recursos externos (p. ej. MusicBrainz sin conexión)
        offline_errors = [e for e in errors if 'ERR_INTERNET_DISCONNECTED' not in e and not ('Failed to load resource' in e and '@ http://127.0.0.1' not in e)]
        ctx.set_offline(False)

        check(not offline_errors, 'sin errores de consola/JS' + (': ' + '; '.join(offline_errors[:3]) if offline_errors else ''))
        browser.close()
    shutil.rmtree(tmp, ignore_errors=True)
    server.shutdown()
    print('\nRESULTADO:', 'FALLO' if check.failed else 'TODO OK')
    sys.exit(1 if check.failed else 0)


if __name__ == '__main__':
    main()
