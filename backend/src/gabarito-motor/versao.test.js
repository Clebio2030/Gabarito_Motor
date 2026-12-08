// Testes do `sourceVersion` do payload: tem de ser a versão real do código
// (backend/package.json), não o GABARITO_VERSION do .env (parado em 1.0.0 na frota).
// Roda sem framework: node --test src/gabarito-motor/versao.test.js

const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const STATE_FILE = path.join(os.tmpdir(), `gabarito-versao-test-${process.pid}.json`);
process.env.GABARITO_STATE_FILE        = STATE_FILE;
process.env.GABARITO_DISABLE_BOOTSTRAP = 'true';
process.env.GABARITO_VERSION           = '1.0.0';   // o valor parado da frota — tem de ser ignorado

// Logger silencioso: não escrever no log real da máquina (vem antes do require do index).
const logger = require('../logger');
logger.logInfo = logger.logWarn = logger.logError = () => {};

const { sincronizarAuditoriaProdutos } = require('./index');
const pkg = require('../../package.json');

test.afterEach(() => { try { fs.unlinkSync(STATE_FILE); } catch {} });

test('POST /sync leva a versão do package.json, não o GABARITO_VERSION do .env', async () => {
  fs.writeFileSync(STATE_FILE, '{}', 'utf8');
  const payloads = [];
  const sendFn = async (p) => { payloads.push(p); return { ok: true, persisted: {} }; };
  const extratores = [['auditoriaNcm', async () => ({ rows: [], completo: true })]];

  await sincronizarAuditoriaProdutos('00000000000100', '2026-12-08', { sendFn, extratores });

  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].sourceVersion, pkg.version);
  assert.notEqual(payloads[0].sourceVersion, '1.0.0');
});

test('convenção de release: package.json acompanha updater/version.json', () => {
  const updater = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'updater', 'version.json'), 'utf8').replace(/^﻿/, ''));
  assert.equal(pkg.version, updater.currentVersion,
    'chore(release): vX.Y.Z tem de subir backend/package.json (sourceVersion) junto com updater/version.json');
});
