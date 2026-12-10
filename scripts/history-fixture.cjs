// Read and seed the same IndexedDB journal used by the installed dashboard.
const readJournal = page => page.evaluate(async () => (await import('./review-history.js')).loadStoredHistory());

async function replaceJournal(page, file) {
  await page.evaluate(async file => {
    const { historyKey, loadStoredHistory } = await import('./review-history.js');
    const { writeReviewHistory } = await import('./click-history.js');
    const { parseHistory } = await import('./review.js');
    await navigator.locks.request(historyKey, async () => {
      const previous = await loadStoredHistory();
      const next = { ...file, ...parseHistory(file, { allowSettlements: true }), revision: crypto.randomUUID() };
      await writeReviewHistory(next, undefined, undefined, previous);
    });
  }, file);
}

module.exports = { readJournal, replaceJournal };
