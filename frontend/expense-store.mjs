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

  async function readRecovery() {
    const db = await database();
    return new Promise((resolve,reject)=>{
      const tx = db.transaction(['accounts','archives'],'readonly');
      const account = tx.objectStore('accounts').get(ownerId);
      const archives = [];
      const cursor = tx.objectStore('archives').openCursor(IDBKeyRange.bound([ownerId],[ownerId,[]]));
      cursor.onsuccess = ()=>{
        const item = cursor.result;
        if (!item) return;
        archives.push({id:item.key[1],value:item.value});
        item.continue();
      };
      tx.oncomplete = ()=>resolve({account:account.result,archives});
      tx.onabort = ()=>reject(tx.error || new Error('復旧用データを読み取れませんでした。'));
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
          for (const item of archive ? [archive].flat() : []) {
            const archives = tx.objectStore('archives');
            const key = [ownerId,item.id];
            const prior = archives.get(key);
            prior.onsuccess = ()=>{
              if (prior.result === undefined) archives.add(item.value,key);
              else if (JSON.stringify(prior.result) !== JSON.stringify(item.value)) {
                error = new Error('同じ復旧IDの内容が異なります。既存の記録を保持しました。');
                tx.abort();
              }
            };
          }
        } catch (cause) { error = cause; tx.abort(); }
      };
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(error || tx.error || new Error('端末に保存できませんでした。'));
    });
  }

  return {read,readRecovery,change};
}
