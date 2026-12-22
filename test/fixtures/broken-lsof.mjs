// For `node --import`: lsof starts as always, but it is killed before it has answered. Nothing else changes.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const { spawn } = childProcess;
childProcess.spawn = (file, args, options) => (/(^|\/)lsof$/.test(file) ? spawn('/bin/sh', ['-c', 'kill -9 $$'], options) : spawn(file, args, options));
syncBuiltinESMExports();
