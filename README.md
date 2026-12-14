# EduMix — Mezcla, organiza y reproduce tus audios

EduMix es una app web (PWA) para organizar, reproducir y mezclar tus audios con listas de reproducción, fundidos suaves, portada de carátulas, valoración por estrellas y sincronización opcional con Dropbox.

Puedes usarla totalmente en local (sin nube) o activar la sincronización para mantener tus listas y archivos entre dispositivos.

---

## Funcionalidades principales

- Listas de reproducción múltiples
  - Crear, renombrar, eliminar y vaciar listas.
  - Selector para cambiar de lista activa.
  - Almacenamiento por lista en Dropbox: cada lista se guarda en `/Playlists/<nombre>.json` y los ajustes globales en `/Playlists/_settings.json` (reduce colisiones y diffs).

- Gestión de pistas
  - Añadir archivos locales (carpetas completas) y conservarlos en el navegador (IndexedDB) para usarlos sin conexión.
  - Reordenar por arrastrar y soltar.
  - Renombrar y eliminar pistas.
  - Valoración por estrellas (1–5) por pista.
  - Completar automáticamente artista/álbum: primero lee etiquetas ID3 y, si faltan datos, consulta MusicBrainz con peticiones espaciadas.
  - Marca favoritas con el corazón y consúltalas en la lista automática “Favoritas ⭐”.
  - **Copiar / mover selección**: tras seleccionar pistas con los checkboxes (o “Seleccionar todo”), los botones “Copiar a…” y “Mover a…” permiten enviarlas a otra lista. Copiar mantiene las pistas en la lista original; mover las elimina de ella. Ambos omiten pistas que ya existen en el destino e informan del resultado.
  - **Detección de pistas duplicadas**: el botón ⊜ busca en todas las listas manuales pistas repetidas por nombre de archivo idéntico o por nombre + duración similar (±2 s). Muestra un panel donde puedes escuchar cada versión y elegir cuál conservar, o ignorar el grupo si no son duplicadas reales.

- Reproducción y mezcla
  - Cola de reproducción: «⏭ Reproducir a continuación» y «☰ Añadir al final de la cola» en cada pista; panel con subir/bajar/quitar y vaciar. Tiene prioridad sobre el bucle y el aleatorio, solo vale para la lista activa y no se guarda entre sesiones.
  - Fundido configurable entre pistas.
  - Repetición automática de la pista actual (loop).
  - Reproducción aleatoria (shuffle) sin repetición hasta agotar la cola.
  - Control de velocidad de 0,5× a 1,5× con pasos de 0,01 y botón de reset (1×).

- Audiolibros (📖)
  - Marca cualquier lista como audiolibro con el botón 📖: cada pista pasa a ser un capítulo.
  - Recuerda la posición de **cada capítulo** y el capítulo actual (se guarda en el dispositivo); muestra «% escuchado» y «✓ escuchado» en la lista y un resumen del libro.
  - Saltos de ⟲ 15 s / 30 s ⟳ (también desde la pantalla de bloqueo), velocidad propia por libro de 0,5× a 3× y marcadores con nota.
  - Sin fundido entre capítulos, y aleatorio y bucle desactivados.
  - **Sincronización**: la marca de audiolibro va en cada lista y el progreso, la velocidad y los marcadores viajan en `_settings.json` (Dropbox/WebDAV). Se fusiona por capítulo (gana lo más reciente) y los marcadores se unen; al pulsar «Reproducir» continúa por el capítulo donde lo dejaste en cualquier dispositivo.
  - **Capítulos internos**: lee los capítulos de archivos `.m4b`/`.m4a` (átomo `chpl`) y de MP3 con tramas ID3 `CHAP`; panel «📑 Capítulos», y anterior/siguiente (también desde la pantalla de bloqueo) saltan de capítulo dentro del archivo. No se leen las pistas de capítulos de QuickTime.
  - Las carpetas se importan ordenadas por nombre (orden natural: `2` antes que `10`).
  - **Continuar en otro dispositivo**: el progreso se sincroniza aunque la sincronización automática esté desactivada — 15 s después de cada cambio, al pausar, al salir de la app y al volver. Al pulsar «Reproducir» (también desde la pantalla de bloqueo) primero trae el progreso de los otros dispositivos (máx. 3 s) y, si allí avanzaste, continúa desde ese punto.
  - **Retroceso al reanudar**: tras una pausa vuelve unos segundos atrás para recuperar el hilo (3 s si pasaron más de 30 s, 10 s si más de 5 min, 20 s si más de 1 h).
  - **Temporizador «Al acabar el capítulo»** (🌙): con capítulos internos se detiene al empezar el siguiente; si no, al acabar la pista, y deja preparado el capítulo siguiente.
  - Un capítulo se da por escuchado cuando faltan menos de 10 s (o el 5 % en pistas cortas).
