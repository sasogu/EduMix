// Interfaz de la sincronización con la nube (Dropbox y WebDAV).
// Pinta el estado de cada proveedor (conexión, progreso, avisos de pendientes),
// gestiona las pestañas de proveedor y los botones propios de cada panel.
// Los motores de sincronización llegan por getters para evitar dependencias
// circulares: se crean después de este controlador y le avisan con onStatusChange.

const PROVIDER_KEY = 'edumix-cloud-provider';

function plural(n, one, many) {
  return n === 1 ? one : many;
}

export function createCloudUi({
  state,
  document: doc = globalThis.document,
  storage = globalThis.localStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  getDropboxSync,
  getWebdavSync,
  getSelectedSyncIds,
  getAllTracks,
  ensureLocalTrackUrl,
  getTrackLabel,
  renderPlaylist,
  persistLocalPlaylist,
  showAppAlert,
  showAppConfirm,
  formatBytes,
  sleep,
}) {
  const $ = id => doc?.getElementById?.(id) || null;

  const cloudSyncCard = doc?.querySelector?.('.cloud-sync') || null;
  const tabs = {
    dropbox: { tab: $('tabDropbox'), panel: $('panelDropbox') },
    webdav: { tab: $('tabWebdav'), panel: $('panelWebdav') },
  };
  const dbx = {
    status: $('dropboxStatus'),
    progress: $('dropboxProgress'),
    progressFill: $('dropboxProgressFill'),
    connect: $('dropboxConnect'),
    sync: $('dropboxSync'),
    disconnect: $('dropboxDisconnect'),
    retryFailed: $('dropboxRetryFailed'),
    deleteFailed: $('dropboxDeleteFailed'),
    clearPending: $('dropboxClearPending'),
    forceDelete: $('dropboxForceDelete'),
    testConn: $('dropboxTestConn'),
    checkMissing: $('dropboxCheckMissing'),
    autoSync: $('dropboxAutoSync'),
    options: $('dropboxOptions'),
    pendingNotice: $('dropboxPendingNotice'),
    pendingText: $('dropboxPendingText'),
  };
  const dav = {
    status: $('webdavStatus'),
    progress: $('webdavProgress'),
    progressFill: $('webdavProgressFill'),
    form: $('webdavForm'),
    url: $('webdavUrl'),
    user: $('webdavUser'),
    pass: $('webdavPass'),
    connect: $('webdavConnect'),
    connectedActions: $('webdavConnectedActions'),
    sync: $('webdavSync'),
    retryFailed: $('webdavRetryFailed'),
    disconnect: $('webdavDisconnect'),
    autoSync: $('webdavAutoSync'),
    pendingNotice: $('webdavPendingNotice'),
    pendingText: $('webdavPendingText'),
  };

  // ---------- Utilidades compartidas ----------

  function selectedTrackIds() {
    const validIds = new Set((state.tracks || []).map(t => t.id));
    return Array.from(getSelectedSyncIds()).filter(id => validIds.has(id));
  }

  function syncButtonLabel() {
    const count = selectedTrackIds().length;
    return count > 0 ? `Sincronizar (${count})` : 'Sincronizar';
  }

  function syncingStatusText(ss) {
    const total = Math.max(0, Number(ss.progressTotal) || 0);
    const done = Math.max(0, Math.min(total, Number(ss.progressDone) || 0));
    const bytesTotal = Number(ss.pendingBytesTotal) || 0;
    const bytesDone = Math.max(0, Math.min(bytesTotal, Number(ss.pendingBytesDone) || 0));
    const countText = total > 0 ? `${done}/${total}` : '';
    const bytesText = bytesTotal > 0 ? ` (${formatBytes(bytesDone)} / ${formatBytes(bytesTotal)})` : '';
    return `Sincronizando…${countText ? ` ${countText}` : ''}${bytesText}`;
  }

  function largeNoticeParts(info) {
    const count = Number(info?.count) || 0;
    const bytesText = Number(info?.totalBytes) > 0 ? ` (~${formatBytes(info.totalBytes)})` : '';
    return { count, bytesText };
  }

  function renderStatusLine(statusEl, ss) {
    if (ss.error) {
      statusEl.textContent = 'Error de sincronización';
      statusEl.classList.add('is-error');
      cloudSyncCard?.classList.add('is-error');
      return;
    }
    if (ss.isSyncing) {
      statusEl.textContent = syncingStatusText(ss);
    } else if (ss.largeSyncNotice) {
      const { count, bytesText } = largeNoticeParts(ss.largeSyncNotice);
      statusEl.textContent = `Pendiente: ${count} subida${plural(count, '', 's')}${bytesText}.`;
    } else {
      statusEl.textContent = 'Conectado';
    }
    statusEl.classList.remove('is-error');
    cloudSyncCard?.classList.remove('is-error');
  }

  function renderProgress(progressEl, fillEl, ss) {
    if (!progressEl || !fillEl) return;
    if (ss.isSyncing && ss.progressTotal > 0) {
      const total = Math.max(1, Number(ss.progressTotal) || 0);
      const done = Math.max(0, Math.min(total, Number(ss.progressDone) || 0));
      fillEl.style.width = `${Math.round((done / total) * 100)}%`;
      progressEl.hidden = false;
      progressEl.setAttribute('aria-hidden', 'false');
    } else {
      fillEl.style.width = '0%';
      progressEl.hidden = true;
      progressEl.setAttribute('aria-hidden', 'true');
    }
  }

  // Aviso de cambios pendientes (pausa por límite automático o modo manual).
  function renderPendingNotice(noticeEl, textEl, sync, ss, pausedHint) {
    if (!noticeEl) return;
    const setText = text => { (textEl || noticeEl).textContent = text; };
    if (ss.largeSyncNotice?.reason === 'auto-limit' && !ss.isSyncing) {
      const { count, bytesText } = largeNoticeParts(ss.largeSyncNotice);
      setText(`Sincronización automática pausada: ${count} pista${plural(count, '', 's')} pendientes${bytesText}. ${pausedHint}`);
      noticeEl.hidden = false;
      return;
    }
    const pending = sync.getPendingChanges();
    if (!ss.isSyncing && !state.autoSync && (pending.uploads > 0 || pending.deletes > 0 || pending.listsChanged > 0)) {
      const parts = [];
      if (pending.uploads > 0) parts.push(`${pending.uploads} subida${plural(pending.uploads, '', 's')}`);
      if (pending.deletes > 0) parts.push(`${pending.deletes} eliminación${plural(pending.deletes, '', 'es')}`);
      if (pending.listsChanged > 0) {
        const s = plural(pending.listsChanged, '', 's');
        parts.push(`${pending.listsChanged} lista${s} modificada${s}`);
      }
      setText(`Cambios pendientes: ${parts.join(', ')}.`);
      noticeEl.hidden = false;
    } else {
      noticeEl.hidden = true;
    }
  }

  // ---------- Pestañas de proveedor ----------

  function showProviderPanel(provider) {
    for (const [name, { tab, panel }] of Object.entries(tabs)) {
      const active = provider === name;
      if (panel) panel.hidden = !active;
      if (tab) {
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      }
    }
    try { storage?.setItem(PROVIDER_KEY, provider); } catch {}
  }

  function updateProviderTabs() {
    const isWebdav = getWebdavSync().isConnected();
    const isDropbox = getDropboxSync().isConnected();
    if (isWebdav && !isDropbox) showProviderPanel('webdav');
    else if (isDropbox && !isWebdav) showProviderPanel('dropbox');
  }

  // Al arrancar: el proveedor conectado manda; si no hay ninguno, el último elegido.
  function restoreProviderPanel() {
    try {
      if (getWebdavSync().isConnected()) showProviderPanel('webdav');
      else if (getDropboxSync().isConnected()) showProviderPanel('dropbox');
      else if (storage?.getItem(PROVIDER_KEY) === 'webdav') showProviderPanel('webdav');
      else showProviderPanel('dropbox');
    } catch {
      showProviderPanel('dropbox');
    }
  }

  // ---------- Dropbox ----------

  function updateDropboxUI() {
    if (!dbx.status || !cloudSyncCard) return;
    const sync = getDropboxSync();
    if (!sync.isConnected()) {
      dbx.status.textContent = 'Sin conectar';
      dbx.status.classList.remove('is-error');
      if (dbx.sync) dbx.sync.hidden = true;
      if (dbx.disconnect) dbx.disconnect.hidden = true;
      if (dbx.retryFailed) dbx.retryFailed.hidden = true;
      if (dbx.connect) dbx.connect.hidden = false;
      cloudSyncCard.classList.remove('is-syncing', 'is-error');
      if (dbx.options) dbx.options.hidden = true;
      if (dbx.pendingNotice) dbx.pendingNotice.hidden = true;
      updateProviderTabs();
      return;
    }
    const ss = sync.getState();
    renderStatusLine(dbx.status, ss);
    cloudSyncCard.classList.toggle('is-syncing', ss.isSyncing);
    renderProgress(dbx.progress, dbx.progressFill, ss);
    if (dbx.connect) dbx.connect.hidden = true;
    if (dbx.disconnect) { dbx.disconnect.hidden = false; dbx.disconnect.disabled = ss.isSyncing; }
    if (dbx.testConn) { dbx.testConn.hidden = false; dbx.testConn.disabled = ss.isSyncing; }
    if (dbx.options) dbx.options.hidden = false;
    if (dbx.autoSync) dbx.autoSync.checked = !!state.autoSync;
    if (dbx.sync) {
      dbx.sync.hidden = false;
      dbx.sync.textContent = syncButtonLabel();
      dbx.sync.disabled = ss.isSyncing;
    }
    const hasFailed = sync.hasFailedUploads();
    for (const btn of [dbx.retryFailed, dbx.deleteFailed]) {
      if (!btn) continue;
      btn.hidden = !hasFailed;
      btn.disabled = ss.isSyncing || !hasFailed;
    }
    const hasPendingDeletes = sync.getPendingDeletions().size > 0;
    for (const btn of [dbx.clearPending, dbx.forceDelete]) {
      if (!btn) continue;
      btn.hidden = false;
      btn.disabled = ss.isSyncing || !hasPendingDeletes;
    }
    renderPendingNotice(dbx.pendingNotice, dbx.pendingText, sync, ss, 'Pulsa “Sincronizar ahora”.');
  }

  function showDropboxError(message) {
    if (dbx.status) {
      dbx.status.textContent = message;
      dbx.status.classList.add('is-error');
    }
    cloudSyncCard?.classList.add('is-error');
    updateProviderTabs();
  }

  // ---------- WebDAV ----------

  function updateWebdavUI() {
    if (!dav.status) return;
    updateProviderTabs();
    const sync = getWebdavSync();
    if (!sync.isConnected()) {
      dav.status.textContent = 'Sin conectar';
      dav.status.classList.remove('is-error');
      if (dav.form) dav.form.hidden = false;
      if (dav.connectedActions) dav.connectedActions.hidden = true;
      if (dav.progress) { dav.progress.hidden = true; dav.progress.setAttribute('aria-hidden', 'true'); }
      if (dav.pendingNotice) dav.pendingNotice.hidden = true;
      cloudSyncCard?.classList.remove('is-syncing', 'is-error');
      return;
    }
    const ss = sync.getState();
    renderStatusLine(dav.status, ss);
    cloudSyncCard?.classList.toggle('is-syncing', ss.isSyncing);
    renderProgress(dav.progress, dav.progressFill, ss);
    if (dav.form) dav.form.hidden = true;
    if (dav.connectedActions) dav.connectedActions.hidden = false;
    if (dav.disconnect) { dav.disconnect.hidden = false; dav.disconnect.disabled = ss.isSyncing; }
    if (dav.autoSync) dav.autoSync.checked = !!state.autoSync;
    if (dav.sync) {
      dav.sync.hidden = false;
      dav.sync.textContent = syncButtonLabel();
      dav.sync.disabled = ss.isSyncing;
    }
    if (dav.retryFailed) {
      const hasFailed = sync.hasFailedUploads();
      dav.retryFailed.hidden = !hasFailed;
      dav.retryFailed.disabled = ss.isSyncing || !hasFailed;
    }
    renderPendingNotice(dav.pendingNotice, dav.pendingText, sync, ss, 'Pulsa "Sincronizar".');
  }

  function showWebdavError(message) {
    if (dav.status) {
      dav.status.textContent = message;
      dav.status.classList.add('is-error');
    }
    cloudSyncCard?.classList.add('is-error');
  }

  function updateAll() {
    updateDropboxUI();
    updateWebdavUI();
  }

  // ---------- Acciones comunes ----------

  function syncSelectionOrAll(sync) {
    const ids = selectedTrackIds();
    const options = ids.length ? { loadRemote: true, onlyTrackIds: ids } : { loadRemote: true };
    sync.performSync(options).catch(console.error);
  }

  // Vuelve a poner en cola las pistas sin ruta remota que fallaron al subir.
  async function retryFailedUploads(sync, pathField) {
    if (sync.getState().isSyncing) return;
    const failed = getAllTracks().filter(t => !t[pathField] && t._sync === 'error');
    if (!failed.length) return;
    // Intenta rehidratar la URL local desde IndexedDB/pendingUploads
    await Promise.allSettled(failed.map(t => ensureLocalTrackUrl(t)));
    failed.forEach(t => { t._sync = 'queued'; });
    renderPlaylist();
    sync.performSync({ loadRemote: false, onlyTrackIds: failed.map(t => t.id) }).catch(console.error);
  }

  function setAutoSync(enabled) {
    state.autoSync = !!enabled;
    if (dbx.autoSync) dbx.autoSync.checked = state.autoSync;
    if (dav.autoSync) dav.autoSync.checked = state.autoSync;
    persistLocalPlaylist();
    if (state.autoSync) return;
    // Al pasar a manual, el aviso de pausa automática deja de tener sentido
    const dropbox = getDropboxSync();
    if (dropbox.getState().largeSyncNotice) {
      dropbox.getState().largeSyncNotice = null;
      updateDropboxUI();
    }
    const webdav = getWebdavSync();
    if (webdav.getState().largeSyncNotice) {
      webdav.getState().largeSyncNotice = null;
      updateWebdavUI();
    }
  }

  // ---------- Acciones de Dropbox ----------

  // Quita de la cola de borrado las rutas que ya no existen en Dropbox.
  async function clearStalePendingDeletions() {
    const sync = getDropboxSync();
    if (sync.getState().isSyncing) return;
    try {
      const token = await sync.ensureToken();
      if (!token) { showDropboxError('Conéctate a Dropbox para limpiar pendientes.'); return; }
      const pending = sync.getPendingDeletions();
      const paths = Array.from(pending);
      if (!paths.length) return;
      const CHUNK = 50;
      for (let i = 0; i < paths.length; i += CHUNK) {
        await Promise.all(paths.slice(i, i + CHUNK).map(async (path) => {
          try {
            const resp = await fetchImpl('https://api.dropboxapi.com/2/files/get_metadata', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ path, include_deleted: true }),
            });
            if (resp.ok) {
              const meta = await resp.json();
              if ((meta['.tag'] || '') === 'deleted') pending.delete(String(path).toLowerCase());
            } else {
              const txt = await resp.text().catch(() => '');
              if (/not_found/i.test(txt)) pending.delete(String(path).toLowerCase());
            }
          } catch {}
        }));
        await sleep(150);
      }
      persistLocalPlaylist();
      updateDropboxUI();
    } catch (e) {
      console.warn('clear pending error', e);
    }
  }

  // Fuerza el borrado inmediato de los pendientes (delete_v2 por ruta).
  async function forceDeletePending() {
    const sync = getDropboxSync();
    if (sync.getState().isSyncing) return;
    try {
      const token = await sync.ensureToken();
      if (!token) { showDropboxError('Conéctate a Dropbox para borrar pendientes.'); return; }
      await sync.forceDeleteRemainder(token);
    } catch (e) {
      console.warn('force delete error', e);
    }
  }

  // Prueba de conectividad: distingue red bloqueada de servicio accesible.
  async function testDropboxConnection() {
    const markOk = (msg) => {
      if (dbx.status) dbx.status.textContent = msg || 'Conexión con Dropbox: OK';
      cloudSyncCard?.classList.remove('is-error');
    };
    const probe = endpoint => fetchImpl(`https://api.dropboxapi.com/2/check/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    try {
      // check/app devuelve 400 sin credenciales; basta para confirmar que la red llega
      const res = await probe('app');
      if (res.ok) { markOk('Conexión con Dropbox: OK'); return; }
      // 400/401/403/404 siguen indicando que la ruta de red es accesible
      if (res.status >= 400 && res.status < 500) {
        markOk(`Conexión con Dropbox: OK (HTTP ${res.status})`);
        return;
      }
      const res2 = await probe('user');
      if (res2.ok || (res2.status >= 400 && res2.status < 500)) {
        markOk(`Conexión con Dropbox: OK (HTTP ${res2.status})`);
        return;
      }
      showDropboxError('Dropbox responde pero con error.');
    } catch (e) {
      showDropboxError('Bloqueo de red/extension hacia Dropbox.');
      console.debug('Conectividad Dropbox fallida', e);
    }
  }

  // Busca pistas que apuntan a archivos borrados en Dropbox y ofrece repararlas.
  async function checkMissingRemoteTracks(btn) {
    const sync = getDropboxSync();
    const title = 'Comprobar Dropbox';
    if (!sync.isConnected()) { await showAppAlert('Conecta primero con Dropbox.', { title }); return; }
    if (sync.getState().isSyncing) return;
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Comprobando…';
    try {
      const { missing, total } = await sync.findMissingRemoteTracks();
      if (!missing.length) {
        await showAppAlert(`Las ${total} pistas con archivo en Dropbox existen. No hay nada que reparar.`, { title });
        return;
      }
      // ¿Cuáles tienen copia local (IndexedDB) para volver a subirlas?
      const recoverable = [];
      const lost = [];
      for (const t of missing) {
        const ok = await ensureLocalTrackUrl(t).catch(() => false);
        (ok ? recoverable : lost).push(t);
      }
      const names = list => list.slice(0, 8).map(t => `• ${getTrackLabel(t) || t.name}`).join('\n') + (list.length > 8 ? `\n… y ${list.length - 8} más` : '');
      let msg = `${missing.length} de ${total} pistas apuntan a un archivo que ya no existe en Dropbox.`;
      if (recoverable.length) msg += `\n\nSe pueden volver a subir desde este dispositivo (${recoverable.length}):\n${names(recoverable)}`;
      if (lost.length) msg += `\n\nSin copia local, no se pueden recuperar (${lost.length}):\n${names(lost)}`;
      msg += '\n\n¿Reparar? Las recuperables se vuelven a subir; las perdidas se quedan marcadas «No está en Dropbox» (no se borran).';
      const go = await showAppConfirm(msg, { title, confirmText: 'Reparar' });
      lost.forEach(t => { t._missingRemote = true; });
      if (!go) { renderPlaylist(); return; }
      recoverable.forEach(t => {
        t.dropboxPath = null; t.dropboxRev = null; t.dropboxSize = null; t.dropboxUpdatedAt = null;
        t.isRemote = false; t.urlExpiresAt = 0; t._sync = 'queued'; t._missingRemote = false;
      });
      persistLocalPlaylist();
      renderPlaylist();
      if (recoverable.length) sync.performSync({ loadRemote: false, onlyTrackIds: recoverable.map(t => t.id) }).catch(console.error);
    } catch (error) {
      console.error(error);
      await showAppAlert(`No se pudo comprobar: ${error?.message || error}`, { title });
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  // ---------- Acciones de WebDAV ----------

  async function connectWebdav() {
    const serverUrl = dav.url?.value?.trim() || '';
    const username = dav.user?.value?.trim() || '';
    const appPassword = dav.pass?.value?.trim() || '';
    if (!serverUrl || !username || !appPassword) {
      showWebdavError('Rellena todos los campos antes de conectar.');
      return;
    }
    const sync = getWebdavSync();
    dav.connect.disabled = true;
    dav.connect.textContent = 'Conectando…';
    try {
      const ok = await sync.configure({ serverUrl, username, appPassword });
      if (ok) {
        if (dav.pass) dav.pass.value = '';
        updateWebdavUI();
        sync.performSync({ loadRemote: true }).catch(console.error);
      }
    } finally {
      dav.connect.disabled = false;
      dav.connect.textContent = 'Conectar';
    }
  }

  // ---------- Eventos ----------

  function bindEvents() {
    tabs.dropbox.tab?.addEventListener('click', () => showProviderPanel('dropbox'));
    tabs.webdav.tab?.addEventListener('click', () => showProviderPanel('webdav'));

    dbx.connect?.addEventListener('click', () => {
      getDropboxSync().beginAuth().catch(error => {
        console.error('Error iniciando Dropbox', error);
        showDropboxError('No se pudo iniciar la autenticación.');
      });
    });
    dbx.sync?.addEventListener('click', () => syncSelectionOrAll(getDropboxSync()));
    dbx.disconnect?.addEventListener('click', () => getDropboxSync().disconnect());
    dbx.clearPending?.addEventListener('click', clearStalePendingDeletions);
    dbx.forceDelete?.addEventListener('click', forceDeletePending);
    dbx.testConn?.addEventListener('click', testDropboxConnection);
    dbx.retryFailed?.addEventListener('click', () => retryFailedUploads(getDropboxSync(), 'dropboxPath'));
    dbx.checkMissing?.addEventListener('click', event => checkMissingRemoteTracks(event.currentTarget));
    dbx.autoSync?.addEventListener('change', () => setAutoSync(dbx.autoSync.checked));

    dav.connect?.addEventListener('click', connectWebdav);
    dav.sync?.addEventListener('click', () => syncSelectionOrAll(getWebdavSync()));
    dav.disconnect?.addEventListener('click', () => {
      getWebdavSync().disconnect();
      updateWebdavUI();
    });
    dav.retryFailed?.addEventListener('click', () => retryFailedUploads(getWebdavSync(), 'webdavPath'));
    dav.autoSync?.addEventListener('change', () => setAutoSync(dav.autoSync.checked));
  }

  return {
    updateDropboxUI,
    updateWebdavUI,
    updateAll,
    showDropboxError,
    showWebdavError,
    showProviderPanel,
    restoreProviderPanel,
    bindEvents,
  };
}
