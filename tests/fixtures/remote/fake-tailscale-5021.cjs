#!/usr/bin/env node
'use strict';
/**
 * A stand-in for `tailscale` that keeps state (Issue #5021).
 *
 * The test copies this file to `<run dir>/bin/tailscale` and writes
 * `<run dir>/tailscale.json`:
 *
 *   { "backendState": "Running", "name": "<node name>", "handlers": { "/": "<upstream>" } }
 *
 * It answers `status --json` and `serve status --json` from that file, and
 * `serve --https=443 --set-path <path> --yes off` takes the path out of it.
 * Anything else ends with 1. Every call appends its arguments to
 * `<run dir>/tailscale-calls.jsonl`, in order. It never uses the network, and it
 * does not outlive 60 seconds.
 */
const fs = require('fs');
const path = require('path');

const LIFETIME_MS = 60_000;

const args = process.argv.slice(2);
const runDir = path.dirname(path.dirname(process.argv[1]));
const stateFile = path.join(runDir, 'tailscale.json');

function answer(value) {
  fs.writeSync(1, `${JSON.stringify(value)}\n`);
  process.exit(0);
}

function refuse(message) {
  fs.writeSync(2, `${message}\n`);
  process.exit(1);
}

function serveConfig({ name, handlers }) {
  const paths = Object.keys(handlers);
  if (paths.length === 0) return {};
  const shown = Object.fromEntries(paths.map((key) => [key, { Proxy: handlers[key] }]));
  return {
    TCP: { 443: { HTTPS: true } },
    Web: { [`${name}:443`]: { Handlers: shown } },
  };
}

function connection({ backendState, name }) {
  return {
    BackendState: backendState,
    Self: { DNSName: `${name}.` },
    MagicDNSSuffix: name.split('.').slice(1).join('.'),
  };
}

function takeOut(state, servePath) {
  if (state.backendState !== 'Running') refuse('fake tailscale: not connected');
  if (!(servePath in state.handlers)) refuse('fake tailscale: handler does not exist');
  delete state.handlers[servePath];
  // Renamed into place, so nobody reads half of it.
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
  fs.renameSync(`${stateFile}.tmp`, stateFile);
  process.exit(0);
}

setTimeout(() => process.exit(1), LIFETIME_MS).unref();
fs.appendFileSync(path.join(runDir, 'tailscale-calls.jsonl'), `${JSON.stringify(args)}\n`);

const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const command = args.join(' ');
if (command === 'status --json') answer(connection(state));
if (command === 'serve status --json') answer(serveConfig(state));
if (
  args.length === 6 &&
  args[0] === 'serve' &&
  args[1] === '--https=443' &&
  args[2] === '--set-path' &&
  args[4] === '--yes' &&
  args[5] === 'off'
) {
  takeOut(state, args[3]);
}
refuse(`fake tailscale: unknown arguments: ${command}`);
