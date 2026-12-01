export function createExpenseStore(ownerId, indexedDb = globalThis.indexedDB) {
  let opening;
  function database() {
    if (!opening) {
      opening = new Promise((resolve,reject) => {
        const request = indexedDb.open('daysync-account-expenses-v1',1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('accounts');
          request.result.createObjectStore('archives');
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => { db.close(); opening = null; };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('別のタブが家計簿データを開いています。'));
      }).catch(error => { opening = null; throw error; });
    }
    return opening;
  }

  async function read() {
    const db = await database();
    return new Promise((resolve,reject) => {
      const request = db.transaction('accounts','readonly').objectStore('accounts').get(ownerId);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function change(transform, archive) {
    const db = await database();
    return new Promise((resolve,reject) => {
      const tx = db.transaction(archive ? ['accounts','archives'] : ['accounts'],'readwrite');
      const account = tx.objectStore('accounts');
      const request = account.get(ownerId);
      let value, error;
      request.onsuccess = () => {
        try {
          value = transform(request.result);
          account.put(value,ownerId);
          if (archive) tx.objectStore('archives').add(archive.value,[ownerId,archive.id]);
        } catch (cause) { error = cause; tx.abort(); }
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(error || tx.error || new Error('端末に保存できませんでした。'));
    });
  }

  return {read,change};
}
