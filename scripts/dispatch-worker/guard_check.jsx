// Only for an explicit workstation check. Exercise the actual assembly guard
// with an unsaved document we own, never with an existing document.
function verifyDocumentGuard(spec, runAssembly) {
    if (app.documents.length !== 0) return;
    var units = app.preferences.rulerUnits, dialogs = app.displayDialogs;
    var testDoc = app.documents.add(UnitValue(24, 'px'), UnitValue(24, 'px'), 72,
        'Zaomeng guard check', NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
    try {
        var layer = testDoc.artLayers.add();
        layer.name = 'Unsaved test layer';
        var history = testDoc.historyStates.length;
        if (testDoc.saved || app.documents.length !== 1) return;
        runAssembly();
        if (app.documents.length !== 1 || app.activeDocument.id !== testDoc.id || testDoc.saved ||
            testDoc.historyStates.length !== history || testDoc.activeLayer.id !== layer.id ||
            layer.name !== 'Unsaved test layer' || app.preferences.rulerUnits !== units ||
            app.displayDialogs !== dialogs) return;
    } finally {
        testDoc.close(SaveOptions.DONOTSAVECHANGES);
    }
    if (app.documents.length !== 0) return;
    var file = File(spec.work + '/guard-ok');
    file.encoding = 'UTF8';
    if (file.open('w')) { file.write('ok'); file.close(); }
}
