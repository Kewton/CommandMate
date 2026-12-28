#!/usr/bin/env node
'use strict';
/**
 * Stand-ins for `npm`, `cloudflared` and `tailscale` (Issue #5020).
 *
 * The test copies this one file to `<run dir>/bin/<name>` under each name and
 * gives the CLI a PATH that holds nothing else but `node` and `ps`. Which
 * command it plays is decided by the name it was started under.
 *
 * Every call leaves `<run dir>/calls/<name>-<pid>.json` with its arguments and
 * pid, which is how the test learns the pids it may signal. Nothing here talks
 * to the network beyond 127.0.0.1, and nothing here outlives 60 seconds.
 */
const { createHash } = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const LIFETIME_MS = 60_000;

const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const runDir = path.dirname(path.dirname(process.argv[1]));

function recordCall() {
  const file = path.join(runDir, 'calls', `${name}-${process.pid}.json`);
  // Renamed into place, so the test never reads half of it.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ name, pid: process.pid, args }));
  fs.renameSync(`${file}.tmp`, file);
}

function endLater() {
  setTimeout(() => process.exit(0), LIFETIME_MS);
}

/** `npm run start`: a server that accepts only the token whose hash it was given. */
function playNpm() {
  if (args[0] !== 'run' || args[1] !== 'start') process.exit(1);
  const expected = process.env.CM_AUTH_TOKEN_HASH;
  const server = http.createServer((request, response) => {
    const token = String(request.headers.authorization || '').replace(/^Bearer /, '');
    const hash = createHash('sha256').update(token).digest('hex');
    response.writeHead(expected !== undefined && hash === expected ? 200 : 401, {
      'content-type': 'application/json',
      connection: 'close',
    });
    response.end('{}');
  });
  server.on('error', () => process.exit(1));
  server.listen(Number(process.env.CM_PORT), '127.0.0.1');
  endLater();
}

/** `cloudflared tunnel …`: runs, and never gets a public URL. */
function playCloudflared() {
  if (args[0] === '--version') {
    fs.writeSync(1, 'cloudflared version 2025.4.0 (fake for tests)\n');
    process.exit(0);
  }
  if (args[0] !== 'tunnel') process.exit(1);
  endLater();
}

recordCall();
if (name === 'npm') playNpm();
else if (name === 'cloudflared') playCloudflared();
// `tailscale` is there only so that the real one is never found.
else process.exit(1);
