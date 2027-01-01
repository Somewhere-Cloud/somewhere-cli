// Preload: folder events never arrive, as macOS sometimes behaves. File events do.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const watch = fs.watch;
fs.watch = (path, options, listener) => watch(path, options, fs.statSync(path).isDirectory() ? () => {} : listener);
syncBuiltinESMExports();
