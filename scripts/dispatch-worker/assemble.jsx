// Trusted data-only Photoshop assembly. The worker prepends a JSON specification.
(function () {
    var oldUnits = app.preferences.rulerUnits;
    var oldDialogs = app.displayDialogs;
    var owned = [];
    var previous = app.documents.length ? app.activeDocument : null;
    app.preferences.rulerUnits = Units.PIXELS;
    app.displayDialogs = DialogModes.NO;
    function opened(path) {
        var d = app.open(File(path));
        owned.push(d);
        return d;
    }
    function log(name, contents) {
        var file = File(spec.work + "/" + name);
        file.encoding = "UTF8";
        file.open("w"); file.write(contents); file.close();
    }
    function place(doc, path, name, parent, x, y) {
        var source = opened(path);
        source.selection.selectAll(); source.selection.copy();
        source.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = doc;
        var layer = doc.paste();
        layer.name = name;
        var bounds = layer.bounds;
        layer.translate(x - bounds[0].as("px"), y - bounds[1].as("px"));
        if (parent) layer.move(parent, ElementPlacement.INSIDE);
        return layer;
    }
    function png(doc, filename) {
        var copy = doc.duplicate();
        owned.push(copy);
        if (copy.mode != DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
        if (copy.bitsPerChannel != BitsPerChannelType.EIGHT) copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        copy.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, false);
        copy.saveAs(File(spec.work + "/" + filename), new PNGSaveOptions(), true, Extension.LOWERCASE);
        copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = doc;
    }
    try {
        var res = 300, mode = NewDocumentMode.RGB, bits = BitsPerChannelType.EIGHT, profile = "sRGB IEC61966-2.1";
        if (spec.template) {
            var ref = opened(spec.template);
            if (Math.round(ref.width.as("px")) != spec.size[0] || Math.round(ref.height.as("px")) != spec.size[1]) throw Error("Template size mismatch: " + ref.width.as("px") + "x" + ref.height.as("px"));
            if (ref.mode == DocumentMode.CMYK) mode = NewDocumentMode.CMYK;
            else if (ref.mode != DocumentMode.RGB) throw Error("Unsupported template color mode");
            res = ref.resolution; bits = ref.bitsPerChannel; profile = ref.colorProfileName;
            ref.close(SaveOptions.DONOTSAVECHANGES);
        }
        var doc = app.documents.add(spec.size[0], spec.size[1], res, "Dispatch artwork", mode, DocumentFill.TRANSPARENT, 1, bits, profile);
        owned.push(doc);
        var initial = doc.activeLayer;
        initial.name = "Empty construction layer";
        if (spec.hollow) {
            place(doc, spec.preview, "底材预览_不印刷", null, 0, 0);
        }
        for (var i = 0; i < spec.groups.length; i++) {
            var s = spec.groups[i];
            var group = doc.layerSets.add();
            group.name = s.name;
            if (s.bg) place(doc, s.bg, "底色", group, s.left, s.top);
            for (var n = 0; n < s.layers.length; n++) {
                var layer = s.layers[n];
                place(doc, layer.path, layer.name, group, layer.x, layer.y);
            }
        }
        if (initial.name == "Empty construction layer") initial.remove();
        if (spec.white) {
            var white = opened(spec.white);
            white.selection.selectAll(); white.selection.copy();
            white.close(SaveOptions.DONOTSAVECHANGES);
            app.activeDocument = doc;
            var channel = doc.channels.add();
            channel.name = "白墨参考_白印黑空";
            doc.activeChannels = [channel];
            executeAction(charIDToTypeID("past"), undefined, DialogModes.NO);
            doc.selection.deselect();
            doc.activeChannels = doc.componentChannels;
        }
        var path = spec.work + "/draft.psd";
        var options = new PhotoshopSaveOptions();
        options.layers = true; options.alphaChannels = true; options.embedColorProfile = true;
        doc.saveAs(File(path), options, true, Extension.LOWERCASE);
        doc.close(SaveOptions.DONOTSAVECHANGES);
        doc = opened(path);
        png(doc, "effect.png");
        if (spec.hollow) doc.artLayers.getByName("底材预览_不印刷").visible = false;
        else {
            for (var j = 0; j < spec.groups.length; j++) {
                if (spec.groups[j].bg) doc.layerSets[spec.groups.length - 1 - j].artLayers.getByName("底色").visible = false;
            }
        }
        png(doc, "ink.png");
        log("ps-ok", String(doc.resolution));
    } catch (error) {
        log("ps-error.txt", error.message + " (line " + error.line + ")");
    } finally {
        for (var k = owned.length - 1; k >= 0; k--) {
            try { owned[k].close(SaveOptions.DONOTSAVECHANGES); } catch (ignore) {}
        }
        if (previous) { try { app.activeDocument = previous; } catch (ignore) {} }
        app.preferences.rulerUnits = oldUnits;
        app.displayDialogs = oldDialogs;
    }
})();
