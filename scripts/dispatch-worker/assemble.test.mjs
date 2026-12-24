import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./assemble.jsx', import.meta.url), 'utf8');
const guard = readFileSync(new URL('./guard_check.jsx', import.meta.url), 'utf8');

function runGuard(app, body = script) {
  const files = {};
  runInNewContext(`${guard}\nverifyDocumentGuard(spec, function () {\n${body}\n});`, {
    app, spec: { work: 'work', protectOpenDocuments: true, existing: true },
    File: (path) => ({ open() { return true; }, write(text) { files[path] = text; }, close() {} }),
    UnitValue: (n) => n, NewDocumentMode: { RGB: 'rgb' }, DocumentFill: { TRANSPARENT: 0 },
    SaveOptions: { DONOTSAVECHANGES: 0 },
  });
  return files;
}

function desktop() {
  const app = { documents: [], preferences: { rulerUnits: 'mm' }, displayDialogs: 'show' };
  app.documents.add = () => {
    const doc = {
      id: 1, saved: false, historyStates: [],
      artLayers: { add() { doc.activeLayer = { id: 10 }; return doc.activeLayer; } },
      close(mode) { assert.equal(mode, 0); assert.equal(app.documents.shift(), doc); },
    };
    app.documents.push(doc);
    app.activeDocument = doc;
    return doc;
  };
  return app;
}

test('workstation guard exercise refuses assembly then closes only its unsaved fixture', () => {
  const app = desktop();
  assert.deepEqual(runGuard(app), { 'work/ps-busy': 'busy', 'work/guard-ok': 'ok' });
  assert.equal(app.documents.length, 0);
  assert.equal(app.displayDialogs, 'show');
  assert.equal(app.preferences.rulerUnits, 'mm');
  assert.deepEqual(runGuard({ documents: [{}] }), {});
});

test('guard check fails on changes, unexpected documents or exceptions without closing other documents', () => {
  const app = desktop();
  assert.deepEqual(runGuard(app, 'app.activeDocument.historyStates.push(1);'), {});
  assert.equal(app.documents.length, 0);
  assert.throws(() => runGuard(app, 'throw Error("interrupted")'), /interrupted/);
  assert.equal(app.documents.length, 0);
  assert.deepEqual(runGuard(app, 'app.documents.push({id: 2});'), {});
  assert.equal(app.documents.length, 1);
  assert.equal(app.documents[0].id, 2);
});

function assemble(app, options = {}) {
  const errors = [];
  runInNewContext(script, {
    app,
    spec: { protectOpenDocuments: true, work: 'work', existing: true, ...options },
    Units: { PIXELS: 'px' },
    DialogModes: { NO: 'no' },
    File: () => ({ open() {}, write(text) { errors.push(text); }, close() {} }),
  });
  return errors;
}

test('template open errors have a fixed stage before the local diagnostic', () => {
  const app = {
    documents: [], preferences: { rulerUnits: 'mm' }, displayDialogs: 'show',
    open() { throw Error('cannot open PSD'); },
  };
  assert.match(assemble(app, { existing: false, template: 'fixture.psd' })[0], /^template-open\ncannot open PSD/);
  assert.equal(app.displayDialogs, 'show');
  assert.equal(app.preferences.rulerUnits, 'mm');
});

test('restore ruler units when Photoshop rejects the second preference change', () => {
  const app = {
    documents: [], preferences: { rulerUnits: 'mm' },
    get displayDialogs() { return 'show'; },
    set displayDialogs(mode) { if (mode === 'no') throw Error('dialog mode rejected'); },
  };
  const errors = assemble(app);
  assert.equal(app.preferences.rulerUnits, 'mm');
  assert.match(errors[0], /dialog mode rejected/);
});

test('restore dialogs even if Photoshop rejects restoring the ruler units', () => {
  const app = {
    documents: [], open() { throw Error('open failed'); },
    preferences: {
      get rulerUnits() { return 'mm'; },
      set rulerUnits(unit) { if (unit === 'mm') throw Error('restore failed'); },
    },
    displayDialogs: 'show',
  };
  assert.throws(() => assemble(app), /restore failed/);
  assert.equal(app.displayDialogs, 'show');
});
