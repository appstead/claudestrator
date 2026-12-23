// Serves out/*.json, builder.js and tools.js to Penpot's plugin, on 127.0.0.1:4799 only, with CORS open (the plugin
// runs in the Penpot tab's origin).
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

const here = import.meta.dirname;
const PORT = 4799;

http
  .createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') return res.writeHead(204, { 'Access-Control-Allow-Headers': '*' }).end();
    const name = path.basename(decodeURIComponent((req.url || '/').split('?')[0]));
    const script = name === 'builder.js' || name === 'tools.js';
    try {
      const body = await readFile(script ? path.join(here, name) : path.join(here, 'out', name));
      res.writeHead(200, { 'content-type': script ? 'text/javascript' : 'application/json' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`mockups: http://127.0.0.1:${PORT}/`));