- Interfaz
  - Forma de onda con progreso (se aplaza la descarga en ahorro de datos).
  - Carátulas: portada en “Reproducción” (con lightbox al hacer clic) y miniaturas en la lista.
  - Paginación de listas (Todas / 10 / 25 / 50 / 100).
  - Orden por valoración (alta→baja, baja→alta) y filtro por mínimo de estrellas.
  - Indicadores de almacenamiento: uso local (IndexedDB) y total de archivos subidos por la app a Dropbox.

- Dropbox (opcional)
  - Conectar, sincronizar y desconectar.
  - Subir solo al reproducir: no sube los archivos locales hasta que los escuchas.
  - Descargar solo al reproducir: no descarga audios/ondas remotas hasta que los reproduces.
  - Preferir fuente local si existe (ahorra datos aunque haya copia en Dropbox).
  - Subidas robustas con sesiones (archivos grandes) y borrados en lote.
  - Prefetch del siguiente tema para reducir esperas (si no se activa el ahorro de datos).
  - Detección y resolución de conflictos de playlist con merge por `updatedAt`.

- PWA / Offline
  - Instalación como app (botón “Instalar app”).
  - Service Worker con caché del shell de la app.

---

## Controles rápidos

- Reproducción
  - Botones anterior/pausar-sigue/siguiente.
  - Fundido: slider 🌫️ (muestra valor en segundos).
  - Velocidad: slider ⏱️ de 0,5× a 1,5× (pasos 0,01) + botón ⟲ para volver a 1×.
  - Loop: interruptor 🔁.

- Carátula
  - Clic en la portada para ampliarla (lightbox). Esc para cerrar.

- Valoración
  - Lista: 5 estrellas bajo el nombre de cada pista (clic para valorar).
  - Reproducción: estrellas grandes bajo la portada para valorar al vuelo.

- Orden y filtro
  - Ordenar por nombre: A→Z o Z→A.
  - Ordenar por valoración: ⭐ alta→baja o baja→alta.
  - Filtro “mínimo de estrellas”: muestra solo ≥ N.
  - Paginación: controla el tamaño de página y navega con los botones ◀︎ ▶︎.

---

## Atajos de teclado

- Valoración rápida de la pista actual: teclas 1, 2, 3, 4, 5.
- Velocidad:
  - `+` sube +0,01×
  - `-` baja −0,01×
  - `R` vuelve a 1×
- Lightbox: `Esc` para cerrar.

(Nota: no actúan mientras estás escribiendo en un campo de texto.)

---

## Dropbox — sincronización y ahorro de datos

- Conexión:
  - Pulsa “Conectar con Dropbox” y autoriza. La app guarda el token de forma local (LocalStorage) y lo renueva cuando caduca.
- Ajustes de ahorro de datos:
  - “Subir solo al reproducir”: sube al reproducir (útil en móvil).
  - “Descargar solo al reproducir”: aplaza descargas/remotas (ondas/portadas) hasta reproducir.
  - “Preferir fuente local si existe”: usa audio local aunque haya copia en Dropbox.
