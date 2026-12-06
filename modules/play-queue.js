// Cola de reproducción: ids de pista que suenan antes que el orden normal de la lista.
// Lógica pura: no conoce el DOM. Los ids que ya no existen en la lista se saltan al consumirla.
export function createPlayQueue() {
  let ids = [];

  function indexOfId(id) {
    return ids.indexOf(id);
  }

  return {
    items: () => ids.slice(),
    size: () => ids.length,
    has: id => ids.includes(id),

    // Al final de la cola. Una pista ya en cola no se duplica: se mueve al final.
    add(id) {
      if (!id) return false;
      ids = ids.filter(x => x !== id);
      ids.push(id);
      return true;
    },

    // La siguiente en sonar
    playNext(id) {
      if (!id) return false;
      ids = ids.filter(x => x !== id);
      ids.unshift(id);
      return true;
    },

    remove(id) {
      const before = ids.length;
      ids = ids.filter(x => x !== id);
      return ids.length !== before;
    },

    // direction: -1 sube, +1 baja
    move(id, direction) {
      const from = indexOfId(id);
      const to = from + (direction < 0 ? -1 : 1);
      if (from === -1 || to < 0 || to >= ids.length) return false;
      [ids[from], ids[to]] = [ids[to], ids[from]];
      return true;
    },

    clear() {
      ids = [];
    },

    // Quita los ids que `resolve` no encuentra (índice < 0)
    prune(resolve) {
      ids = ids.filter(id => resolve(id) >= 0);
    },

    // Consume el primero con índice válido. Devuelve el índice o -1.
    takeNext(resolve) {
      while (ids.length) {
        const id = ids.shift();
        const index = resolve(id);
        if (index >= 0) return index;
      }
      return -1;
    },

    // Como takeNext pero sin consumir.
    peekNext(resolve) {
      for (const id of ids) {
        const index = resolve(id);
        if (index >= 0) return index;
      }
      return -1;
    },
  };
}
