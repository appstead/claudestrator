// Runs in Penpot's plugin: puts what builds the mockups into the plugin's `storage`. README.md shows how to load it.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- evaluated for its value
(async (storage) => {
  const BASE = 'http://127.0.0.1:4799/';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const source = await (await fetch(BASE + 'builder.js?t=' + Date.now())).text();
  const builder = new Function('storage', 'penpot', `const built = ${source}\n; return built;`)(storage, penpot);

  /** Waits until Penpot's backend has saved what was drawn: the revision stands still for three looks. */
  async function settle(max) {
    const until = Date.now() + max;
    let last = penpot.currentFile.revn;
    for (let still = 0; still < 3 && Date.now() < until; ) {
      await sleep(3000);
      const now = penpot.currentFile.revn;
      still = now === last ? still + 1 : 0;
      last = now;
    }
    return last;
  }

  /** Builds the boards of `page` for `budgetMs`, then waits for the save. Call again while `left` is above 0. */
  storage.go = async (page, budgetMs = 20000) => {
    const known = penpot.currentFile.pages.find((p) => p.name === page);
    if (known && penpot.currentPage.id !== known.id) {
      penpot.openPage(known);
      await sleep(2500);
    }
    // Out of sight Penpot draws nothing while the layers are made.
    penpot.viewport.center = { x: -60000, y: -60000 };
    const { built, left, next } = await builder.run(page, budgetMs);
    const moved = penpot.currentPage.name !== page;
    return { built: built.map((b) => (b.errors ? `${b.name}: ${b.firstError}` : b.name)), left, next, moved, revision: await settle(24000) };
  };
})
