/**
 * `tools/make-dev-cert.sh`: the dev root CA may only vouch for localhost and
 * private addresses. Runs the script into a temporary directory and checks
 * leaves signed by that CA with openssl. Skipped where the tool is not shipped
 * (the public copy) or openssl/uuidgen are missing.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../tools/make-dev-cert.sh',
);
const has = (command) =>
  spawnSync('sh', ['-c', `command -v ${command}`]).status === 0;
const skip =
  fs.existsSync(script) && has('openssl') && has('uuidgen')
    ? false
    : 'tools/make-dev-cert.sh, openssl or uuidgen is missing';

test('the dev CA validates LAN and localhost leaves and nothing else', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neoweb-dev-cert-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);
  const openssl = (...args) => spawnSync('openssl', args, { cwd: dir });

  execFileSync('sh', [script, dir, '192.168.1.23,10.1.2.3,172.31.0.9,fd00::5'], {
    stdio: 'pipe',
  });
  assert.equal(openssl('verify', '-CAfile', 'ca.pem', 'server.pem').status, 0);

  const verifies = (san) => {
    fs.writeFileSync(file('ext.cnf'), `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`);
    execFileSync(
      'openssl',
      ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=leaf'],
      { cwd: dir, stdio: 'pipe' },
    );
    execFileSync(
      'openssl',
      ['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '1', '-extfile', 'ext.cnf'],
      { cwd: dir, stdio: 'pipe' },
    );
    return openssl('verify', '-CAfile', 'ca.pem', 'leaf.pem').status === 0;
  };

  assert.equal(verifies('DNS:localhost,IP:127.0.0.1,IP:192.168.200.1'), true);
  assert.equal(verifies('DNS:example.com'), false);
  assert.equal(verifies('DNS:localhost,DNS:example.com'), false);
  assert.equal(verifies('IP:8.8.8.8'), false);
  assert.equal(verifies('IP:172.32.0.1'), false);
  assert.equal(verifies('IP:2001:db8::1'), false);

  // The script itself refuses a public or malformed address and then leaves an
  // earlier set of files exactly as it was.
  const snapshot = () =>
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [name, fs.readFileSync(file(name), 'base64')]);
  const before = snapshot();
  const refused = spawnSync('sh', [script, dir, '192.168.1.23,8.8.8.8']);
  assert.notEqual(refused.status, 0);
  assert.match(String(refused.stderr), /private LAN addresses only/);
  assert.deepEqual(snapshot(), before);
  assert.notEqual(spawnSync('sh', [script, dir, 'not-an-address']).status, 0);
  assert.deepEqual(snapshot(), before);
});
