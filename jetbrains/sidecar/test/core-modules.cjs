// The core's sources, compiled with these tests, find their packages where the core installs them.
process.env.NODE_PATH = require('path').join(__dirname, '..', '..', '..', 'core', 'node_modules');
require('module').Module._initPaths();
