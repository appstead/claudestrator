// Every mockup by its key: { name, html, w?, h? }.
const MODULES = ['a-work', 'b-apps', 'c-setup', 'd-small', 'e-found', 'f-more', 'g-flow'];

export const boards = {};
for (const name of MODULES) Object.assign(boards, (await import(`./screens/${name}.mjs`)).default);