- Estructura en la nube:
  - Listas en `/Playlists/<nombre>.json` y ajustes en `/Playlists/_settings.json`.
  - Audios subidos en `/tracks/<id>-<archivo>`.
- Conflictos:
  - Si se detecta conflicto de `playlist.json` (modo legacy), se ofrece combinar con el remoto o elegir versión.

---

## Consejos de uso

- Recarga dura si no ves cambios tras una actualización (Ctrl/Cmd+Shift+R) por el Service Worker.
- En listas muy largas, usa el tamaño de página y el filtro por estrellas para mantener el rendimiento.
- Importar carpetas conserva el orden natural de los archivos.

---

## Desarrollo

- Estructura
  - `index.html`, `styles.css`, `app.js`, `service-worker.js` y `/icons`.
  - `modules/`: lógica separada por áreas. Audiolibros en tres capas:
    - `audiobook-progress.js` — almacén puro (progreso por capítulo, velocidad, marcadores, fusión entre dispositivos).
    - `chapters.js` — lectura de capítulos internos M4B (`chpl`) y MP3 (`CHAP`).
    - `audiobook-ui.js` — controlador: reanudar, rebobinado, temporizador de capítulo, sincronización ligera y panel. Recibe el reproductor por dependencias, así que se prueba sin navegador.
  - Nube: `cloud-sync-core.js` es el núcleo común (fusión de listas remotas y locales, ajustes, progreso de audiolibros, estimaciones y orquestación de `performSync`); además, la parte común de las pistas (buscar la copia local, guardar el audio descargado, reaprovechar el audio que ya está en la nube, fichero desaparecido, progreso de subida) y qué listas guardar o no borrar. `dropbox-sync.js` y `webdav-sync.js` solo aportan el transporte de cada servicio (autenticación, llamadas a la API, subida por trozos de Dropbox, ETag de WebDAV y borrados); `cloud-ui.js` pinta su estado (pestañas de proveedor, progreso, avisos de pendientes) y gestiona los botones de cada panel. Recibe los motores por getters para evitar dependencias circulares.
  - Audio: `audio-engine.js` detecta el modo (Web Audio o `<audio>` directo en iOS sin `audioSession`), crea el AudioContext y los dos reproductores con la cadena EQ → ganancia → compresor, y aplica el ecualizador. Los fundidos y el avance automático siguen en `app.js`.
  - Vista compacta: `compact-view.js` (botón ▭ de la cabecera, se recuerda en el dispositivo). Reproductor fijo arriba (abajo en móvil), pestañas con las listas fijadas (📌) más la activa, «Más…» abre el selector de todas las listas y pistas en una línea (con su duración). En pantalla ancha (≥ 900 px) hay una columna «A continuación» con la cola, las próximas pistas (`peekUpcoming` de `playback-order.js`, sin consumir nada: cola, después lista, aleatorio o bucle) y la búsqueda; en pantalla estrecha se abre con el botón «Cola». Las listas fijadas se guardan en `localStorage` (`edumix-pinned-playlists`), no se sincronizan.
- Ejecutar en local
  - Sirve la carpeta con cualquier servidor estático (por ejemplo):

    ```bash
    npx serve .
    # o
    python3 -m http.server 8080
    ```

  - Abre `http://localhost:8080/`.
- Sin permisos externos: todo funciona sin Dropbox; si lo activas, requiere conexión.

### Versiones y git hooks

El proyecto usa un pre-commit hook para mantener sincronizados `version.js` y el fallback de `service-worker.js`.

**Primera vez que clonas el repo**, activa el hook con:

```bash
git config core.hooksPath .githooks
```

A partir de entonces, cada `git commit` ejecuta `bump-version.sh` automáticamente: lee la versión de `version.js` y actualiza el fallback en `service-worker.js`, añadiéndolo al commit si cambió.

