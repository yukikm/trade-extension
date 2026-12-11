// Included only in the compatibility build of the pinned pre-assistance code.
// Opening without a requested version cannot bypass the candidate's migrations.
let connection;
export function planDatabase() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('perp-atlas');
      request.onupgradeneeded = () => request.transaction.abort();
      request.onerror = () => { connection = undefined; reject(request.error); };
      request.onsuccess = () => {
        const db = request.result;
        if (db.version !== 8) {
          db.close();
          connection = undefined;
          reject(Error('Install the candidate first to migrate the journal to version 8.'));
          return;
        }
        db.onversionchange = () => { db.close(); connection = undefined; };
        resolve(db);
      };
    });
  }
  return connection;
}

// Older importers and projections cannot update v8 receipts or deletion fences.
// The original addPlan method alone uses a writable connection to append a new plan.
export async function database() {
  const db = await planDatabase();
  return {
    version: db.version,
    transaction(stores, mode = 'readonly') {
      if (mode !== 'readonly') throw Error('Use the current release to edit or erase journal data.');
      return db.transaction(stores, 'readonly');
    },
  };
}