Para subir la versión manualmente sin hacer commit:

```bash
./bump-version.sh
```

---

## Despliegue en VPS con GitHub Actions

Este repositorio incluye el workflow `.github/workflows/deploy-vps.yml` para desplegar automáticamente al VPS por SSH usando `rsync`.

### 1) Preparar el VPS (una sola vez)

- Instala y configura tu servidor web (Nginx o Apache).
- Crea la carpeta de destino, por ejemplo `/var/www/edumix`.
- Crea un usuario de despliegue con acceso a esa carpeta.

Ejemplo rápido en Ubuntu:

```bash
sudo adduser deploy
sudo mkdir -p /var/www/edumix
sudo chown -R deploy:deploy /var/www/edumix
```

### 2) Crear clave SSH para GitHub Actions

En tu máquina local:

```bash
ssh-keygen -t ed25519 -C "github-actions-edumix" -f ~/.ssh/edumix_actions
```

- Copia la clave pública al VPS (usuario `deploy`):

```bash
ssh-copy-id -i ~/.ssh/edumix_actions.pub deploy@TU_VPS
```

- Guarda el contenido de `~/.ssh/edumix_actions` (clave privada) en un secret de GitHub.

### 3) Configurar Secrets en GitHub

En `Settings > Secrets and variables > Actions`, crea:

- `VPS_HOST`: IP o dominio del VPS.
- `VPS_PORT`: puerto SSH (normalmente `22`).
- `VPS_USER`: usuario SSH (por ejemplo `deploy`).
- `VPS_TARGET_PATH`: ruta de despliegue (por ejemplo `/var/www/edumix`).
- `VPS_SSH_PRIVATE_KEY`: clave privada SSH generada para Actions.

### 4) Lanzar despliegue

- Automático: cada push a `main` o `master`.
- Manual: pestaña `Actions` > workflow `Deploy to VPS` > `Run workflow`.

El workflow sincroniza el contenido del repo con `rsync --delete`, excluyendo `.git`, `.github`, `README.md` y `LICENSE`.

---

## Privacidad y almacenamiento

- Local: las pistas importadas se guardan en IndexedDB solo en tu navegador.
- Dropbox: al sincronizar, tus pistas se suben a tu cuenta; EduMix no envía datos a terceros.
- Puedes desconectar Dropbox y borrar la caché local cuando quieras.

---

## Licencia

Distribuido bajo la Licencia MIT. Consulta `LICENSE` para más información.

---

¿Sugerencias o problemas? Abre un issue o comenta qué te gustaría mejorar.

## Pruebas

- `node --test tests/unit.test.mjs` — tests unitarios sin dependencias (duplicados, reanudación, temporizador de sueño, caché del service worker, uso seguro de `innerHTML`).
- `python3 tests/smoke.py` — smoke test con Playwright (listas, pista local, reanudar, temporizador, arranque sin conexión).
- `python3 tests/compact_smoke.py [carpeta]` — vista compacta: pestañas fijadas, ▶ en la lista que suena, reproductor fijo, móvil y vuelta a la vista completa (capturas opcionales).
- `node --test tests/sync.test.mjs` — sincronización con Dropbox y WebDAV simulados (`tests/sync-harness.mjs`): compara con las referencias `tests/fixtures/sync-baseline.json` (listas) y `sync-tracks-baseline.json` (subida y descarga de pistas), comprueba que ambos fusionan igual y prueba la orquestación común.
- `python3 tests/direct_mode_smoke.py` — modo de audio directo de iOS (se presenta como iPad): guarda la posición y el progreso del audiolibro mientras suena y para al acabar un capítulo interno.
- `python3 tests/update_smoke.py` — aviso de nueva versión: el botón «Actualizar» recarga a la versión nueva aunque el servidor use caché HTTP.
